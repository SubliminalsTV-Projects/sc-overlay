// A small protobuf reader driven by the schema the game itself embeds.
//
// WHY NOT protobufjs: the overlay would gain a dependency for one job, decoding one message type
// from a schema we read at runtime. Decoding protobuf from a FileDescriptorSet is about 150 lines
// and has nothing in it that changes per patch, so it lives here.
//
// Output matches what `protobufjs` `toObject({ enums: String, longs: Number, defaults: false })`
// gives, which is what the 4.10 research and SC FFB both read: snake_case field names as the schema
// spells them, enums as their NAMES, 64-bit integers as numbers, and only the fields that were on the
// wire (an absent sub-message is absent, a present empty one is `{}`).

/** One field of a message, as the descriptor states it. */
interface FieldDef { name: string; number: number; type: number; repeated: boolean; typeName: string }
interface MessageDef { fields: Map<number, FieldDef> }
export interface Schema { messages: Map<string, MessageDef>; enums: Map<string, Map<number, string>> }

const T = { DOUBLE: 1, FLOAT: 2, INT64: 3, UINT64: 4, INT32: 5, FIXED64: 6, FIXED32: 7, BOOL: 8, STRING: 9,
  GROUP: 10, MESSAGE: 11, BYTES: 12, UINT32: 13, ENUM: 14, SFIXED32: 15, SFIXED64: 16, SINT32: 17, SINT64: 18 } as const;

/** A cursor over a buffer. */
class Reader {
  pos: number;
  constructor(readonly buf: Buffer, start = 0, readonly end = buf.length) { this.pos = start; }
  get done(): boolean { return this.pos >= this.end; }
  /** An unsigned varint as a Number (exact to 2^53, which covers every value this feed sends). */
  varint(): number {
    let v = 0, mul = 1;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) throw new Error("truncated varint");
      const b = this.buf[this.pos++];
      v += (b & 0x7f) * mul;
      if (!(b & 0x80)) return v;
      mul *= 128;
    }
    throw new Error("varint too long");
  }
  /** A varint VALUE, exact to 64 bits. Negative int32/int64 are sent as 10-byte varints, which a
   *  Number cannot hold exactly (-1 would read as 2^64 and wrap to 0). */
  varint64(): bigint {
    let v = 0n, shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) throw new Error("truncated varint");
      const b = this.buf[this.pos++];
      v |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return v;
      shift += 7n;
    }
    throw new Error("varint too long");
  }
  bytes(): Buffer {
    const len = this.varint();
    if (this.pos + len > this.end) throw new Error("truncated field");
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }
  skip(wire: number): void {
    if (wire === 0) this.varint();
    else if (wire === 1) this.pos += 8;
    else if (wire === 2) this.bytes();
    else if (wire === 5) this.pos += 4;
    else throw new Error(`unsupported wire type ${wire}`);
    if (this.pos > this.end) throw new Error("truncated field");
  }
}

/** Walk the fields of one message: calls `on(fieldNumber, wireType, reader)`; `on` must consume the value. */
function fields(buf: Buffer, on: (no: number, wire: number, r: Reader) => void): void {
  const r = new Reader(buf);
  while (!r.done) {
    const tag = r.varint();
    on(Math.floor(tag / 8), tag % 8, r);
  }
}

// ── Reading the schema ──────────────────────────────────────────────────────────────────────────
// descriptor.proto field numbers. Only what decoding needs is read; the rest is skipped.

function readEnum(buf: Buffer, scope: string, schema: Schema): void {
  let name = "";
  const values = new Map<number, string>();
  fields(buf, (no, wire, r) => {
    if (no === 1 && wire === 2) name = r.bytes().toString("utf8");
    else if (no === 2 && wire === 2) {
      let vName = "", vNo = 0;
      fields(r.bytes(), (n, w, rr) => {
        if (n === 1 && w === 2) vName = rr.bytes().toString("utf8");
        else if (n === 2 && w === 0) vNo = rr.varint() | 0; // enum numbers are int32
        else rr.skip(w);
      });
      if (!values.has(vNo)) values.set(vNo, vName);
    } else r.skip(wire);
  });
  schema.enums.set(`${scope}.${name}`, values);
}

function readMessage(buf: Buffer, scope: string, schema: Schema): void {
  // The name is field 1 and comes first in every descriptor protoc writes, but read it before the
  // children anyway so a reordered descriptor still nests correctly.
  let name = "";
  fields(buf, (no, wire, r) => { if (no === 1 && wire === 2) name = r.bytes().toString("utf8"); else r.skip(wire); });
  const full = `${scope}.${name}`;
  const def: MessageDef = { fields: new Map() };
  fields(buf, (no, wire, r) => {
    if (no === 2 && wire === 2) {
      const f: FieldDef = { name: "", number: 0, type: 0, repeated: false, typeName: "" };
      fields(r.bytes(), (n, w, rr) => {
        if (n === 1 && w === 2) f.name = rr.bytes().toString("utf8");
        else if (n === 3 && w === 0) f.number = rr.varint();
        else if (n === 4 && w === 0) f.repeated = rr.varint() === 3;
        else if (n === 5 && w === 0) f.type = rr.varint();
        else if (n === 6 && w === 2) f.typeName = rr.bytes().toString("utf8").replace(/^\./, "");
        else rr.skip(w);
      });
      def.fields.set(f.number, f);
    } else if (no === 3 && wire === 2) readMessage(r.bytes(), full, schema);
    else if (no === 4 && wire === 2) readEnum(r.bytes(), full, schema);
    else r.skip(wire);
  });
  schema.messages.set(full, def);
}

