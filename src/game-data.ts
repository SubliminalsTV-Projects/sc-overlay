/**
 * The game-data client: keeps this install's Star Citizen datasets current from subliminal.gg, so a
 * new LIVE or PTU pull reaches players with no app release (Sub, 2026-12-15/16).
 *
 * The spec is `sc-data-mirror` -> `references/auto-publish.md`, section "Clients". In short: at start
 * and hourly, GET the lane's `current.json` (`/sc/current.json`, PTU mode `/sc/ptu/current.json`).
 * For each file whose sha256 differs from the copy we hold, download it, check the sha256, then swap
 * it in. The bundled copy stays the last fallback. Offline, or any failure, never breaks the app.
 *
 * ── Where the copies live ──────────────────────────────────────────────────────────────────────
 *
 * `seedDataDir()` in `overlay-server.ts` copies EVERY bundled `.json` over the writable data dir on
 * every start, so a downloaded file kept only in `dataDir` is destroyed by the next launch (the same
 * trap `event-feed.ts` documents). The durable copy therefore lives in `<userDir>/game-data/<lane>/`,
 * which nothing seeds, and `restore()` places it back into `dataDir` right after seeding. Every
 * existing reader (`MissionTracker`, `HaulingDataStore`, `MiningTracker`, ...) keeps reading the same
 * names in `dataDir` and never learns this module exists.
 *
 * ── Which names a published file is placed under ─────────────────────────────────────────────
 *
 * The server names every file `<dataset>.<changelist>.json`. The app's readers want two kinds of
 * name, see `DATASET_TARGETS`:
 *   - the build's own name (`blueprints.<cl>.json`), which the tracker picks first when the game is
 *     on that build ("that build's publish when it exists");
 *   - the lane's fixed name (`blueprints.latest.json`, `rep-scopes.json`, ...), which is what the app
 *     falls back to when the game is on a build nobody published ("else the lane's current publish").
 * 🔴 The PTU lane writes build names ONLY. `latest` and the unversioned names are LIVE's, and a PTU
 * publish written there would put test-server data in front of every LIVE player.
 *
 * ── carriedFrom, revision, rolledBack ────────────────────────────────────────────────────────
 *
 * - `carriedFrom`: a dataset this build did not produce is carried, byte-identical, from an earlier
 *   publish. Nothing special is needed: its sha256 equals the copy we already hold, so it is not
 *   downloaded again, and it is placed under its own (older) build name, never re-stamped.
 * - `revision`: goes up on every publish AND every rollback of the lane. It is shown in Settings and
 *   recorded, but the sha256 comparison is what decides a download, so a revision bump alone costs
 *   nothing.
 * - `rolledBack`: `current.json` is authoritative while online, so the fixed names follow it back
 *   automatically. What would NOT follow is a build-named file of the withdrawn publish: left on disk
 *   it is an exact changelist match, and a player on that build would keep reading withdrawn data.
 *   So on a rollback the withdrawn publish's build-named files are removed (see `check()`).
 *
 * ── A newer app bundle ───────────────────────────────────────────────────────────────────────
 *
 * Offline at start, a stored copy could be OLDER than what a freshly installed app bundles. So
 * `restore()` lets the store win only when it was adopted against this same bundle or is at least as
 * new as it; otherwise it adds only names the bundle does not carry. Online, `current.json` decides.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, openSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";

export type Lane = "live" | "ptu";

/** How often an installed app asks whether a new pull has been published. */
export const GAME_DATA_CHECK_MS = 60 * 60_000;

/**
 * The published datasets this app reads, and the fixed name the LIVE lane writes each under.
 * `versioned`: also placed under the server's own `<dataset>.<cl>.json` name. A published dataset not
 * listed here (`mission-extra`, `crafting-quality`) is the site's alone and is never downloaded.
 */
export const DATASET_TARGETS: Record<string, { versioned: boolean; fixed: string }> = {
  "blueprints":       { versioned: true,  fixed: "blueprints.latest.json" },
  "blueprint-detail": { versioned: true,  fixed: "blueprint-detail.latest.json" },
  "lang":             { versioned: true,  fixed: "lang.latest.json" },
  "mission-facts":    { versioned: true,  fixed: "mission-facts.latest.json" },
  "rep-scopes":       { versioned: false, fixed: "rep-scopes.json" },
  "hauling-orders":   { versioned: false, fixed: "hauling-orders.json" },
  "mineables":        { versioned: false, fixed: "mineables.json" },
  "ships":            { versioned: false, fixed: "ships.json" },
  "locations-xyz":    { versioned: false, fixed: "locations-xyz.latest.json" },
  "guild-contracts":  { versioned: false, fixed: "guild-contracts.json" },
};

