// Star Citizen 5.0 telemetry — `npm run test:telemetry`.
//
// No game needed: the schema is a hand-built miniature of CIG's (same names, same shapes), encoded
// here, and the "game" is a node:http2 server that speaks just enough gRPC. Covers the decoder, the
// schema extraction from an exe, the passphrase rules (one try on a wrong one, never logged), and
// the switch from telemetry to the log and back in the middle of a session.
import http2 from "node:http2";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode, readSchema } from "./proto.js";
import { extractSchema, gameBuild } from "./schema.js";
import { TelemetryLink } from "./stream.js";
import { TelemetryState, STALE_MS } from "./state.js";
import { chooseShip } from "./ship.js";
import { Telemetry } from "./index.js";

let pass = 0, fail = 0;
const ok = (label: string, cond: boolean, got?: unknown) => {
  if (cond) { pass++; console.log(`  ok   ${label}`); }
  else { fail++; console.log(`  FAIL ${label}${got !== undefined ? `   [${JSON.stringify(got)}]` : ""}`); }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(20); }
  return cond();
}

// ── a tiny protobuf ENCODER, for building the schema and the frames ─────────────────────────────
const vint = (n: number | bigint): Buffer => {
  let v = BigInt.asUintN(64, BigInt(n));
  const out: number[] = [];
  while (v > 0x7fn) { out.push(Number(v & 0x7fn) | 0x80); v >>= 7n; }
  out.push(Number(v));
  return Buffer.from(out);
};
const tag = (no: number, wire: number) => vint(no * 8 + wire);
const fV = (no: number, n: number | bigint) => Buffer.concat([tag(no, 0), vint(n)]);
const fS = (no: number, v: string | Buffer) => { const b = Buffer.isBuffer(v) ? v : Buffer.from(v, "utf8"); return Buffer.concat([tag(no, 2), vint(b.length), b]); };
const m = (...parts: Buffer[]) => Buffer.concat(parts);

// descriptor.proto shapes
const PKG = "sc.game.telemetry.v1";
const TYPE = { DOUBLE: 1, FLOAT: 2, INT64: 3, INT32: 5, BOOL: 8, STRING: 9, MESSAGE: 11, UINT32: 13, ENUM: 14, SINT32: 17 };
const field = (name: string, no: number, type: number, opt: { rep?: boolean; ref?: string } = {}) =>
  m(fS(1, name), fV(3, no), fV(4, opt.rep ? 3 : 1), fV(5, type), opt.ref ? fS(6, `.${PKG}.${opt.ref}`) : Buffer.alloc(0));
const message = (name: string, fields: Buffer[], nested: { enums?: Buffer[] } = {}) =>
  m(fS(1, name), ...fields.map((f) => fS(2, f)), ...(nested.enums ?? []).map((e) => fS(4, e)));
const enumD = (name: string, values: [string, number][]) => m(fS(1, name), ...values.map(([n, v]) => fS(2, m(fS(1, n), fV(2, v)))));
const file = (name: string, msgs: Buffer[], enums: Buffer[], deps: string[] = []) =>
  m(fS(1, name), fS(2, PKG), ...deps.map((d) => fS(3, d)), ...msgs.map((x) => fS(4, x)), ...enums.map((e) => fS(5, e)), fS(12, "proto3"));

