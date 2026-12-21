// PTU MODE, END TO END: a test-server session must not reach anything that is LIVE.
//
// Sub, 2026-12-04: "I was also wondering if there could be like a test you could run to make
// sure it doesn't pollute the live data."
//
// The unit suite (`test:ptumode`) proves each guard in isolation. This one runs the REAL sidecar
// (src/overlay-server.ts, the process the app spawns) against:
//   - a throwaway %APPDATA% profile, so Sub's own collection is never in reach;
//   - a synthetic Game.log whose header says PTU;
//   - a FAKE subliminal.gg (SC_SYNC_BASE) that records every request the sidecar makes.
// Sync is switched ON with a token, so every upload path is armed exactly as it is for a player.
//
// It then plays a session through the real log parser: a contract accepted, a blueprint received,
// the contract completed. It also presses the three buttons that write on the player's behalf
// (a mission report, a fabricator "I own this", an event-reward answer).
//
// 🔑 THE SAME SCENARIO RUNS A SECOND TIME WITH A LIVE HEADER, AND THAT RUN MUST UPLOAD. Without it,
// "the fake site received nothing" is satisfied by a harness that cannot see uploads at all — a
// wrong port, a sync that never armed, a flush that never ran. The LIVE run proves every one of
// those pipes is connected before the PTU run is allowed to say they stayed shut.
//
// Usage: npm run test:ptunopollution            (both runs, ~80 s, in parallel)
//        npm run test:ptunopollution -- --ptu-only   (the negative-control runner uses this)

import { createServer, type IncomingMessage } from "node:http";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync, appendFileSync, readFileSync, existsSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const TSX = join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const PTU_ONLY = process.argv.includes("--ptu-only");

let failures = 0;
let passes = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) { passes++; console.log(`  ok   ${name}`); }
  else { failures++; console.log(`  FAIL ${name}${detail ? `  [${detail}]` : ""}`); }
}
const note = (s: string) => console.log(`  note ${s}`);

// --- the fixture: a real contract and one of its real pool blueprints, from the shipped data ---
// 5.0 LIVE: rep only counts on REP_ERA+ sessions, so the LIVE half must be a 5.0 session.
const CL = "13468618";
const ds = JSON.parse(readFileSync(join(ROOT, "data", `blueprints.${CL}.json`), "utf8"));
const MISSION_KEY = "Battaglia_CreateUplink";
const mission = ds.missions[MISSION_KEY];
const TITLE: string = mission?.title ?? "";
const poolEntry = mission ? (Object.values(mission.pools)[0] as Array<{ blueprint: string; item: string }>)[0] : null;
const BP: string = poolEntry?.blueprint ?? "";
// The blueprint's UUID, so "is it in the LIVE collection?" is asked by id, not by display name.
const BP_UUID: string = poolEntry?.item ?? "";

const MID = "7d1e2c44-5b6a-4f00-9c1d-aa00bb11cc22";
const ZERO = "00000000-0000-0000-0000-000000000000";
const stamp = (offsetS: number) => new Date(Date.now() + offsetS * 1000).toISOString();
const notif = (ts: string, text: string, n: number, mid: string) =>
  `<${ts}> [Notice] <SHUDEvent_OnNotification> Added notification "${text}" [${n}] to queue. New queue size: 1, MissionId: [${mid}], ObjectiveId: [] [Team_CoreGameplayFeatures][Missions][Comms]\n`;

type Req = { method: string; path: string; body: string };
type Result = {
  env: string;
  reqs: Req[];
  view: Record<string, unknown> | null;
  collected: string;
  ptuUnlocks: string;
  completionQueue: string;
  feedbackStore: string;
  fabSeen: { status: number; body: string };
  feedbackPost: { status: number; body: string };
  rewardPost: { status: number; body: string };
  sidecarLog: string;
};