/** The names a published file is placed under in `dataDir`, for one lane. Empty = not ours. */
export function targetsFor(lane: Lane, key: string, file: string): string[] {
  const t = DATASET_TARGETS[key];
  if (!t || !validFileName(key, file)) return [];
  if (lane === "ptu") return t.versioned ? [file] : [];
  return t.versioned ? [file, t.fixed] : [t.fixed];
}

/** 🔴 A file name comes off the network and is then written to disk, so it must be exactly
 *  `<dataset>.<digits>.json`: no separator, no `..`, nothing that could leave the data dir. */
export function validFileName(key: string, file: unknown): file is string {
  if (typeof file !== "string" || !/^[a-z-]+$/.test(key)) return false;
  return new RegExp("^" + key + "\\.\\d+\\.json$").test(file);
}

export interface CurrentFile {
  file: string;
  sha256: string;
  bytes?: number;
  carriedFrom?: string;
  path?: string;
}

/** `sc-data-current/1`, as `sc-data.mjs` writes it. */
export interface CurrentJson {
  schema: "sc-data-current/1";
  lane: Lane;
  version: string;
  changelist: string;
  publishId: string;
  revision: number;
  publishedAt: string;
  rolledBack: { from: string; fromVersion?: string; at?: string; reason?: string } | null;
  files: Record<string, CurrentFile>;
}

/** Why the last check ended the way it did. `current`: nothing to download. */
export type CheckResult = "updated" | "current" | "offline" | "failed" | "disabled";

interface LaneState {
  schema: "sc-overlay-game-data/1";
  /** The `current.json` whose files are in the store. null until the first successful check. */
  current: CurrentJson | null;
  adoptedAt: string | null;
  /** The bundled LIVE changelist when `current` was adopted. See "A newer app bundle". */
  bundleCl: string | null;
  lastCheckAt: string | null;
  lastResult: CheckResult | null;
  lastError: string | null;
}

export interface LaneStatus {
  lane: Lane;
  adopted: Pick<CurrentJson, "version" | "changelist" | "publishId" | "revision" | "publishedAt" | "rolledBack"> | null;
  adoptedAt: string | null;
  lastCheckAt: string | null;
  lastResult: CheckResult | null;
  lastError: string | null;
}

export interface GameDataStatus {
  enabled: boolean;
  /** The lane the app is reading for the game it is watching right now. */
  lane: Lane;
  checking: boolean;
  live: LaneStatus;
  ptu: LaneStatus;
}

export interface GameDataOptions {
  /** The writable data dir every reader uses (`%APPDATA%/sc-blueprint-tracker/data`). */
  dataDir: string;
  /** The read-only bundle `seedDataDir()` copies from. Used for the newer-bundle rule. */
  bundledDataDir: string;
  /** Where the durable copies live. Must NOT be `dataDir` (it is re-seeded every start). */
  storeDir: string;
  /** `https://subliminal.gg/sc`. The PTU lane is `${baseUrl}/ptu`. */
  baseUrl: string;
  /** The "Game data updates" setting. false = local only: no request is made at all. */
  enabled: () => boolean;
  /** The lane of the game being watched (PTU mode when its log says a test server). */
  lane: () => Lane;
  /** Called after a check put new content into `dataDir`, with the dataset keys that changed. */
  onUpdated?: (keys: string[], lane: Lane) => void;
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
}

const sha256 = (buf: Buffer | string) => createHash("sha256").update(buf).digest("hex");

function sha256OfFile(p: string): string | null {
  try { return sha256(readFileSync(p)); } catch { return null; }
}

/** Write via a temp file + rename, so a reader can never see half a dataset. */
function writeAtomic(p: string, buf: Buffer): void {
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, buf);
  renameSync(tmp, p);
}

/** The changelist the bundled LIVE dataset was built from. Read off the head of the file: the
 *  field sits in the first few hundred bytes, and parsing 4.5 MB to get one string is waste. */