const TYPES_FILE = file("sc/game/telemetry/v1/types.proto", [
  message("LocationName", [field("id", 1, TYPE.STRING), field("display_name", 2, TYPE.STRING)]),
  message("ActorLocation", [field("hierarchy", 1, TYPE.MESSAGE, { rep: true, ref: "LocationName" }),
    field("jurisdiction", 2, TYPE.MESSAGE, { ref: "LocationName" }), field("armistice_zone", 3, TYPE.BOOL)]),
  message("ContractObjective", [field("text", 1, TYPE.STRING)]),
  message("ContractDetails", [field("contract_id", 1, TYPE.STRING), field("title", 2, TYPE.STRING), field("giver_name", 3, TYPE.STRING),
    field("current_objective", 4, TYPE.MESSAGE, { ref: "ContractObjective" }), field("objectives_completed", 5, TYPE.UINT32),
    field("objectives_total", 6, TYPE.UINT32), field("ends_at_unix_ms", 7, TYPE.INT64)]),
  message("ActorContract", [field("revision", 1, TYPE.UINT32), field("details", 2, TYPE.MESSAGE, { ref: "ContractDetails" })]),
  message("ActorState", [field("uec_balance", 4, TYPE.INT64), field("operator_mode", 5, TYPE.ENUM, { ref: "ActorOperatorMode" }),
    field("location", 6, TYPE.MESSAGE, { ref: "ActorLocation" }), field("tracked_contract", 7, TYPE.MESSAGE, { ref: "ActorContract" }),
    field("player_name", 9, TYPE.STRING)]),
  message("ActorFrame", [field("state", 2, TYPE.MESSAGE, { ref: "ActorState" })]),
  message("VehicleState", [field("name", 1, TYPE.STRING), field("class_name", 2, TYPE.STRING), field("manufacturer", 3, TYPE.STRING),
    field("type", 4, TYPE.ENUM, { ref: "VehicleType" })]),
  message("VehicleFrame", [field("state", 1, TYPE.MESSAGE, { ref: "VehicleState" })]),
  message("GameFrame", [field("state", 1, TYPE.ENUM, { ref: "GameState" }), field("menu_open", 2, TYPE.BOOL), field("game_mode", 3, TYPE.STRING)]),
  message("GameEvent", [field("type", 1, TYPE.ENUM, { ref: "GameEvent.GameEventType" })],
    { enums: [enumD("GameEventType", [["GAME_EVENT_TYPE_UNSPECIFIED", 0], ["GAME_EVENT_TYPE_ACTOR_DEAD", 2]])] }),
  message("EventsFrame", [field("events", 1, TYPE.MESSAGE, { rep: true, ref: "GameEvent" })]),
  // Decoder probe: the awkward scalar encodings.
  message("Probe", [field("i32", 1, TYPE.INT32), field("i64", 2, TYPE.INT64), field("s32", 3, TYPE.SINT32),
    field("floats", 4, TYPE.FLOAT, { rep: true }), field("u", 5, TYPE.UINT32), field("b", 6, TYPE.BOOL),
    field("d", 7, TYPE.DOUBLE), field("e", 8, TYPE.ENUM, { ref: "GameState" }), field("names", 9, TYPE.MESSAGE, { rep: true, ref: "LocationName" })]),
], [
  enumD("GameState", [["GAME_STATE_UNSPECIFIED", 0], ["GAME_STATE_FRONT_END", 1], ["GAME_STATE_LOADING", 2], ["GAME_STATE_IN_GAME", 3]]),
  enumD("VehicleType", [["VEHICLE_TYPE_UNSPECIFIED", 0], ["VEHICLE_TYPE_SPACESHIP", 1]]),
  enumD("ActorOperatorMode", [["ACTOR_OPERATOR_MODE_UNSPECIFIED", 0], ["ACTOR_OPERATOR_MODE_MINING", 6]]),
]);
const API_FILE = file("sc/game/telemetry/v1/api.proto", [
  message("TelemetryStreamResponse", [field("vehicle", 3, TYPE.MESSAGE, { ref: "VehicleFrame" }), field("events", 5, TYPE.MESSAGE, { ref: "EventsFrame" }),
    field("actor", 6, TYPE.MESSAGE, { ref: "ActorFrame" }), field("game", 9, TYPE.MESSAGE, { ref: "GameFrame" })]),
], [], ["sc/game/telemetry/v1/types.proto"]);
const SET = m(fS(1, TYPES_FILE), fS(1, API_FILE));
const RESP = `${PKG}.TelemetryStreamResponse`;