/** One FileDescriptorProto. Returns its name and dependencies too, for ordering during extraction. */
export function readFile(buf: Buffer, schema: Schema): { name: string; deps: string[] } {
  let name = "", pkg = "";
  const deps: string[] = [];
  fields(buf, (no, wire, r) => {
    if (no === 1 && wire === 2) name = r.bytes().toString("utf8");
    else if (no === 2 && wire === 2) pkg = r.bytes().toString("utf8");
    else if (no === 3 && wire === 2) deps.push(r.bytes().toString("utf8"));
    else r.skip(wire);
  });
  fields(buf, (no, wire, r) => {
    if (no === 4 && wire === 2) readMessage(r.bytes(), pkg, schema);
    else if (no === 5 && wire === 2) readEnum(r.bytes(), pkg, schema);
    else r.skip(wire);
  });
  return { name, deps };
}

/** A FileDescriptorSet (field 1 = repeated FileDescriptorProto) -> the schema. */
export function readSchema(set: Buffer): Schema {
  const schema: Schema = { messages: new Map(), enums: new Map() };
  fields(set, (no, wire, r) => { if (no === 1 && wire === 2) readFile(r.bytes(), schema); else r.skip(wire); });
  return schema;
}

/** The dependency list of one FileDescriptorProto, without building anything. */
export function fileDeps(buf: Buffer): string[] {
  const deps: string[] = [];
  fields(buf, (no, wire, r) => { if (no === 3 && wire === 2) deps.push(r.bytes().toString("utf8")); else r.skip(wire); });
  return deps;
}

// ── Decoding a message ──────────────────────────────────────────────────────────────────────────

export type Decoded = Record<string, unknown>;

/** A scalar from a varint (wire type 0). */
function fromVarint(f: FieldDef, v: bigint, schema: Schema): unknown {
  switch (f.type) {
    case T.BOOL: return v !== 0n;
    case T.INT32: return Number(BigInt.asIntN(32, v));
    case T.INT64: return Number(BigInt.asIntN(64, v));
    case T.UINT32: return Number(BigInt.asUintN(32, v));
    case T.SINT32: case T.SINT64: return Number((v >> 1n) ^ -(v & 1n));
    case T.ENUM: {
      const n = Number(BigInt.asIntN(32, v));
      return schema.enums.get(f.typeName)?.get(n) ?? n;
    }
    default: return Number(v); // UINT64
  }
}

function fromFixed(f: FieldDef, b: Buffer, at: number): unknown {
  switch (f.type) {
    case T.FLOAT: return b.readFloatLE(at);
    case T.FIXED32: return b.readUInt32LE(at);
    case T.SFIXED32: return b.readInt32LE(at);
    case T.DOUBLE: return b.readDoubleLE(at);
    case T.FIXED64: return Number(b.readBigUInt64LE(at));
    case T.SFIXED64: return Number(b.readBigInt64LE(at));
    default: throw new Error(`field ${f.name}: fixed wire for type ${f.type}`);
  }
}
const FIXED_SIZE: Record<number, number> = { [T.FLOAT]: 4, [T.FIXED32]: 4, [T.SFIXED32]: 4, [T.DOUBLE]: 8, [T.FIXED64]: 8, [T.SFIXED64]: 8 };

/** Decode `buf` as the message `type` (fully qualified, e.g. "sc.game.telemetry.v1.TelemetryStreamResponse"). */
export function decode(schema: Schema, type: string, buf: Buffer): Decoded {
  const def = schema.messages.get(type);
  if (!def) throw new Error(`unknown message ${type}`);
  const out: Decoded = {};
  const put = (f: FieldDef, v: unknown) => {
    if (f.repeated) ((out[f.name] as unknown[]) ??= []).push(v);
    else out[f.name] = v;
  };
  fields(buf, (no, wire, r) => {
    const f = def.fields.get(no);
    if (!f) { r.skip(wire); return; }
    if (wire === 2) {
      const b = r.bytes();
      if (f.type === T.MESSAGE) put(f, decode(schema, f.typeName, b));
      else if (f.type === T.STRING) put(f, b.toString("utf8"));
      else if (f.type === T.BYTES) put(f, Buffer.from(b));
      else if (FIXED_SIZE[f.type]) { // packed fixed-width repeated
        for (let at = 0; at + FIXED_SIZE[f.type] <= b.length; at += FIXED_SIZE[f.type]) put(f, fromFixed(f, b, at));
      } else { // packed varint repeated
        const rr = new Reader(b);
        while (!rr.done) put(f, fromVarint(f, rr.varint64(), schema));
      }
    } else if (wire === 0) put(f, fromVarint(f, r.varint64(), schema));
    else if (wire === 5 || wire === 1) {
      const size = wire === 5 ? 4 : 8;
      const at = r.pos;
      r.pos += size;
      if (r.pos > r.end) throw new Error("truncated field");
      put(f, fromFixed(f, r.buf, at));
    } else r.skip(wire);
  });
  return out;
}