export function bundledChangelist(bundledDataDir: string): string | null {
  const p = join(bundledDataDir, "blueprints.latest.json");
  let fd: number | null = null;
  try {
    fd = openSync(p, "r");
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return /"changelist"\s*:\s*"(\d+)"/.exec(buf.subarray(0, n).toString("utf8"))?.[1] ?? null;
  } catch {
    return null;
  } finally {
    if (fd != null) try { closeSync(fd); } catch { /* ignore */ }
  }
}

/** Is this a `current.json` we can act on? Anything else is treated as a failed check. */
export function parseCurrent(text: string, lane: Lane): CurrentJson | string {
  let j: CurrentJson;
  try { j = JSON.parse(text) as CurrentJson; } catch { return "current.json did not parse"; }
  if (!j || j.schema !== "sc-data-current/1") return `unexpected schema ${JSON.stringify(j?.schema)}`;
  if (j.lane !== lane) return `asked for the ${lane} lane and got ${JSON.stringify(j.lane)}`;
  if (typeof j.changelist !== "string" || !/^\d+$/.test(j.changelist)) return "no changelist";
  if (typeof j.publishId !== "string" || !j.publishId) return "no publishId";
  if (!j.files || typeof j.files !== "object") return "no files";
  for (const [key, f] of Object.entries(j.files)) {
    if (!DATASET_TARGETS[key]) continue; // the site's own datasets; never ours to check
    if (!f || !validFileName(key, f.file)) return `${key}: bad file name ${JSON.stringify(f?.file)}`;
    if (typeof f.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(f.sha256)) return `${key}: bad sha256`;
  }
  return j;
}

export class GameDataClient {
  private readonly o: GameDataOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly log: (msg: string) => void;
  private inflight: Promise<CheckResult> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastLane: Lane | null = null;

  constructor(opts: GameDataOptions) {
    this.o = opts;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.log = opts.log ?? ((m) => console.log(m));
  }

  // ── state ─────────────────────────────────────────────────────────────────────────────────

  private laneDir(lane: Lane): string { return join(this.o.storeDir, lane); }
  private statePath(lane: Lane): string { return join(this.laneDir(lane), "state.json"); }

  private readState(lane: Lane): LaneState {
    const empty: LaneState = { schema: "sc-overlay-game-data/1", current: null, adoptedAt: null, bundleCl: null,
      lastCheckAt: null, lastResult: null, lastError: null };
    try {
      const j = JSON.parse(readFileSync(this.statePath(lane), "utf8")) as LaneState;
      if (j?.schema !== "sc-overlay-game-data/1") return empty;
      return { ...empty, ...j };
    } catch {
      return empty;
    }
  }

  private writeState(lane: Lane, s: LaneState): void {
    try {
      mkdirSync(this.laneDir(lane), { recursive: true });
      writeAtomic(this.statePath(lane), Buffer.from(JSON.stringify(s, null, 2) + "\n"));
    } catch (e) {
      this.log(`[game-data] could not save ${lane} state: ${String(e)}`);
    }
  }

  // ── restore: no network ───────────────────────────────────────────────────────────────────

  /**
   * Put the stored copies back into `dataDir`. Call right AFTER `seedDataDir()` and BEFORE any reader
   * loads, so the first read already sees the freshest copy we hold. Synchronous and offline: it runs
   * whatever the "Game data updates" setting says, because "local only" still means the last
   * downloaded data (Sub, 2026-12-18). Returns how many files it placed.
   */
  restore(): number {
    let placed = 0;
    const bundleCl = bundledChangelist(this.o.bundledDataDir);
    for (const lane of ["live", "ptu"] as Lane[]) {
      const st = this.readState(lane);
      const cur = st.current;
      if (!cur) continue;
      // The store wins over the bundle when it was adopted against this very bundle (including a
      // rollback below it), or when it is at least as new. PTU never collides with the bundle.
      const storeWins = lane === "ptu" || st.bundleCl === bundleCl || !bundleCl ||
        Number(cur.changelist) >= Number(bundleCl);
      for (const [key, f] of Object.entries(cur.files)) {
        const targets = targetsFor(lane, key, f.file);
        if (!targets.length) continue;
        const src = join(this.laneDir(lane), f.file);
        let buf: Buffer;
        try { buf = readFileSync(src); } catch { continue; }
        if (sha256(buf) !== f.sha256) {
          this.log(`[game-data] stored ${lane} ${f.file} does not match its sha256; skipped until the next check`);
          continue;
        }
        for (const t of targets) {
          if (!storeWins && existsSync(join(this.o.bundledDataDir, t))) continue;
          try { writeAtomic(join(this.o.dataDir, t), buf); placed++; } catch (e) {
            this.log(`[game-data] could not place ${t}: ${String(e)}`);
          }
        }
      }
    }
    if (placed) this.log(`[game-data] restored ${placed} file(s) from the last download`);
    return placed;
  }