/** One frame, the way the game would send it. */
function frame(o: {
  state?: number; menu?: boolean; ship?: [string, string, string]; uec?: number; player?: string;
  loc?: [string, string][]; contract?: { rev: number; details?: { id: string; title: string; objective?: string; done?: number; total?: number; endsAt?: number } };
  dead?: boolean;
}): Buffer {
  const parts: Buffer[] = [];
  if (o.ship) parts.push(fS(3, fS(1, m(fS(1, o.ship[1]), fS(2, o.ship[0]), fS(3, o.ship[2]), fV(4, 1)))));
  if (o.dead) parts.push(fS(5, fS(1, fV(1, 2))));
  const st: Buffer[] = [];
  if (o.uec != null) st.push(fV(4, o.uec));
  if (o.loc) st.push(fS(6, m(...o.loc.map(([id, name]) => fS(1, m(fS(1, id), fS(2, name)))), fV(3, 1))));
  if (o.contract) {
    const d = o.contract.details;
    st.push(fS(7, m(fV(1, o.contract.rev), d ? fS(2, m(fS(1, d.id), fS(2, d.title), d.objective ? fS(4, fS(1, d.objective)) : Buffer.alloc(0),
      fV(5, d.done ?? 0), fV(6, d.total ?? 0), d.endsAt ? fV(7, d.endsAt) : Buffer.alloc(0))) : Buffer.alloc(0))));
  }
  if (o.player) st.push(fS(9, o.player));
  if (st.length) parts.push(fS(6, fS(2, m(...st))));
  parts.push(fS(9, m(fV(1, o.state ?? 3), o.menu ? fV(2, 1) : Buffer.alloc(0))));
  return m(...parts);
}
const grpcFrame = (msg: Buffer) => { const h = Buffer.alloc(5); h.writeUInt32BE(msg.length, 1); return Buffer.concat([h, msg]); };