function startFakeSite(): Promise<{ url: string; reqs: Req[]; close: () => void }> {
  const reqs: Req[] = [];
  const srv = createServer((req: IncomingMessage, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      reqs.push({ method: req.method ?? "", path: req.url ?? "", body });
      // The events feed 404s so the app keeps its bundled events (the reward answer below names a
      // real one). Everything else answers as a success would.
      if (req.url?.startsWith("/sc/events.json")) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  return new Promise((ok) => srv.listen(0, "127.0.0.1", () => {
    const a = srv.address();
    ok({ url: `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`, reqs, close: () => srv.close() });
  }));
}

async function http(port: number, method: string, path: string, body?: unknown): Promise<{ status: number; body: string }> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { "Content-Type": "application/json", Origin: `http://localhost:${port}` },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    return { status: r.status, body: await r.text() };
  } catch (e) {
    return { status: -1, body: String(e) };
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const readOr = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");

async function runScenario(env: "PTU" | "PUB", port: number): Promise<Result> {
  const site = await startFakeSite();
  const profile = mkdtempSync(join(tmpdir(), `ptu-e2e-${env}-`));
  const userDir = join(profile, "sc-blueprint-tracker");
  mkdirSync(userDir, { recursive: true });
  const logPath = join(profile, "Game.log");

  // The session as the game writes it: header first, then a contract accepted.
  writeFileSync(logPath,
    `<${stamp(-60)}> ProductVersion: 5.0.0.13468618 Changelist: ${CL}\n` +
    `<${stamp(-60)}>    [Cmdline* ] --envtag='${env}'\n` +
    notif(stamp(-50), `Contract Accepted:  ${TITLE}: `, 40, MID));

  writeFileSync(join(userDir, "config.json"), JSON.stringify({
    logPath, syncEnabled: true, syncToken: "ptu-e2e-token", setupDone: true, shareLogs: false,
  }, null, 2));

  const child: ChildProcess = spawn(process.execPath, [TSX, join(ROOT, "src", "overlay-server.ts")], {
    cwd: ROOT,
    windowsHide: true,
    env: {
      ...process.env,
      APPDATA: profile,
      PORT: String(port),
      SC_SYNC_BASE: site.url,
      SC_EVENTS_URL: `${site.url}/sc/events.json`,
      SC_POOL_URL: "", SC_TRADE_URL: "", SC_VERSE_URL: "", SC_EMOTE_PROXY: "0",
      SC_NO_SYNC: "", SC_DEV: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let sidecarLog = "";
  child.stdout?.on("data", (d) => { sidecarLog += d; });
  child.stderr?.on("data", (d) => { sidecarLog += d; });

  try {
    let up = false;
    for (let i = 0; i < 120 && !up; i++) {
      await sleep(500);
      up = (await http(port, "GET", "/api/instance")).status === 200;
    }
    if (!up) throw new Error(`sidecar on :${port} never answered\n${sidecarLog.slice(-2000)}`);

    // Lines arriving through the LIVE WATCHER (not the startup seed): the blueprint, then the end.
    await sleep(1500);
    appendFileSync(logPath, notif(stamp(0), `Received Blueprint: ${BP}: `, 22, ZERO));
    appendFileSync(logPath,
      `<${stamp(1)}> [Notice] <MissionEnded> Received MissionEnded push message for: mission_id ${MID} - mission_state MISSION_STATE_COMPLETED [Team_GameServices][Missions]\n` +
      notif(stamp(1), `Contract Complete: ${TITLE}: `, 80, MID));
    await sleep(3000);

    // The three writes a player makes by hand.
    const fabSeen = await http(port, "POST", "/api/fab/seen", { name: BP });
    const feedbackPost = await http(port, "POST", "/api/mission-feedback", { contractKey: MISSION_KEY, difficulty: 3, solo: true });
    const rewardPost = await http(port, "POST", "/api/events/reward", { event: "orison-relief", tier: 15, source: "typed", name: "A typed reward" });

    // Long enough for every flush timer to have fired at least once: sync 1.5 s debounce,
    // feedback 15 s, reward answers 20 s, completions 60 s.
    await sleep(68_000);

    const viewRes = await http(port, "GET", "/api/missions");
    let view: Record<string, unknown> | null = null;
    try { view = JSON.parse(viewRes.body); } catch { /* reported below */ }

    return {
      env, reqs: site.reqs, view,
      collected: readOr(join(userDir, "collected.json")),
      ptuUnlocks: readOr(join(userDir, "ptu-unlocks.json")),
      completionQueue: readOr(join(userDir, "completion-queue.json")),
      feedbackStore: readOr(join(userDir, "mission-feedback.json")),
      fabSeen, feedbackPost, rewardPost, sidecarLog,
    };
  } finally {
    // Kill exactly the tree WE spawned, by its pid. Nothing else on the machine is touched.
    try { execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch { child.kill(); }
    site.close();
    await sleep(500);
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* a handle may linger */ }
  }
}

/** Battaglia rep the tracker credited locally (repWitnessed is keyed by giver). */
const repOf = (collected: string): number => { try { return JSON.parse(collected).repWitnessed?.["Recco Battaglia"]?.sum ?? 0; } catch { return -1; } };
const writes = (r: Result) => r.reqs.filter((q) => q.method !== "GET" && q.method !== "HEAD");
const describe = (qs: Req[]) => qs.map((q) => `${q.method} ${q.path.split("?")[0]}`).join(", ") || "(none)";

async function main(): Promise<void> {
  console.log("PTU mode end to end: nothing a test-server session does may reach a LIVE store\n");
  check("fixture: the contract exists in the shipped dataset", !!TITLE, MISSION_KEY);
  check("fixture: its pool has a blueprint", !!BP);
  check("fixture: that blueprint has a UUID to look for", !!BP_UUID, BP);

  const [ptu, live] = await Promise.all([
    runScenario("PTU", 8791),
    PTU_ONLY ? Promise.resolve(null) : runScenario("PUB", 8792),
  ]);

  if (live) {
    console.log("\nLIVE control (same session, LIVE header) — proves the harness can SEE every pipe");
    const w = writes(live);
    note(`LIVE run wrote: ${describe(w)}`);
    const syncPost = w.filter((q) => q.path.startsWith("/api/sc/sync")).pop();
    check("LIVE: the collection sync reached the fake site", !!syncPost, describe(w));
    check("LIVE: ...and it carried the blueprint", !!syncPost && syncPost.body.includes(BP_UUID), syncPost?.body.slice(0, 200) ?? "");
    check("LIVE: the mission completion reached the fake site", w.some((q) => q.path.startsWith("/api/sc/mission-completions")), describe(w));
    check("LIVE: the mission report reached the fake site", w.some((q) => q.path.startsWith("/api/sc/mission-feedback")), describe(w));
    check("LIVE: the event-reward answer reached the fake site", w.some((q) => q.path.startsWith("/api/sc/event-reward")), describe(w));
    check("LIVE: the blueprint is in the LIVE collection", live.collected.includes(`"${BP}"`));
    check("LIVE: the fabricator tick was accepted", live.fabSeen.status === 200 && !live.fabSeen.body.includes("test-server"), live.fabSeen.body);
    check("LIVE: the mission raised the local reputation estimate", repOf(live.collected) > 0, `sum ${repOf(live.collected)}`);
  }

  console.log("\nPTU run");
  const v = (ptu.view ?? {}) as { logEnv?: string; envIsLive?: boolean; ptuUnlockCount?: number };
  // Positive first: the session really was read. Without these, every "nothing happened" below
  // is satisfied by a sidecar that never parsed a line.
  check("PTU: the sidecar read the header as PTU", v.logEnv === "PTU" && v.envIsLive === false, JSON.stringify({ logEnv: v.logEnv, envIsLive: v.envIsLive }));
  check("PTU: the blueprint receipt WAS parsed (kept in the PTU list)", ptu.ptuUnlocks.includes(BP), ptu.ptuUnlocks.slice(0, 200) || "(no ptu-unlocks.json)");
  check("PTU: the view counts it as a PTU unlock", (v.ptuUnlockCount ?? 0) >= 1, String(v.ptuUnlockCount));

  const w = writes(ptu);
  check("PTU: NOT ONE write request reached the site", w.length === 0, describe(w));
  check("PTU: no collection sync was sent", !ptu.reqs.some((q) => q.path.startsWith("/api/sc/sync")));
  check("PTU: the blueprint is NOT in the LIVE collection file", !!ptu.collected && !ptu.collected.includes(BP_UUID) && !ptu.collected.includes(`"${BP}"`),
    ptu.collected ? "found in collected.json" : "(no collected.json was written)");
  check("PTU: the completion was neither queued nor sent", !ptu.reqs.some((q) => q.path.startsWith("/api/sc/mission-completions")) && !ptu.completionQueue.includes(TITLE) && !ptu.completionQueue.includes(MISSION_KEY), ptu.completionQueue.slice(0, 200) || "(sent, or queue empty)");
  check("PTU: the mission report was refused, not stored", ptu.feedbackPost.status === 409 && !ptu.feedbackStore.includes(MISSION_KEY), `${ptu.feedbackPost.status} ${ptu.feedbackPost.body}`);
  check("PTU: the fabricator 'I own this' tick was refused", ptu.fabSeen.body.includes("test-server"), ptu.fabSeen.body);

  // Sub, 2026-12-04: reputation earned on a test server is not LIVE standing, so the local estimate
  // must not move. (The LIVE control above proves the same mission DOES credit it there.)
  check("PTU: the mission did not raise the LIVE reputation estimate", repOf(ptu.collected) === 0, `sum ${repOf(ptu.collected)}`);

  if (failures) {
    console.log(`\n--- sidecar log (PTU), last lines ---\n${ptu.sidecarLog.split("\n").slice(-25).join("\n")}`);
    if (live) console.log(`\n--- sidecar log (LIVE), last lines ---\n${live.sidecarLog.split("\n").slice(-25).join("\n")}`);
  }
  console.log(failures ? `\nFAILED (${failures}) of ${passes + failures}` : `\nall ${passes} tests passed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.log(`  FAIL harness threw  [${e?.stack ?? e}]`); console.log("\nFAILED (1)"); process.exit(1); });