  // ── check: the only network path ──────────────────────────────────────────────────────────

  /** Check one lane now (default: the lane of the game being watched). Never throws; concurrent
   *  callers share one check. */
  check(lane: Lane = this.o.lane()): Promise<CheckResult> {
    if (this.inflight) return this.inflight;
    this.lastLane = lane;
    this.inflight = this.runCheck(lane).catch((e) => {
      this.log(`[game-data] check failed: ${String(e)}`);
      return "failed" as CheckResult;
    }).finally(() => { this.inflight = null; });
    return this.inflight;
  }

  private url(lane: Lane, file: string): string {
    return `${this.o.baseUrl.replace(/\/+$/, "")}${lane === "ptu" ? "/ptu" : ""}/${file}`;
  }

  private async runCheck(lane: Lane): Promise<CheckResult> {
    const st = this.readState(lane);
    // 🔑 The opt-out is enforced HERE, inside the only function that makes a request, so no caller
    // (timer, lane flip, a future button) can route around it.
    if (!this.o.enabled()) return "disabled";

    const finish = (result: CheckResult, error: string | null = null): CheckResult => {
      st.lastCheckAt = new Date().toISOString();
      st.lastResult = result;
      st.lastError = error;
      this.writeState(lane, st);
      if (error) this.log(`[game-data] ${lane}: ${result}: ${error}`);
      return result;
    };

    let text: string;
    try {
      const res = await this.fetchImpl(this.url(lane, "current.json"), { signal: AbortSignal.timeout(30_000), cache: "no-store" });
      if (!res.ok) return finish("failed", `current.json answered HTTP ${res.status}`);
      text = await res.text();
    } catch (e) {
      return finish("offline", `current.json: ${(e as Error)?.message ?? String(e)}`);
    }
    const cur = parseCurrent(text, lane);
    if (typeof cur === "string") return finish("failed", cur);

    // Gather every file the app reads from this publish: from the store, from a local copy that
    // already matches (the bundle often IS the published build), or from the network.
    const ready = new Map<string, Buffer>(); // key -> verified bytes
    const prev = st.current;
    for (const [key, f] of Object.entries(cur.files)) {
      const targets = targetsFor(lane, key, f.file);
      if (!targets.length) continue;
      const local = [join(this.laneDir(lane), f.file), join(this.o.dataDir, f.file), ...targets.map((t) => join(this.o.dataDir, t))];
      let buf: Buffer | null = null;
      for (const p of local) {
        try {
          const b = readFileSync(p);
          if (sha256(b) === f.sha256) { buf = b; break; }
        } catch { /* not there */ }
      }
      if (!buf) {
        try {
          const res = await this.fetchImpl(this.url(lane, f.file), { signal: AbortSignal.timeout(180_000) });
          if (!res.ok) return finish("failed", `${f.file} answered HTTP ${res.status}`);
          const b = Buffer.from(await res.arrayBuffer());
          const got = sha256(b);
          if (got !== f.sha256) return finish("failed", `${f.file}: sha256 ${got.slice(0, 12)} is not the published ${f.sha256.slice(0, 12)}`);
          JSON.parse(b.toString("utf8")); // a published file always parses; belt and braces
          buf = b;
        } catch (e) {
          return finish("offline", `${f.file}: ${(e as Error)?.message ?? String(e)}`);
        }
      }
      ready.set(key, buf);
    }

    // 🔑 ALL OR NOTHING. Every file verified, so swap them in together. A partial swap would mix two
    // publishes in a way the publisher never produced.
    mkdirSync(this.laneDir(lane), { recursive: true });
    const changed: string[] = [];
    for (const [key, buf] of ready) {
      const f = cur.files[key];
      const storePath = join(this.laneDir(lane), f.file);
      if (sha256OfFile(storePath) !== f.sha256) writeAtomic(storePath, buf);
      let wrote = false;
      for (const t of targetsFor(lane, key, f.file)) {
        const p = join(this.o.dataDir, t);
        if (sha256OfFile(p) === f.sha256) continue;
        writeAtomic(p, buf);
        wrote = true;
      }
      if (wrote) changed.push(key);
    }

    // A rollback withdrew the publish we held: its build-named files must not stay behind as an
    // exact changelist match. Only files the new current does not name, and only build names.
    if (cur.rolledBack && prev && prev.publishId !== cur.publishId) {
      const keep = new Set(Object.values(cur.files).map((f) => f.file));
      for (const [key, f] of Object.entries(prev.files)) {
        if (keep.has(f.file) || !DATASET_TARGETS[key]?.versioned || !validFileName(key, f.file)) continue;
        for (const p of [join(this.o.dataDir, f.file), join(this.laneDir(lane), f.file)]) {
          try { rmSync(p, { force: true }); } catch { /* best effort */ }
        }
        if (!changed.includes(key)) changed.push(key);
        this.log(`[game-data] ${lane}: removed withdrawn ${f.file} (rolled back from ${cur.rolledBack.fromVersion ?? cur.rolledBack.from})`);
      }
    }

    // Drop stored copies the new publish no longer names, so the store holds one publish.
    const named = new Set(Object.values(cur.files).map((f) => f.file));
    try {
      for (const name of readdirSync(this.laneDir(lane))) {
        if (name === "state.json" || named.has(name)) continue;
        rmSync(join(this.laneDir(lane), name), { force: true });
      }
    } catch { /* best effort */ }

    const isNew = !prev || prev.publishId !== cur.publishId || prev.revision !== cur.revision;
    st.current = cur;
    if (isNew || !st.adoptedAt) st.adoptedAt = new Date().toISOString();
    st.bundleCl = bundledChangelist(this.o.bundledDataDir);
    const result: CheckResult = changed.length ? "updated" : "current";
    finish(result);
    if (isNew) this.log(`[game-data] ${lane}: now on ${cur.version} (${cur.publishId}, revision ${cur.revision})` +
      (changed.length ? `; updated ${changed.join(", ")}` : "; every file already matched"));
    if (changed.length) {
      try { this.o.onUpdated?.(changed, lane); } catch (e) { this.log(`[game-data] reload after update failed: ${String(e)}`); }
    }
    return result;
  }

