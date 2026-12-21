/**
 * The game-data client (game-data.ts) against a LOCAL fixture of subliminal.gg's `/sc/` store.
 *
 * 🔑 Nothing here touches the live site. A real HTTP server on 127.0.0.1 plays the store, so the
 * client's real `fetch` path runs, and every request it makes is recorded: that record is how the
 * opt-out is proven ("no request at all"), and it is proven to RECORD before it is trusted to read
 * zero.
 *
 * Covers: sha mismatch -> download + verify · a file that fails its sha256 · a missing file (404)
 * · offline · the opt-out · carriedFrom (reused, never downloaded) · rollback (withdrawn build names
 * removed, latest reverts) · restore after the app re-seeds · a newer app bundle · the PTU lane
 * writing build names only · hostile file names.
 *
 * Run with:  npx tsx src/game-data.test.ts
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GameDataClient, parseCurrent, validFileName, seedLikeTheApp, type CurrentJson, type Lane } from "./game-data.js";

let failed = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"}  ${name}${detail && !cond ? "  [" + detail + "]" : ""}`);
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const read = (p: string) => { try { return readFileSync(p, "utf8"); } catch { return null; } };
const marker = (p: string) => { try { return JSON.parse(readFileSync(p, "utf8")).marker ?? null; } catch { return null; } };

/** One dataset file's body. `marker` is what an assertion reads to say WHICH copy is in place. */
const body = (key: string, cl: string, marker: string) =>
  JSON.stringify(key === "blueprints"
    ? { schema: "sc-blueprint-pools/2", version: `4.10.${cl}-LIVE.${cl}`, changelist: cl, marker, missions: [] }
    : { marker, cl });

// ── the fixture store ─────────────────────────────────────────────────────────────────────────
// files["live/blueprints.200.json"] = text. current["live"] = the lane's current.json.
const files = new Map<string, string>();
const current = new Map<Lane, CurrentJson | string>();
const requests: string[] = [];
let server: Server | null = null;
let base = "";

