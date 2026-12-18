// The telemetry feed's schema, read out of the player's OWN StarCitizen.exe.
//
// 🔑 THE REPO SHIPS NO CIG FILES. The game embeds its protobuf FileDescriptorProtos; each starts with
// field 1, the file name: `0x0A <len> "sc/game/telemetry/v1/<x>.proto"`. From there we walk
// FileDescriptorProto fields until the first byte that cannot be one, which is where it ends. Same
// method as SC FFB's `app/engine/schema.cjs` (itself from sc-data-mirror's extract-schema.js), so a
// schema change in a patch reaches the overlay with no release.
//
// Read-only on the exe. The result is cached per game build in <dataDir>/telemetry/, so the ~180 MB
// exe is read once per patch, not once per launch.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileDeps, readSchema, type Schema } from "./proto.js";

// FileDescriptorProto field number -> wire type, for finding where an embedded descriptor ends.
const FILE_FIELDS: Record<number, number> = { 1: 2, 2: 2, 3: 2, 4: 2, 5: 2, 6: 2, 7: 2, 8: 2, 9: 2, 10: 0, 11: 0, 12: 2, 14: 0 };

function varint(b: Buffer, i: number): [number, number] | null {
  let v = 0, mul = 1;
  for (let k = 0; k < 10; k++) {
    if (i >= b.length) return null;
    const byte = b[i++];
    v += (byte & 0x7f) * mul;
    if (!(byte & 0x80)) return [v, i];
    mul *= 128;
  }
  return null;
}

/** Where the FileDescriptorProto starting at `start` ends. */
function descriptorEnd(b: Buffer, start: number): number {
  let i = start, seenName = false;
  while (i < b.length) {
    const t = varint(b, i);
    if (!t) break;
    const [tag, j] = t;
    const no = Math.floor(tag / 8), wire = tag % 8;
    if (FILE_FIELDS[no] !== wire) break;
    if (no === 1) { if (seenName) break; seenName = true; }
    if (wire === 2) {
      const len = varint(b, j);
      if (!len || len[1] + len[0] > b.length || len[0] > 5_000_000) break;
      i = len[1] + len[0];
    } else {
      const v = varint(b, j);
      if (!v) break;
      i = v[1];
    }
  }
  return i;
}

function encodeVarint(n: number): Buffer {
  const out: number[] = [];
  while (n > 0x7f) { out.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); }
  out.push(n);
  return Buffer.from(out);
}

const NAME_PREFIX = Buffer.from("sc/game/telemetry/v", "latin1");
const NAME_CHAR = /[a-z0-9_/.]/;

/** Every telemetry .proto embedded in `exe`, as FileDescriptorSet bytes with dependencies first.
 *  Throws when there is none (CIG removed or renamed the feed). */
export function extractSchema(exe: Buffer): Buffer {
  // Collect candidate names by scanning for the prefix. A Buffer search, not a latin1 string of the
  // whole exe: that string would cost another ~180 MB inside the sidecar.
  const names = new Set<string>();
  for (let at = exe.indexOf(NAME_PREFIX); at >= 0; at = exe.indexOf(NAME_PREFIX, at + 1)) {
    let end = at + NAME_PREFIX.length;
    while (end < exe.length && end - at < 200 && NAME_CHAR.test(String.fromCharCode(exe[end]))) end++;
    const name = exe.toString("latin1", at, end);
    if (/^sc\/game\/telemetry\/v\d+\/[a-z_0-9/]+\.proto$/.test(name)) names.add(name);
  }
  const files = new Map<string, { raw: Buffer; deps: string[] }>();
  for (const name of [...names].sort()) {
    // The name also appears as plain text; only the copy preceded by 0x0A <len> is a descriptor.
    const at = exe.indexOf(Buffer.concat([Buffer.from([0x0a, name.length]), Buffer.from(name, "latin1")]));
    if (at < 0) continue;
    const raw = Buffer.from(exe.subarray(at, descriptorEnd(exe, at)));
    files.set(name, { raw, deps: fileDeps(raw) });
  }
  if (!files.size) throw new Error("no telemetry schema in the game exe");
  const ordered: Buffer[] = [];
  const done = new Set<string>();
  const add = (n: string) => {
    const f = files.get(n);
    if (done.has(n) || !f) return;
    done.add(n);
    for (const d of f.deps) add(d);
    ordered.push(f.raw);
  };
  for (const n of files.keys()) add(n);
  return Buffer.concat(ordered.flatMap((raw) => [Buffer.from([0x0a]), encodeVarint(raw.length), raw]));
}

/** The game build the channel folder holds, from build_manifest.id ("5.0.205.26720"). */
export function gameBuild(channelDir: string): string | null {
  try {
    const man = JSON.parse(readFileSync(join(channelDir, "build_manifest.id"), "utf8"));
    const d = man?.Data ?? man;
    const v = d?.Version ?? null;
    return v ? `${v}-${d?.RequestedP4ChangeNum ?? ""}`.replace(/-$/, "") : null;
  } catch { return null; }
}

/** The channel folder (…/StarCitizen/PTU) that holds a Game.log path. */
export function channelDirOf(logPath: string): string { return dirname(logPath); }

export type SchemaResult =
  | { ok: true; schema: Schema; build: string | null; from: "cache" | "exe" | "file" }
  | { ok: false; error: string };

/**
 * The schema for the install that writes `logPath`. Order: an explicit file (`SC_TELEMETRY_SCHEMA`,
 * for tests and debugging), then the per-build cache, then the exe (written to the cache).
 * Async because the exe read is ~180 MB; the scan after it is a few hundred milliseconds.
 */
export async function loadSchema(logPath: string, cacheDir: string): Promise<SchemaResult> {
  try {
    const explicit = process.env.SC_TELEMETRY_SCHEMA;
    if (explicit) return { ok: true, schema: readSchema(readFileSync(explicit)), build: null, from: "file" };
    if (!logPath) return { ok: false, error: "no game folder yet" };
    const channel = channelDirOf(logPath);
    const build = gameBuild(channel);
    const cached = build ? join(cacheDir, `descriptors-${build}.bin`) : null;
    if (cached && existsSync(cached)) return { ok: true, schema: readSchema(readFileSync(cached)), build, from: "cache" };
    const exePath = join(channel, "Bin64", "StarCitizen.exe");
    if (!existsSync(exePath)) return { ok: false, error: "StarCitizen.exe not found next to the game log" };
    const set = extractSchema(await readFile(exePath));
    if (cached) { mkdirSync(cacheDir, { recursive: true }); writeFileSync(cached, set); }
    return { ok: true, schema: readSchema(set), build, from: "exe" };
  } catch (e) {
    return { ok: false, error: (e as Error)?.message || String(e) };
  }
}