  // ── schedule ──────────────────────────────────────────────────────────────────────────────

  /** First check after `firstDelayMs` (so it does not compete with startup), then hourly. */
  start(firstDelayMs = 15_000): void {
    const t = setTimeout(() => void this.check(), firstDelayMs);
    t.unref?.();
    this.timer = setInterval(() => void this.check(), GAME_DATA_CHECK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The watched game moved between LIVE and a test server: check the other lane now rather than
   *  waiting up to an hour. Cheap to call on every tracker change. */
  noteLane(): void {
    const lane = this.o.lane();
    if (this.lastLane !== null && lane !== this.lastLane) void this.check(lane);
  }

  // ── status ────────────────────────────────────────────────────────────────────────────────

  status(): GameDataStatus {
    const laneStatus = (lane: Lane): LaneStatus => {
      const st = this.readState(lane);
      const c = st.current;
      return {
        lane,
        adopted: c ? { version: c.version, changelist: c.changelist, publishId: c.publishId, revision: c.revision,
          publishedAt: c.publishedAt, rolledBack: c.rolledBack ?? null } : null,
        adoptedAt: st.adoptedAt, lastCheckAt: st.lastCheckAt, lastResult: st.lastResult, lastError: st.lastError,
      };
    };
    return { enabled: this.o.enabled(), lane: this.o.lane(), checking: this.inflight != null,
      live: laneStatus("live"), ptu: laneStatus("ptu") };
  }
}

/** Copy helper kept for tests: seed a dir the way `seedDataDir()` does. */
export function seedLikeTheApp(bundledDataDir: string, dataDir: string): void {
  mkdirSync(dataDir, { recursive: true });
  for (const f of readdirSync(bundledDataDir)) if (f.endsWith(".json")) copyFileSync(join(bundledDataDir, f), join(dataDir, f));
}