// ── a fake game ──────────────────────────────────────────────────────────────────────────────────
type Mode = "ok" | "exhausted" | "unavailable";
class FakeGame {
  calls = 0;
  auth: string[] = [];
  mode: Mode = "ok";
  paused = false;
  next: Buffer = frame({});
  private server = http2.createServer();
  private streams = new Set<http2.ServerHttp2Stream>();
  private pump: ReturnType<typeof setInterval>;
  port = 0;
  constructor(private readonly passphrase: string) {
    this.server.on("stream", (stream, headers) => {
      this.calls++;
      this.auth.push(String(headers.authorization ?? ""));
      const deny = (code: string) => stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": code }, { endStream: true });
      if (headers.authorization !== `Bearer ${this.passphrase}`) return deny("16");
      if (this.mode === "exhausted") return deny("8");
      if (this.mode === "unavailable") return deny("14");
      stream.respond({ ":status": 200, "content-type": "application/grpc" });
      this.streams.add(stream);
      stream.on("close", () => this.streams.delete(stream));
      stream.on("error", () => { /* client went away */ });
    });
    this.pump = setInterval(() => {
      if (this.paused) return;
      for (const s of this.streams) if (!s.closed) s.write(grpcFrame(this.next));
    }, 50);
  }
  async listen(port = 0): Promise<number> {
    await new Promise<void>((r) => this.server.listen(port, "127.0.0.1", () => r()));
    this.port = (this.server.address() as { port: number }).port;
    return this.port;
  }
  async close(): Promise<void> {
    clearInterval(this.pump);
    for (const s of this.streams) s.close();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

const SECRET = "zz-test-passphrase-7731";

console.log("\nthe decoder");
{
  const schema = readSchema(SET);
  const probe = m(fV(1, -5), fV(2, -9_000_000_000), fV(3, 2 * 7 - 1 /* zigzag(-7) = 13 */),
    m(tag(4, 2), vint(8), (() => { const b = Buffer.alloc(8); b.writeFloatLE(1.5, 0); b.writeFloatLE(-2, 4); return b; })()),
    fV(5, 4_000_000_000), fV(6, 1), m(tag(7, 1), (() => { const b = Buffer.alloc(8); b.writeDoubleLE(3.25); return b; })()),
    fV(8, 3), fS(9, m(fS(1, "a"), fS(2, "A"))), fS(9, m(fS(1, "b"))), fV(99, 1) /* an unknown field */);
  const d = decode(schema, `${PKG}.Probe`, probe) as Record<string, any>;
  ok("a negative int32 (sent as a 10-byte varint) reads back negative", d.i32 === -5, d.i32);
  ok("a negative int64 reads back exactly", d.i64 === -9_000_000_000, d.i64);
  ok("sint32 is zigzag-decoded", d.s32 === -7, d.s32);
  ok("packed repeated floats", JSON.stringify(d.floats) === "[1.5,-2]", d.floats);
  ok("uint32 above 2^31 stays positive", d.u === 4_000_000_000, d.u);
  ok("bool and double", d.b === true && d.d === 3.25, [d.b, d.d]);
  ok("an enum reads as its NAME", d.e === "GAME_STATE_IN_GAME", d.e);
  ok("repeated messages, and an absent field stays absent", d.names.length === 2 && d.names[1].id === "b" && !("display_name" in d.names[1]), d.names);
  ok("an unknown field is skipped, not an error", !("99" in d));
  const f = decode(schema, RESP, frame({ ship: ["AEGS_Gladius_Valiant", "Aegis Gladius Valiant", "Aegis Dynamics"], uec: 16_743_019 })) as Record<string, any>;
  ok("a whole frame decodes with snake_case names", f.vehicle.state.class_name === "AEGS_Gladius_Valiant" && f.actor.state.uec_balance === 16_743_019, f);
  ok("a nested enum resolves by its full name", (decode(schema, RESP, frame({ dead: true })) as any).events.events[0].type === "GAME_EVENT_TYPE_ACTOR_DEAD");
}

console.log("\nreading the schema out of the game exe");
{
  // An "exe": noise, the names as plain strings (they appear that way in a real exe too), then the
  // embedded descriptors, API first so the dependency order has to be fixed up.
  const exe = Buffer.concat([Buffer.alloc(1000, 0xcc), Buffer.from("sc/game/telemetry/v1/types.proto\0sc/game/telemetry/v1/api.proto\0"),
    Buffer.alloc(77, 0x90), API_FILE, Buffer.from([0xff, 0xff]), Buffer.alloc(50, 0), TYPES_FILE, Buffer.from([0xff]), Buffer.alloc(500, 0xcc)]);
  const set = extractSchema(exe);
  const schema = readSchema(set);
  ok("finds both embedded files", schema.messages.has(RESP) && schema.messages.has(`${PKG}.ActorState`));
  ok("…and the result decodes frames", (decode(schema, RESP, frame({ player: "IMC-Test" })) as any).actor.state.player_name === "IMC-Test");
  ok("dependencies come first in the set", set.indexOf(Buffer.from("types.proto")) < set.indexOf(Buffer.from("api.proto")));
  let threw = false;
  try { extractSchema(Buffer.alloc(5000, 0xcc)); } catch { threw = true; }
  ok("an exe with no telemetry schema is an error, not an empty schema", threw);
  const dir = mkdtempSync(join(tmpdir(), "tele-build-"));
  writeFileSync(join(dir, "build_manifest.id"), JSON.stringify({ Data: { Version: "5.0.205.26720", RequestedP4ChangeNum: "13461600" } }));
  ok("the cache key is the game build", gameBuild(dir) === "5.0.205.26720-13461600", gameBuild(dir));
  rmSync(dir, { recursive: true, force: true });
}

console.log("\nwhat the overlay takes from frames");
{
  let t = 1_000_000;
  const s = new TelemetryState(() => t);
  const schema = readSchema(SET);
  const apply = (o: Parameters<typeof frame>[0]) => s.apply(decode(schema, RESP, frame(o)), t);
  const seen: string[] = [];
  s.on("active", (a) => seen.push(`active:${a}`));
  s.on("uec", (b, p) => seen.push(`uec:${p}->${b}`));
  s.on("game", (g) => seen.push(`game:${g}`));
  s.on("event", (e) => seen.push(`event:${e}`));
  apply({ uec: 100, ship: ["MISC_Prospector", "MISC Prospector", "Musashi Industrial & Starflight Concern"], loc: [["Stanton", "Stanton"], ["Stanton2", "Crusader"]], player: "IMC-Test" });
  ok("live after a frame", s.active(t) && seen[0] === "active:true", seen);
  ok("ship, location and handle", s.ship?.className === "MISC_Prospector" && s.location?.hierarchy[1].name === "Crusader" && s.playerName === "IMC-Test", s.location);
  ok("the first balance is a reading, with no previous", seen.includes("uec:null->100"), seen);
  t += 50; apply({ uec: 98_350 });
  ok("a balance change reports both values", seen.includes("uec:100->98350"), seen);
  ok("the vehicle frame disappearing clears the ship (no longer controlling)", s.ship === null);
  t += 50; apply({ contract: { rev: 4, details: { id: "BH_Pyro_Easy", title: "Bounty", objective: "Kill the target", done: 1, total: 3, endsAt: 1_800_000_000_000 } } });
  ok("the tracked contract is read in full", s.contract?.contractId === "BH_Pyro_Easy" && s.contract.objective === "Kill the target" && s.contract.endsAt === 1_800_000_000_000, s.contract);
  t += 50; apply({ contract: { rev: 4 } });
  ok("details arrive once per revision: the next frame without them keeps them", s.contract?.title === "Bounty");
  t += 50; apply({ contract: { rev: 5 } });
  ok("a new revision without details yet keeps the old details", s.contract?.title === "Bounty" && s.contract.revision === 5, s.contract);
  t += 50; apply({ player: "IMC-Test" });
  ok("no tracked contract means none", s.contract === null);
  t += 50; apply({ state: 1 });
  ok("the main menu is reported", seen.includes("game:FRONT_END"), seen);
  t += 50; apply({ dead: true });
  ok("game events come through", seen.includes("event:ACTOR_DEAD"), seen);
  t += STALE_MS + 1; s.tick(t);
  ok(`no frame for ${STALE_MS / 1000} s = not live, and consumers hear it`, !s.active(t) && seen[seen.length - 1] === "active:false", seen);
}

console.log("\nwhich ship: telemetry, or the log");
{
  const mfr = (code: string) => ({ AEGS: "aegis", MISC: "misc" } as Record<string, string>)[code] ?? null;
  const tele = { className: "AEGS_Gladius_Valiant", name: "Aegis Gladius Valiant", manufacturer: "Aegis Dynamics", type: "SPACESHIP" };
  const log = { manufacturer: "misc", name: "MISC Prospector" };
  const a = chooseShip(tele, log, false, false, mfr);
  ok("telemetry wins on this PC", a.source === "telemetry" && a.manufacturer === "aegis" && a.className === "AEGS_Gladius_Valiant", a);
  ok("going OFF the PC with sharing off: the log's answer", chooseShip(tele, log, true, false, mfr).source === "log");
  ok("going off the PC with sharing on: telemetry", chooseShip(tele, log, true, true, mfr).source === "telemetry");
  ok("no telemetry ship (passenger, on foot, telemetry off): the log", chooseShip(null, log, false, true, mfr).name === "MISC Prospector");
}

async function linkTests(): Promise<void> {
  console.log("\nthe connection: the passphrase rules");
  const game = new FakeGame(SECRET);
  const port = await game.listen();
  const logs: string[] = [];
  const frames: number[] = [];
  const link = new TelemetryLink({ port, onFrame: () => frames.push(1), log: (s) => logs.push(s), retryMs: { waiting: 60, busy: 60, unavailable: 60, dropped: 60 } });

  link.setPassphrase("not-the-passphrase");
  ok("a wrong passphrase is reported as such", await until(() => link.status.state === "wrong-passphrase"), link.status);
  await sleep(500); // eight retry periods
  ok("…after ONE try: it never dials again on its own (a burst locks every app out)", game.calls === 1, game.calls);
  ok("the header is `authorization: Bearer <passphrase>`", game.auth[0] === "Bearer not-the-passphrase", game.auth[0]);

  link.setPassphrase(SECRET);
  ok("a new passphrase gets a fresh try and connects", await until(() => link.status.state === "connected" && frames.length > 2), link.status);

  game.mode = "exhausted";
  link.setPassphrase(SECRET + " "); // same after trim: a no-op while connected
  ok("re-entering the same passphrase does not reconnect", game.calls === 2, game.calls);
  link.stop();
  ok("removing it turns telemetry off", link.status.state === "off");
  link.setPassphrase(SECRET);
  ok("RESOURCE_EXHAUSTED: waits and tries again (the lockout is the game's, not ours)", await until(() => link.status.state === "busy") && await until(() => game.calls >= 5), game.calls);
  game.mode = "unavailable";
  ok("UNAVAILABLE: the game has no passphrase yet", await until(() => link.status.state === "no-passphrase-in-game"), link.status);
  game.mode = "ok";
  ok("…and it connects once the game has one", await until(() => link.status.state === "connected"), link.status);
  link.stop();

  const all = JSON.stringify(logs) + JSON.stringify(link.status);
  ok("the passphrase appears in no log line and no status", !all.includes(SECRET) && !all.includes("not-the-passphrase"), logs);
  await game.close();

  const closed = new TelemetryLink({ port, onFrame: () => {}, log: () => {}, retryMs: { waiting: 60 } });
  closed.setPassphrase(SECRET);
  ok("nothing listening (game closed): waiting, quietly", await until(() => closed.status.state === "waiting"), closed.status);
  closed.stop();
}

async function fallbackTests(): Promise<void> {
  console.log("\ntelemetry and the log, switching mid-session");
  const dir = mkdtempSync(join(tmpdir(), "tele-svc-"));
  const schemaFile = join(dir, "set.bin");
  writeFileSync(schemaFile, SET);
  process.env.SC_TELEMETRY_SCHEMA = schemaFile;
  const game = new FakeGame(SECRET);
  const port = await game.listen();
  game.next = frame({ ship: ["AEGS_Gladius_Valiant", "Aegis Gladius Valiant", "Aegis Dynamics"], uec: 5 });
  const svc = new Telemetry({ cacheDir: dir, port, log: (l) => { if (process.env.TELE_DEBUG) console.log("   ", l); }, retryMs: { waiting: 100, dropped: 100 } });
  const mfr = (code: string) => (code === "AEGS" ? "aegis" : null);
  const log = { manufacturer: "drake", name: "Drake Cutlass Black" };
  const ship = () => chooseShip(svc.active() ? svc.state.ship : null, log, false, false, mfr);
  const flips: boolean[] = [];
  svc.state.on("active", (a: boolean) => { flips.push(a); if (process.env.TELE_DEBUG) console.log("    active", a); });

  ok("before a passphrase: the log", ship().source === "log" && svc.status().link === "off");
  await svc.configure(SECRET, join(dir, "Game.log"));
  ok("with one: telemetry takes over", await until(() => ship().source === "telemetry"), svc.status());
  ok("the status shows what it reads, and no passphrase", svc.status().live?.ship === "Aegis Gladius Valiant" && !JSON.stringify(svc.status()).includes(SECRET), svc.status());

  game.paused = true; // the game stops sending (telemetry switched off in-game, a hang)
  ok("frames stop: the log takes over within a few seconds", await until(() => ship().source === "log", STALE_MS + 2000), ship());
  await sleep(400); // longer than the service's 250 ms check, so the switch is announced
  game.paused = false;
  ok("frames resume: telemetry is back", await until(() => ship().source === "telemetry"), ship());

  await game.close(); // the game quits
  ok("the game closes: the log again", await until(() => ship().source === "log", STALE_MS + 2000), ship());
  const again = new FakeGame(SECRET);
  again.next = frame({ ship: ["AEGS_Gladius_Valiant", "Aegis Gladius Valiant", "Aegis Dynamics"] });
  await again.listen(port);
  ok("the game starts again: it reconnects by itself", await until(() => ship().source === "telemetry", 4000), svc.status());
  ok("consumers heard every switch", JSON.stringify(flips) === "[true,false,true,false,true]", flips);

  await svc.configure("", join(dir, "Game.log"));
  ok("removing the passphrase: the log, immediately", ship().source === "log" && svc.status().link === "off");
  svc.stop();
  await again.close();
  delete process.env.SC_TELEMETRY_SCHEMA;
  rmSync(dir, { recursive: true, force: true });
}

await linkTests();
await fallbackTests();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
