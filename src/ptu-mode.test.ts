/**
 * PTU MODE (Sub, 2026-12-04).
 *
 * While the Game.log header says a TEST server (PTU, EPTU, …):
 *   - a blueprint receipt goes to a separate PTU list on this PC (`ptu-unlocks.json`), never to the
 *     LIVE collection;
 *   - NOTHING is sent to subliminal.gg — above all not the collection, because every sync push is
 *     an authoritative REPLACE;
 *   - the PTU list is wiped the first time the log shows a NEWER PTU version (5.0 -> 5.1);
 *   - the dataset is fetched from the site's PTU slot (`/sc/ptu/`), never the LIVE location;
 *   - no rotated session from a test server is ever shared.
 *
 * 🔴 THE NEGATIVE CONTROL is section 2: a PTU unlock must never reach the sync call. It is proven
 * against a stubbed fetch that RECORDS, after a positive control showing the same path does POST
 * on LIVE — otherwise "nothing was posted" would pass for free.
 *
 * Run with:  npx tsx src/ptu-mode.test.ts
 */
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------------------------------------
// THE STUB, before anything that could fetch is imported. Records every request; answers 200 to
// the sync and log-share endpoints and 404 to dataset files (so nothing is written to disk).
// ---------------------------------------------------------------------------------------------
interface Req { url: string; body: string }
const reqs: Req[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  reqs.push({ url, body: typeof init?.body === "string" ? init.body : "" });
  if (url.includes("selftest")) return new Response("STUBBED", { status: 200 });
  if (url.endsWith(".json")) return new Response("missing", { status: 404 });
  return new Response(JSON.stringify({ ok: true }), { status: 200 });
}) as typeof fetch;
delete process.env.SC_NO_SYNC; // SiteSync refuses to push under it, which would make section 2 free

const { MissionTracker } = await import("./missions.js");
const { SiteSync } = await import("./sync.js");
const { maybeShareLog } = await import("./log-share.js");

let failed = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"}  ${name}${detail && !cond ? "  [" + detail + "]" : ""}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The stub must answer AND record, or every "nothing was sent" below passes for free.
const st = await fetch("https://example.invalid/selftest");
if ((await st.text()) !== "STUBBED" || reqs.length !== 1) {
  console.log("FAIL  the fetch stub is not installed — refusing to run");
  process.exit(1);
}
reqs.length = 0;

const dataDir = join(import.meta.dirname, "..", "data");
const LIVE_BP = "Morozov-SH Arms";
const PTU_BP = "Lumin V SMG";
const ver = (fam: string, cl = "13165946") => `<2026-12-04T00:00:00.000Z> ProductVersion: ${fam}.190.27847 Changelist: ${cl}`;
const ENV = (e: string) => `<2026-12-04T00:00:00.000Z>    [Cmdline* ] --envtag='${e}'`;
const receive = (t: InstanceType<typeof MissionTracker>, name: string) =>
  t.apply({ kind: "blueprintReceived", ts: new Date().toISOString(), name, missionId: null } as never);
const inGame = (t: InstanceType<typeof MissionTracker>) =>
  t.collectedItemsWithDates().filter((x) => x.source === "in-game");
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

// The PTU blueprint's UUID, from a control tracker on LIVE — so section 2 can look for it by id.
let ptuUuid = "";
{
  const t = new MissionTracker({ dataDir, stateDir: tmp("ptumode-ctl-") });
  t.detectPatch(ver("4.10"));
  receive(t, PTU_BP);
  ptuUuid = inGame(t)[0]?.uuid ?? "";
  check("control: the PTU fixture blueprint resolves to a UUID on LIVE", !!ptuUuid);
}