async function startServer(): Promise<void> {
  server = createServer((req, res) => {
    const path = (req.url ?? "").replace(/^\/sc\/?/, "");
    requests.push(path);
    const lane: Lane = path.startsWith("ptu/") ? "ptu" : "live";
    const name = lane === "ptu" ? path.slice(4) : path;
    if (name === "current.json") {
      const c = current.get(lane);
      if (!c) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(typeof c === "string" ? c : JSON.stringify(c));
      return;
    }
    const f = files.get(`${lane}/${name}`);
    if (f == null) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(f);
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/sc`;
}

/** Publish a lane: every dataset text goes on the store and into a current.json naming it. */
function publish(lane: Lane, cl: string, publishId: string, revision: number,
  sets: Record<string, { cl?: string; text: string; badSha?: boolean; carried?: string }>,
  rolledBack: CurrentJson["rolledBack"] = null): CurrentJson {
  const cur: CurrentJson = {
    schema: "sc-data-current/1", lane, version: `4.10.${cl}-${lane.toUpperCase()}.${cl}`, changelist: cl,
    publishId, revision, publishedAt: "2026-12-18T20:00:00Z", rolledBack, files: {},
  };
  for (const [key, s] of Object.entries(sets)) {
    const file = `${key}.${s.cl ?? cl}.json`;
    files.set(`${lane}/${file}`, s.text);
    cur.files[key] = { file, sha256: s.badSha ? sha("something else") : sha(s.text), bytes: s.text.length,
      ...(s.carried ? { carriedFrom: s.carried } : {}) };
  }
  current.set(lane, cur);
  return cur;
}

// ── an install ────────────────────────────────────────────────────────────────────────────────
const root = mkdtempSync(join(tmpdir(), "game-data-test-"));
const bundled = join(root, "bundled");
const dataDir = join(root, "user", "data");
const storeDir = join(root, "user", "game-data");
mkdirSync(bundled, { recursive: true });

/** The app bundle: LIVE build `cl`, with the fixed names the readers use. */
function writeBundle(cl: string, tag: string): void {
  writeFileSync(join(bundled, "blueprints.latest.json"), body("blueprints", cl, `${tag}-bp`));
  writeFileSync(join(bundled, `blueprints.${cl}.json`), body("blueprints", cl, `${tag}-bp`));
  writeFileSync(join(bundled, "rep-scopes.json"), body("rep-scopes", cl, `${tag}-rep`));
  writeFileSync(join(bundled, "mineables.json"), body("mineables", cl, `${tag}-rocks`));
}
writeBundle("100", "bundle100");
seedLikeTheApp(bundled, dataDir);

let enabled = true;
let lane: Lane = "live";
const updates: string[][] = [];
const logs: string[] = [];
const client = () => new GameDataClient({
  dataDir, bundledDataDir: bundled, storeDir, baseUrl: base,
  enabled: () => enabled, lane: () => lane,
  onUpdated: (keys) => updates.push(keys),
  log: (m) => logs.push(m),
});

try {
  await startServer();

  // ── 1. a new publish: sha mismatch -> download, verify, swap in ─────────────────────────────
  const bp200 = body("blueprints", "200", "pub200-bp");
  const rep200 = body("rep-scopes", "200", "pub200-rep");
  // mineables carried, byte-identical, from the build the app bundles: never downloaded again.
  const rocks100 = read(join(bundled, "mineables.json"))!;
  const pub200 = publish("live", "200", "P200", 4, {
    blueprints: { text: bp200 },
    "rep-scopes": { text: rep200 },
    mineables: { cl: "100", text: rocks100, carried: "4.10.100-LIVE.100" },
    "crafting-quality": { text: "{}" }, // the site's own dataset: never ours to download
  });
  requests.length = 0;
  const r1 = await client().check();
  check("a new publish is adopted", r1 === "updated", r1 + " " + logs.join(" | "));
  check("the build's own name is written", marker(join(dataDir, "blueprints.200.json")) === "pub200-bp");
  check("the lane's latest follows the publish", marker(join(dataDir, "blueprints.latest.json")) === "pub200-bp");
  check("an unversioned dataset is written under its fixed name", marker(join(dataDir, "rep-scopes.json")) === "pub200-rep");
  check("the durable copy is in the store, outside the seeded folder",
    marker(join(storeDir, "live", "blueprints.200.json")) === "pub200-bp");
  check("the downloads were requested from the store", requests.includes("blueprints.200.json") && requests.includes("rep-scopes.200.json"),
    requests.join(","));
  check("carriedFrom: a file we already hold is NOT downloaded", !requests.includes("mineables.100.json"), requests.join(","));
  check("carriedFrom: it keeps its own build name in the store", existsSync(join(storeDir, "live", "mineables.100.json")));
  check("a dataset the app does not read is never fetched", !requests.some((r) => r.startsWith("crafting-quality")), requests.join(","));
  check("readers are told which datasets changed",
    updates.length === 1 && updates[0].includes("blueprints") && updates[0].includes("rep-scopes") && !updates[0].includes("mineables"),
    JSON.stringify(updates));
  const st1 = client().status();
  check("status reports the adopted publish", st1.live.adopted?.publishId === "P200" && st1.live.adopted?.revision === 4 && st1.live.lastResult === "updated");

  // ── 2. nothing changed: one request, nothing downloaded, nobody told ────────────────────────
  requests.length = 0; updates.length = 0;
  const r2 = await client().check();
  check("an unchanged publish downloads nothing", r2 === "current" && requests.length === 1 && requests[0] === "current.json", `${r2} ${requests.join(",")}`);
  check("...and tells no reader", updates.length === 0);

  // ── 3. a file that does not match its sha256: nothing adopted, the data in hand stays ───────
  publish("live", "300", "P300", 5, { blueprints: { text: body("blueprints", "300", "pub300-bp"), badSha: true }, "rep-scopes": { text: body("rep-scopes", "300", "pub300-rep") } });
  const r3 = await client().check();
  check("a sha256 mismatch fails the check", r3 === "failed", r3);
  check("...and adopts NOTHING (not even the file that verified)", marker(join(dataDir, "rep-scopes.json")) === "pub200-rep");
  check("...and the data in hand stays", marker(join(dataDir, "blueprints.latest.json")) === "pub200-bp");
  check("...and the unverified file is never written", !existsSync(join(dataDir, "blueprints.300.json")) && !existsSync(join(storeDir, "live", "blueprints.300.json")));
  check("...and the adopted publish is unchanged", client().status().live.adopted?.publishId === "P200");
  check("...and the reason is recorded", /sha256/.test(client().status().live.lastError ?? ""), client().status().live.lastError ?? "");

  // ── 4. a file the store does not have (404) ─────────────────────────────────────────────────
  const cur4 = publish("live", "300", "P300", 6, { blueprints: { text: body("blueprints", "300", "pub300-bp") } });
  files.delete("live/blueprints.300.json");
  const r4 = await client().check();
  check("a missing file fails the check", r4 === "failed", r4);
  check("...and the data in hand stays", marker(join(dataDir, "blueprints.latest.json")) === "pub200-bp");
  void cur4;

  // ── 5. offline ──────────────────────────────────────────────────────────────────────────────
  const offline = new GameDataClient({ dataDir, bundledDataDir: bundled, storeDir, baseUrl: "http://127.0.0.1:1/sc",
    enabled: () => true, lane: () => "live", log: () => {} });
  const r5 = await offline.check();
  check("offline is reported as offline, never thrown", r5 === "offline", r5);
  check("...and changes nothing", marker(join(dataDir, "blueprints.latest.json")) === "pub200-bp" && offline.status().live.adopted?.publishId === "P200");

  // ── 6. the opt-out: no request at all ───────────────────────────────────────────────────────
  // Positive first: the request log records a check when the switch is on...
  requests.length = 0;
  await client().check();
  check("(control) the fixture records a request when updates are on", requests.length > 0);
  // ...so a zero below means the client asked nothing, not that the log is deaf.
  enabled = false;
  requests.length = 0;
  const c6 = client();
  const r6 = await c6.check();
  await c6.check("ptu");
  check("local only: the check refuses", r6 === "disabled", r6);
  check("local only: NO request is made, on either lane", requests.length === 0, requests.join(","));
  check("local only: the data in hand stays in use", marker(join(dataDir, "blueprints.latest.json")) === "pub200-bp");
  check("local only: status says so", c6.status().enabled === false);
  enabled = true;

  // ── 7. restore after the app re-seeds the data dir on its next start ────────────────────────
  seedLikeTheApp(bundled, dataDir);
  check("(control) seeding really clobbers the downloaded latest", marker(join(dataDir, "blueprints.latest.json")) === "bundle100-bp");
  const placed = client().restore();
  check("restore puts the last download back", marker(join(dataDir, "blueprints.latest.json")) === "pub200-bp" && placed > 0);
  check("restore puts unversioned files back too", marker(join(dataDir, "rep-scopes.json")) === "pub200-rep");

  // ── 8. rollback: the withdrawn build's own names go, latest follows the lane back ───────────
  const bp150 = body("blueprints", "150", "pub150-bp");
  files.set("live/blueprints.150.json", bp150);
  publish("live", "150", "P150", 7, { blueprints: { text: bp150 }, "rep-scopes": { cl: "150", text: body("rep-scopes", "150", "pub150-rep") } },
    { from: "P200", fromVersion: "4.10.200-LIVE.200", at: "2026-12-18T21:00:00Z", reason: "bad pools" });
  updates.length = 0;
  const r8 = await client().check();
  check("a rollback is adopted", r8 === "updated", r8 + " " + (client().status().live.lastError ?? ""));
  check("rollback: latest reverts to the restored publish", marker(join(dataDir, "blueprints.latest.json")) === "pub150-bp");
  check("rollback: the withdrawn build's file is removed from the data dir", !existsSync(join(dataDir, "blueprints.200.json")));
  check("rollback: ...and from the store", !existsSync(join(storeDir, "live", "blueprints.200.json")));
  check("rollback: revision and rolledBack are reported",
    client().status().live.adopted?.revision === 7 && client().status().live.adopted?.rolledBack?.from === "P200");
  check("rollback: the bundle's own build file is untouched", marker(join(dataDir, "blueprints.100.json")) === "bundle100-bp");

  // ── 9. a newer app bundle wins over an older stored download when offline ───────────────────
  // The store holds 150, adopted against bundle 100. The user installs an app that bundles 400.
  writeBundle("400", "bundle400");
  seedLikeTheApp(bundled, dataDir);
  client().restore();
  check("newer bundle: its latest is NOT overwritten by an older download", marker(join(dataDir, "blueprints.latest.json")) === "bundle400-bp");
  check("newer bundle: its rep-scopes are NOT overwritten either", marker(join(dataDir, "rep-scopes.json")) === "bundle400-rep");
  check("newer bundle: a build file it does not carry is still restored", marker(join(dataDir, "blueprints.150.json")) === "pub150-bp");
  // ...and once online, current.json decides again (here it is still 150: the server rolled back).
  await client().check();
  check("newer bundle: online, the lane's current publish is authoritative", marker(join(dataDir, "blueprints.latest.json")) === "pub150-bp");
  seedLikeTheApp(bundled, dataDir);
  client().restore();
  check("newer bundle: once adopted against THIS bundle, the store wins again", marker(join(dataDir, "blueprints.latest.json")) === "pub150-bp");

  // ── 10. the PTU lane writes build names only ────────────────────────────────────────────────
  lane = "ptu";
  const latestBefore = read(join(dataDir, "blueprints.latest.json"));
  const repBefore = read(join(dataDir, "rep-scopes.json"));
  publish("ptu", "900", "PTU900", 3, {
    blueprints: { text: body("blueprints", "900", "ptu900-bp") },
    "mission-facts": { text: body("mission-facts", "900", "ptu900-facts") },
    "rep-scopes": { text: body("rep-scopes", "900", "ptu900-rep") },
  });
  requests.length = 0;
  const r10 = await client().check();
  check("PTU: the PTU lane's current.json is read from /ptu/", requests[0] === "ptu/current.json", requests.join(","));
  check("PTU: its build files are written", r10 === "updated" && marker(join(dataDir, "blueprints.900.json")) === "ptu900-bp"
    && marker(join(dataDir, "mission-facts.900.json")) === "ptu900-facts");
  check("PTU: LIVE's latest is NEVER written", read(join(dataDir, "blueprints.latest.json")) === latestBefore);
  check("PTU: LIVE's unversioned files are NEVER written", read(join(dataDir, "rep-scopes.json")) === repBefore);
  check("PTU: the LIVE lane's adoption is untouched", client().status().live.adopted?.publishId === "P150");
  lane = "live";

  // ── 11. hostile or broken current.json ──────────────────────────────────────────────────────
  check("a file name must be <dataset>.<digits>.json", validFileName("blueprints", "blueprints.123.json")
    && !validFileName("blueprints", "../blueprints.123.json") && !validFileName("blueprints", "blueprints.123.json/../../x")
    && !validFileName("blueprints", "rep-scopes.123.json") && !validFileName("blueprints", "blueprints.latest.json"));
  const evil = JSON.parse(JSON.stringify(current.get("live"))) as CurrentJson;
  evil.files.blueprints = { file: "../../evil.json", sha256: sha("x") };
  check("a path outside the data dir is refused before anything is written", typeof parseCurrent(JSON.stringify(evil), "live") === "string");
  current.set("live", JSON.stringify(evil));
  const r11 = await client().check();
  check("...and the check fails without writing it", r11 === "failed" && !existsSync(join(root, "user", "evil.json")) && !existsSync(join(root, "evil.json")));
  check("a current.json for the other lane is refused", typeof parseCurrent(JSON.stringify({ ...evil, lane: "ptu" }), "live") === "string");
  current.set("live", "<html>not json</html>");
  check("a page that is not JSON fails cleanly", (await client().check()) === "failed");
  check("...and the data in hand stays", marker(join(dataDir, "blueprints.latest.json")) === "pub150-bp");

  // ── 12. guild-contracts: the Guild Contracts widget's data follows the lane with no app release ─
  // Unversioned: one fixed name, the one the widget reads (guild-contracts.ts), LIVE lane only.
  // 🔑 Negative control: drop "guild-contracts" from DATASET_TARGETS and every check here fails,
  // because the client then treats it like crafting-quality above and never fetches it.
  writeFileSync(join(bundled, "guild-contracts.json"), body("guild-contracts", "400", "bundle400-guilds"));
  seedLikeTheApp(bundled, dataDir);
  client().restore();
  check("(control) the bundle's guild-contracts is in place first", marker(join(dataDir, "guild-contracts.json")) === "bundle400-guilds");
  publish("live", "160", "P160", 8, {
    blueprints: { cl: "150", text: bp150, carried: "4.10.150-LIVE.150" },
    "guild-contracts": { text: body("guild-contracts", "160", "pub160-guilds") },
  });
  requests.length = 0; updates.length = 0;
  const r12 = await client().check();
  check("guild-contracts: a published copy is adopted", r12 === "updated", r12 + " " + (client().status().live.lastError ?? ""));
  check("guild-contracts: it is downloaded from the store", requests.includes("guild-contracts.160.json"), requests.join(","));
  check("guild-contracts: it is swapped in under the name the widget reads",
    marker(join(dataDir, "guild-contracts.json")) === "pub160-guilds", String(marker(join(dataDir, "guild-contracts.json"))));
  check("guild-contracts: the durable copy is in the store", marker(join(storeDir, "live", "guild-contracts.160.json")) === "pub160-guilds");
  check("guild-contracts: the reader is told it changed", updates.length === 1 && updates[0].includes("guild-contracts"), JSON.stringify(updates));
  seedLikeTheApp(bundled, dataDir);
  check("(control) re-seeding puts the bundle's copy back", marker(join(dataDir, "guild-contracts.json")) === "bundle400-guilds");
  client().restore();
  check("guild-contracts: restore puts the download back after a re-seed", marker(join(dataDir, "guild-contracts.json")) === "pub160-guilds");
  void pub200;
} catch (e) {
  failed++;
  console.log("FAIL  the suite threw: " + String((e as Error)?.stack ?? e));
} finally {
  (server as Server | null)?.close();
  rmSync(root, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} FAILED` : "\nall game-data checks passed");
process.exit(failed ? 1 : 0);
