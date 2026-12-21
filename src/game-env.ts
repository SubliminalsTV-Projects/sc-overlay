/**
 * Which Star Citizen server a Game.log belongs to: LIVE ("PUB") or a test server (PTU, EPTU,
 * TECH-PREVIEW). ONE rule, imported by every gate, because a second copy of it is how a gate
 * drifts.
 *
 * 🔑 The log HEADER is the only source. The game writes `Environment: PTU` (~byte 770) and
 * `--envtag='PTU` (~byte 3230) at the top of every Game.log.
 *   - The install folder is NOT a source: the channel folders can be junctions to one GAME folder
 *     (they are on Sub's PC), so the path says nothing.
 *   - The dataset `patch` label is NOT a source: it names the build the DATA came from, and it
 *     stays "PTU" after that same build ships to LIVE.
 * 🔑 Unknown (no header seen) reads as LIVE. Only a POSITIVE non-PUB reading switches PTU mode on.
 */
import { closeSync, openSync, readSync } from "node:fs";

/** Matches either header form. Group 1 = envtag, group 2 = Environment. */
export const RE_ENV = /--envtag=.?([A-Za-z0-9_]+)|Environment:\s*([A-Za-z0-9_]+)/;

/** The environment tag in a header line or block, upper-cased, or null if none is present. */
export function envOf(text: string): string | null {
  const m = RE_ENV.exec(text);
  return m ? ((m[1] || m[2] || "").toUpperCase() || null) : null;
}

/** LIVE, or unknown (which counts as LIVE). Everything else is a test server. */
export function isLiveEnvTag(env: string | null | undefined): boolean {
  return env == null || env === "PUB";
}

/** The first `bytes` of a log, where its header lives. Empty string if it cannot be read. */
export function readLogHead(path: string, bytes = 8192): string {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return ""; }
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

/** Compare two "major.minor" families numerically: <0 if a is older, 0 if equal, >0 if newer.
 *  "4.10" is newer than "4.9" — a string compare gets that wrong. */
export function compareFamily(a: string, b: string): number {
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}