// =============================================================================================
// 1. THE PTU LIST
// =============================================================================================
{
  const stateDir = tmp("ptumode-1-");
  const t = new MissionTracker({ dataDir, stateDir });
  t.detectPatch(ver("4.10"));
  t.detectPatch(ENV("PUB"));
  receive(t, LIVE_BP);
  // Positive first: on LIVE the same call DOES land in the collection.
  check("LIVE: a receipt lands in the collection", inGame(t).length === 1, String(inGame(t).length));
  check("LIVE: the PTU count is zero", t.view().ptuUnlockCount === 0);

  t.detectPatch(ENV("PTU"));
  check("PTU: the view says not-live", t.view().envIsLive === false && t.view().logEnv === "PTU");
  receive(t, PTU_BP);
  check("PTU: the receipt does NOT reach the LIVE collection", inGame(t).length === 1, String(inGame(t).length));
  check("PTU: it is counted in the PTU list", t.view().ptuUnlockCount === 1, String(t.view().ptuUnlockCount));
  check("PTU: the unlock alert is told it is PTU", t.view().justReceived?.ptu === true);
  check("PTU: the blueprint shows as owned while on PTU", t.isAlreadyOwned(PTU_BP));
  check("PTU: LIVE ownership still shows too", t.isAlreadyOwned(LIVE_BP));
  const file = join(stateDir, "ptu-unlocks.json");
  const disk = existsSync(file) ? readFileSync(file, "utf8") : "";
  check("PTU: the list is saved to ptu-unlocks.json", disk.includes(PTU_BP) && disk.includes('"PTU"'), disk.slice(0, 120));
  check("PTU: ...and recorded against version 4.10", disk.includes('"4.10"'), disk.slice(0, 120));

  // Reload: a new tracker on the same profile, attached to a PTU log, still has the list.
  const t2 = new MissionTracker({ dataDir, stateDir });
  t2.detectPatch(ver("4.10"));
  t2.detectPatch(ENV("PTU"));
  check("PTU: the list survives a restart", t2.view().ptuUnlockCount === 1, String(t2.view().ptuUnlockCount));

  // Isolation: EPTU has its own list.
  t.detectPatch(ENV("EPTU"));
  check("EPTU: does not see the PTU list", t.view().ptuUnlockCount === 0 && !t.isAlreadyOwned(PTU_BP));

  // Back on LIVE: the PTU list is not consulted at all.
  t.detectPatch(ENV("PUB"));
  check("LIVE again: the PTU unlock is not owned", !t.isAlreadyOwned(PTU_BP));
  check("LIVE again: the PTU count reads zero", t.view().ptuUnlockCount === 0);
  check("LIVE again: the collection is still exactly the LIVE receipt", inGame(t).length === 1);

  // Back on PTU: the list is still there (nothing wiped it).
  t.detectPatch(ENV("PTU"));
  check("PTU again: the list is still there", t.view().ptuUnlockCount === 1);

  // An OLDER version (a rotated 4.9 PTU backup replayed) must never wipe, and its receipts are ignored.
  t.detectPatch(ver("4.9", "12344265"));
  check("older version: no wipe", t.view().ptuUnlockCount === 1, String(t.view().ptuUnlockCount));
  receive(t, LIVE_BP);
  check("older version: its receipt is not added to this version's list", t.view().ptuUnlockCount === 1, String(t.view().ptuUnlockCount));

  // A NEWER version wipes, like the server does.
  t.detectPatch(ver("4.11", "13999999"));
  check("newer version: the PTU list is wiped", t.view().ptuUnlockCount === 0, String(t.view().ptuUnlockCount));
  const after = existsSync(file) ? readFileSync(file, "utf8") : ""; // defensive: a FAIL, never a throw
  check("newer version: ...on disk too, and the file now says 4.11", !after.includes(PTU_BP) && after.includes('"4.11"'), after.slice(0, 160));
  check("newer version: the LIVE collection is untouched", inGame(t).length === 1);
  rmSync(stateDir, { recursive: true, force: true });
}

// =============================================================================================
// 2. 🔴 NEGATIVE CONTROL: A PTU UNLOCK NEVER REACHES THE SYNC CALL
// =============================================================================================
{
  const stateDir = tmp("ptumode-2-");
  const t = new MissionTracker({ dataDir, stateDir });
  const sync = new SiteSync("https://sync.invalid");
  // The provider is built EXACTLY as overlay-server.ts builds it.
  sync.setProvider(() => ({ got: t.collectedItemsWithDates(), mission: null, env: t.gameEnv }));
  check("sync: active with a token", sync.configure("tok", true));
  t.on("change", () => sync.markDirty());
  const syncPosts = () => reqs.filter((r) => r.url.includes("/api/sc/sync"));

  t.detectPatch(ver("4.10"));
  t.detectPatch(ENV("PUB"));
  receive(t, LIVE_BP);
  sync.markDirty();
  await sleep(2200);
  // POSITIVE FIRST: this path does post on LIVE, so the silence below is the gate, not a dead pipe.
  check("LIVE: the sync POSTs", syncPosts().length >= 1, String(syncPosts().length));
  const liveBody = syncPosts().at(-1)?.body ?? "";
  check("LIVE: ...with env PUB", liveBody.includes('"env":"PUB"'), liveBody.slice(0, 200));

  reqs.length = 0;
  t.detectPatch(ENV("PTU"));
  receive(t, PTU_BP);
  sync.markDirty();
  await sleep(2200);
  check("PTU: NOTHING is posted to the sync endpoint", syncPosts().length === 0, String(syncPosts().length));
  check("PTU: the PTU blueprint's UUID appears in no request at all", !reqs.some((r) => r.body.includes(ptuUuid)));

  // Back to LIVE: the held sync resumes by itself (the env flip emits change) and carries LIVE only.
  reqs.length = 0;
  t.detectPatch(ENV("PUB"));
  await sleep(2200);
  check("LIVE again: the sync resumes on its own", syncPosts().length >= 1, String(syncPosts().length));
  const back = syncPosts().at(-1)?.body ?? "";
  check("LIVE again: ...and the PTU unlock is NOT in it", !!back && !back.includes(ptuUuid));
  // `got` also carries starter-gear defaults, so count the receipts only.
  const backGame = ((JSON.parse(back || "{}").got ?? []) as { source: string }[]).filter((g) => g.source === "in-game");
  check("LIVE again: ...while the LIVE one is", backGame.length === 1, String(backGame.length));
  rmSync(stateDir, { recursive: true, force: true });
}

