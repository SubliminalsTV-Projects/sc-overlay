/**
 * The game-data client end to end: the REAL sidecar, a throwaway profile, and a LOCAL fixture of
 * subliminal.gg's `/sc/` store (SC_GAME_DATA_URL). Never the live site.
 *
 * What only a running sidecar can show: a new publish reaching the tracker with no restart, the
 * "Game data updates" switch persisting through /api/config, a restart restoring the download
 * over the re-seeded bundle, and "local only" making no request at all, including the scheduled
 * check after boot. The mechanism's edge cases (rollback, carriedFrom, the bundle rule, hostile
 * names) are in game-data.test.ts.
 *
 * Run with:  npx tsx src/game-data-sidecar.test.ts      (about a minute: it boots the sidecar twice)
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

let failed = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"}  ${name}${detail && !cond ? "  [" + detail + "]" : ""}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const ROOT = resolve(".");
const TSX = join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const PORT = 8805; // never 8778: that is Sub's dev app
const BASE = `http://127.0.0.1:${PORT}`;

// ── the fixture store ─────────────────────────────────────────────────────────────────────────
const files = new Map<string, string>();
let current: unknown = null;
const requests: string[] = [];
let site: Server | null = null;
let siteUrl = "";

async function startSite(): Promise<void> {
  site = createServer((req, res) => {
    const path = (req.url ?? "").replace(/^\/sc\/?/, "");
    requests.push(path);
    if (path === "current.json" && current) {
      res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(current)); return;
    }
    const f = files.get(path);
    if (f == null) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "Content-Type": "application/json" }); res.end(f);
  });
  await new Promise<void>((r) => site!.listen(0, "127.0.0.1", () => r()));
  const a = site.address();
  siteUrl = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}/sc`;
}

// A real blueprint dataset (the bundled one), relabeled as a build the app has never seen, so the
// tracker really loads it and /api/game-data's `inUse` names it.
const NEW_CL = "99999901";
const NEW_VERSION = `4.10.9-LIVE.${NEW_CL}`;
const bundledBp = JSON.parse(readFileSync(join(ROOT, "data", "blueprints.latest.json"), "utf8"));
const BUNDLED_VERSION: string = bundledBp.version;
const newBp = JSON.stringify({ ...bundledBp, version: NEW_VERSION, changelist: NEW_CL });
// The Guild Contracts widget's data, relabeled the same way, so /api/guilds' `version` names it.
const bundledGuilds = JSON.parse(readFileSync(join(ROOT, "data", "guild-contracts.json"), "utf8"));
const newGuilds = JSON.stringify({ ...bundledGuilds, version: NEW_VERSION, changelist: NEW_CL });

function publish(revision: number, opts: { badSha?: boolean } = {}): void {
  const file = `blueprints.${NEW_CL}.json`;
  const gfile = `guild-contracts.${NEW_CL}.json`;
  files.set(file, newBp);
  files.set(gfile, newGuilds);
  current = {
    schema: "sc-data-current/1", lane: "live", version: NEW_VERSION, changelist: NEW_CL,
    publishId: `fixture-${revision}`, revision, publishedAt: "2026-12-18T20:00:00Z", rolledBack: null,
    files: {
      blueprints: { file, sha256: opts.badSha ? sha("not it") : sha(newBp), bytes: newBp.length },
      "guild-contracts": { file: gfile, sha256: sha(newGuilds), bytes: newGuilds.length },
    },
  };
}

// ── the sidecar ───────────────────────────────────────────────────────────────────────────────
const profile = mkdtempSync(join(tmpdir(), "game-data-e2e-"));
const userDir = join(profile, "sc-blueprint-tracker");
mkdirSync(userDir, { recursive: true });
// A log of our own, so the sidecar never auto-detects (and reads) the real game's log.
const logPath = join(profile, "Game.log");
writeFileSync(logPath, "");
writeFileSync(join(userDir, "config.json"), JSON.stringify({ logPath, setupDone: true, shareLogs: false }, null, 2));

let child: ChildProcess | null = null;
let sidecarLog = "";
async function boot(): Promise<void> {
  sidecarLog = "";
  child = spawn(process.execPath, [TSX, join(ROOT, "src", "overlay-server.ts")], {
    cwd: ROOT, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env, APPDATA: profile, HOME: profile, PORT: String(PORT), SC_NO_SYNC: "1", SC_DEV: "",
      SC_GAME_DATA_URL: siteUrl, SC_EVENTS_URL: `${siteUrl}/events.json`,
      SC_POOL_URL: "", SC_TRADE_URL: "", SC_VERSE_URL: "", SC_EMOTE_PROXY: "0",
    },
  });
  child.stdout?.on("data", (d) => { sidecarLog += d; });
  child.stderr?.on("data", (d) => { sidecarLog += d; });
  for (let i = 0; i < 120; i++) {
    await sleep(500);
    try { if ((await fetch(`${BASE}/api/instance`, { signal: AbortSignal.timeout(1000) })).ok) return; } catch { /* not up */ }
  }
  throw new Error(`sidecar on :${PORT} never answered\n${sidecarLog.slice(-2000)}`);
}
function stop(): void {
  if (!child?.pid) return;
  // Our own child's tree, by pid: tsx starts node under it, and only /T reaches that.
  try { execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch { child.kill(); }
  child = null;
}
const status = async (q = "") => (await fetch(`${BASE}/api/game-data${q}`, { cache: "no-store" })).json();
const setUpdates = (on: boolean) => fetch(`${BASE}/api/config`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ gameDataUpdates: on }),
});