// =============================================================================================
// 3. THE DATASET COMES FROM THE PTU SLOT
// =============================================================================================
async function fetchedFor(lines: string[]): Promise<string[]> {
  reqs.length = 0;
  const t = new MissionTracker({ dataDir: tmp("ptumode-3d-"), stateDir: tmp("ptumode-3s-"), remoteBaseUrl: "https://site.invalid/sc" });
  for (const l of lines) t.detectPatch(l);
  await sleep(300);
  return reqs.map((r) => r.url);
}
{
  const live = await fetchedFor([`${ver("4.10", "777")} --envtag='PUB'`]);
  check("LIVE: fetches from the LIVE location", live.includes("https://site.invalid/sc/blueprints.777.json"), live.join(" "));
  check("LIVE: never touches the PTU slot", !live.some((u) => u.includes("/ptu/")), live.join(" "));

  const ptu = await fetchedFor([`${ver("5.0", "888")} --envtag='PTU'`]);
  check("PTU: fetches blueprints from the PTU slot", ptu.includes("https://site.invalid/sc/ptu/blueprints.888.json"), ptu.join(" "));
  check("PTU: ...and detail, lang and mission facts", ["blueprint-detail", "lang", "mission-facts"]
    .every((f) => ptu.includes(`https://site.invalid/sc/ptu/${f}.888.json`)), ptu.join(" "));
  check("PTU: never the LIVE location", !ptu.some((u) => /\/sc\/[a-z-]+\.888\.json$/.test(u)), ptu.join(" "));

  // The changelist line can arrive BEFORE the env line: the PTU slot must still be tried once known.
  const late = await fetchedFor([ver("5.0", "999"), ENV("PTU")]);
  check("env after changelist: the PTU slot is still fetched", late.includes("https://site.invalid/sc/ptu/blueprints.999.json"), late.join(" "));
}

// =============================================================================================
// 4. SHARED LOGS: no test-server session is shared, and nothing at all while on one
// =============================================================================================
{
  const root = tmp("ptumode-4-");
  const backups = join(root, "logbackups");
  mkdirSync(backups);
  const logPath = join(root, "Game.log");
  const iso = new Date(Date.now() - 2 * 86_400_000).toISOString();
  const SIGNAL = 'Added notification "Contract Accepted:  Ship In Distress: " [4] MissionId: [11111111-2222-3333-4444-555555555555]\n';
  const session = (env: string, marker: string) =>
    `<${iso}> ProductVersion: 4.10.190.27847\n<${iso}>    [Cmdline* ] --envtag='${env}'\n<${iso}> ${marker}\n` + `<${iso}> ` + SIGNAL;
  writeFileSync(join(backups, "live.log"), session("PUB", "LIVE-MARKER"));
  writeFileSync(join(backups, "ptu.log"), session("PTU", "PTU-MARKER"));
  const cfg = { shareLogs: true, syncToken: "tok", logPath };
  const uploads = () => reqs.filter((r) => r.url.includes("/api/bp-tracker/logs"));

  // While the live log is a PTU session: nothing is uploaded at all.
  writeFileSync(logPath, session("PTU", "CURRENT"));
  reqs.length = 0;
  await maybeShareLog(cfg, "0.0.0-test", join(root, "state-a.json"));
  check("on PTU: no shared-log upload at all", uploads().length === 0, String(uploads().length));

  // Back on LIVE: the LIVE backup goes (positive control), the PTU one never does.
  writeFileSync(logPath, session("PUB", "CURRENT"));
  reqs.length = 0;
  await maybeShareLog(cfg, "0.0.0-test", join(root, "state-b.json"));
  check("on LIVE: the LIVE backup IS shared", uploads().some((r) => r.body.includes("LIVE-MARKER")), String(uploads().length));
  check("on LIVE: the PTU backup is NOT shared", !uploads().some((r) => r.body.includes("PTU-MARKER")), String(uploads().length));
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "ALL PASS" : failed + " FAILED"}`);
process.exit(failed === 0 ? 0 : 1);