try {
  await startSite();
  publish(1);
  await boot();

  // ── a new publish reaches the running tracker ───────────────────────────────────────────────
  const s0 = await status();
  const guildsVersion = async () => (await (await fetch(`${BASE}/api/guilds`, { cache: "no-store" })).json()).version;
  const g0 = await guildsVersion();
  check("before a check: the bundled data is in use", s0.inUse === BUNDLED_VERSION && s0.live.adopted === null, JSON.stringify(s0));
  check("(control) before a check: Guild Contracts reads the bundled copy", g0 === bundledGuilds.version, String(g0));
  check("updates default to ON", s0.enabled === true);
  const s1 = await status("?check=1");
  check("a check adopts the published build", s1.live.adopted?.publishId === "fixture-1" && s1.live.lastResult === "updated", JSON.stringify(s1.live));
  check("the tracker is using it with no restart", s1.inUse === NEW_VERSION, s1.inUse);
  // 🔑 Negative control: drop the has("guild-contracts") line in overlay-server.ts's
  // onGameDataUpdated and this fails, though the file is on disk (the widget only reads at boot).
  const g1 = await guildsVersion();
  check("Guild Contracts is using the published copy with no restart", g1 === NEW_VERSION, String(g1));
  check("it landed in the writable data dir", existsSync(join(userDir, "data", `blueprints.${NEW_CL}.json`)));
  check("...and in the durable store", existsSync(join(userDir, "game-data", "live", `blueprints.${NEW_CL}.json`)));
  const diag = await (await fetch(`${BASE}/api/diagnostics`)).json();
  check("diagnostics carries the game-data status", diag?.data?.gameData?.live?.adopted?.publishId === "fixture-1");

  // ── a publish that fails its sha256 changes nothing ─────────────────────────────────────────
  publish(2, { badSha: true });
  const s2 = await status("?check=1");
  check("a sha mismatch is refused", s2.live.lastResult === "failed" && s2.live.adopted?.publishId === "fixture-1", JSON.stringify(s2.live));
  check("...and the tracker keeps the data in hand", s2.inUse === NEW_VERSION);

  // ── offline: the app carries on ─────────────────────────────────────────────────────────────
  const savedUrl = siteUrl;
  await new Promise<void>((r) => site!.close(() => r()));
  site = null;
  const s3 = await status("?check=1");
  check("offline is reported, not thrown", s3.live.lastResult === "offline", JSON.stringify(s3.live));
  check("...and the app still answers", (await fetch(`${BASE}/api/missions`)).ok && s3.inUse === NEW_VERSION);
  // Bring the fixture back on the SAME address the sidecar was given.
  const port = Number(new URL(savedUrl).port);
  site = createServer((req, res) => {
    const path = (req.url ?? "").replace(/^\/sc\/?/, "");
    requests.push(path);
    if (path === "current.json" && current) { res.writeHead(200); res.end(JSON.stringify(current)); return; }
    const f = files.get(path);
    if (f == null) { res.writeHead(404); res.end(); return; }
    res.writeHead(200); res.end(f);
  });
  await new Promise<void>((r) => site!.listen(port, "127.0.0.1", () => r()));
  publish(3);

  // ── local only ──────────────────────────────────────────────────────────────────────────────
  requests.length = 0;
  await status("?check=1");
  check("(control) the fixture sees the sidecar's requests while updates are on", requests.includes("current.json"), requests.join(","));
  await setUpdates(false);
  await sleep(400); // saveConfig is async
  requests.length = 0;
  const s4 = await status("?check=1");
  check("local only: status says so", s4.enabled === false);
  check("local only: a check makes NO request", requests.length === 0, requests.join(","));
  check("local only: the setting is saved", JSON.parse(readFileSync(join(userDir, "config.json"), "utf8")).gameDataUpdates === false);

  // ── restart while local only: the download is restored over the re-seeded bundle, and the
  //    scheduled check (15 s after boot) asks nothing either ────────────────────────────────────
  stop();
  await sleep(1500);
  requests.length = 0;
  await boot();
  const s5 = await status();
  check("after a restart, the last download is still in use", s5.inUse === NEW_VERSION, s5.inUse);
  check("...and Guild Contracts still reads it too", (await guildsVersion()) === NEW_VERSION);
  await sleep(18_000);
  check("local only: no request at boot or at the scheduled check", requests.length === 0, requests.join(","));

  // ── switching it back on catches up at once ─────────────────────────────────────────────────
  await setUpdates(true);
  for (let i = 0; i < 20 && !requests.includes("current.json"); i++) await sleep(250);
  check("turning updates back on checks immediately", requests.includes("current.json"), requests.join(","));
} catch (e) {
  failed++;
  console.log("FAIL  the suite threw: " + String((e as Error)?.stack ?? e));
  console.log(sidecarLog.slice(-1500));
} finally {
  stop();
  site?.close();
  await sleep(800);
  rmSync(profile, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} FAILED` : "\nall game-data sidecar checks passed");
process.exit(failed ? 1 : 0);
