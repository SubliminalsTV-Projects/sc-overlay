/**
 * The one-time 5.0 reputation reset (Sub, 2026-12-20). 5.0 rescaled every rep ladder, so rep this
 * app stored before it reads as a much higher rank than the player holds. resetRepForEra clears it
 * once on upgrade, rebuilds this era's rep from the 5.0 logs on disk, and raises a notice.
 *
 * What this pins, each with the failure it guards against:
 *   · an old (pre-5.0) profile is reset and told so;
 *   · it can NEVER run twice — not in the same process, not after a restart;
 *   · it does not wipe 5.0-era rep: a 5.0 completion in the logs is credited back, a 4.10 one is not;
 *   · a fresh install, or an old profile that never had rep, gets no notice;
 *   · a "Verify from logs" already counts as the reset, so the reset cannot clear what it rebuilt;
 *   · a live completion on a session KNOWN to be pre-5.0 credits nothing.
 *
 * Run with:  npx tsx src/rep-era-reset.test.ts   (npm run test:repera)
 */
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MissionTracker, REP_ERA } from "./missions.js";

let failed = 0;
function check(name: string, got: unknown, want: unknown): void {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}  (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`);
}

const dataDir = join(import.meta.dirname, "..", "data");
// A real repeatable Battaglia contract (same fixture as test:repaccrual), so it resolves through the
// real rep-title index of the bundled dataset.
const TITLE = "Ship In Distress";
const GIVER = "Recco Battaglia";
const AWARD = 300; // what one Ship In Distress pays on the bundled 5.0 dataset (pinned in test:repaccrual)

const sum = (t: MissionTracker, giver = GIVER): number =>
  t.repDiagnostics().givers.find((g) => g.giver === giver)?.sum ?? 0;

const complete = (iso: string, id: string) =>
  `<${iso}> [Notice] <SHUDEvent_OnNotification> Added notification "Contract Complete: ${TITLE}: " [7] to queue. ` +
  `New queue size: 1, MissionId: [${id}], ObjectiveId: [] [Team_CoreGameplayFeatures][Missions][Comms]`;

/** A Game.log as the game writes it: version + environment in the header, then the body. */
function writeLog(dir: string, name: string, version: string, env: string, body: string[]): string {
  const p = join(dir, name);
  writeFileSync(p, [
    `<2026-12-01T00:00:00.000Z> Log started on Mon Dec  1 00:00:00 2026`,
    `<2026-12-01T00:00:00.000Z> ProductVersion: ${version}`,
    `<2026-12-01T00:00:00.000Z>    [Cmdline* ] --envtag='${env}'`,
    ...body,
  ].join("\r\n"));
  return p;
}

const OLD_ID = "aaaaaaaa-0000-0000-0000-000000000410";
const NEW_ID = "bbbbbbbb-0000-0000-0000-000000000500";
const PTU_ID = "cccccccc-0000-0000-0000-000000000501";

/** A state file exactly as a 0.1.51 install leaves it: 4.10 rep on the old scale, a scan, no repEra. */
function writeOldState(stateDir: string, withRep = true): void {
  writeFileSync(join(stateDir, "collected.json"), JSON.stringify({
    observed: ["Some Blueprint"],
    overrides: {},
    inferredRank: { [GIVER]: 3 },
    repWitnessed: withRep ? {
      "Bounty Hunters Guild": { scope: "BountyHuntersGuild", sum: 25000 },
      [GIVER]: { scope: "MissionProviderReputation_Battaglia", sum: 9000 },
    } : {},
    repAccruedMissionIds: withRep ? [OLD_ID, "dddddddd-0000-0000-0000-000000000409"] : [],
    repScanned: withRep ? { "Bounty Hunters Guild": { scope: "BountyHuntersGuild", rank: 6, at: 1 } } : {},
  }));
}

function logsDir(root: string): string[] {
  const d = join(root, "logs");
  mkdirSync(d);
  return [
    writeLog(d, "old-4.10.log", "4.10.3.13000000", "PUB", [complete("2026-11-01T00:00:00.000Z", OLD_ID)]),
    writeLog(d, "new-5.0.log", "5.0.0.13468618", "PUB", [complete("2026-12-15T00:00:00.000Z", NEW_ID)]),
    writeLog(d, "ptu-5.0.log", "5.0.1.13500000", "PTU", [complete("2026-12-16T00:00:00.000Z", PTU_ID)]),
  ];
}

function tracker(stateDir: string, dataset = true): MissionTracker {
  const t = new MissionTracker({ dataDir, stateDir });
  if (dataset) t.loadDataset();
  return t;
}

const saved = (stateDir: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(stateDir, "collected.json"), "utf8"));

// ── an old profile is reset once, keeps its 5.0 rep, and is told ──────────────────────────────
{
  const root = mkdtempSync(join(tmpdir(), "repera-"));
  try {
    writeOldState(root);
    const paths = logsDir(root);
    const t = tracker(root);
    check("before: the 4.10 total is loaded", sum(t, "Bounty Hunters Guild"), 25000);
    check("before: no notice yet", t.view().repResetNotice, false);
    check("before: the server's gate says a reset is due", t.repEraResetDue(), true);

    const r = t.resetRepForEra(paths);
    check("an old profile IS reset", r.reset, true);
    check("...and reports what it cleared (two totals + one scan)", r.cleared, 3);
    check("the 4.10 Bounty Hunters total is gone", sum(t, "Bounty Hunters Guild"), 0);
    check("the 4.10 scan is gone", saved(root).repScanned, {});
    check("Battaglia is rebuilt from the 5.0 log ONLY (not 9,000, not 2 or 3 completions)", sum(t), AWARD);
    check("exactly one completion credited (the 4.10 and PTU ones are not)", t.repDiagnostics().creditedCompletions, 1);
    check("the notice is up", t.view().repResetNotice, true);
    check("repEra is written to disk", saved(root).repEra, REP_ERA);
    check("the notice is written to disk", saved(root).repResetNotice, true);
    check("inferredRank is untouched (a rank index, not an amount)", (saved(root).inferredRank as Record<string, number>)[GIVER], 3);
    check("the collection is untouched", saved(root).observed, ["Some Blueprint"]);

    // ── never twice ──
    const again = t.resetRepForEra(paths);
    check("a second call in the same process does nothing", again.reset, false);
    check("...and leaves the 5.0 rep alone", sum(t), AWARD);
    // The server checks this before scanning log folders; a true here means every start scans.
    check("after the reset the gate says nothing is due (no folder scan on later starts)", t.repEraResetDue(), false);

    const t2 = tracker(root);
    check("after a restart: still the 5.0 rep", sum(t2), AWARD);
    check("after a restart: the reset does NOT run again", t2.resetRepForEra(paths).reset, false);
    check("after a restart: the notice is still up until dismissed", t2.view().repResetNotice, true);

    t2.dismissRepResetNotice();
    check("dismissed: the notice is down", t2.view().repResetNotice, false);
    check("dismissed: and stays down across a restart", tracker(root).view().repResetNotice, false);
    check("dismissed: the flag is gone from disk, not written false", "repResetNotice" in saved(root), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── a fresh install is never "reset" and never told ──────────────────────────────────────────
{
  const root = mkdtempSync(join(tmpdir(), "repera-"));
  try {
    const paths = logsDir(root);
    const t = tracker(root);
    check("a fresh install: the gate says nothing is due, so startup never scans log folders", t.repEraResetDue(), false);
    const r = t.resetRepForEra(paths);
    check("a fresh install is NOT reset", r.reset, false);
    check("...and shows no notice", t.view().repResetNotice, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── an old profile that never had rep: reset (so it can't happen later) but not told ─────────
{
  const root = mkdtempSync(join(tmpdir(), "repera-"));
  try {
    writeOldState(root, false);
    const t = tracker(root);
    const r = t.resetRepForEra(logsDir(root));
    check("an old profile with no rep is still marked as done", r.reset, true);
    check("...but gets no notice about nothing", t.view().repResetNotice, false);
    check("...and keeps the 5.0 rep the logs show", sum(t), AWARD);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── no dataset: the reset waits rather than spending itself on a rebuild that credits nothing ─
{
  const root = mkdtempSync(join(tmpdir(), "repera-"));
  try {
    writeOldState(root);
    const paths = logsDir(root);
    const t = tracker(root, false);
    check("without a dataset the reset does not run", t.resetRepForEra(paths).reset, false);
    check("...so the old data is still there to reset properly", sum(t, "Bounty Hunters Guild"), 25000);
    t.loadDataset();
    check("once the dataset is in, it runs", t.resetRepForEra(paths).reset, true);
    check("...and credits the 5.0 completion", sum(t), AWARD);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── a Verify from logs IS the reset: running it first must not leave the reset to wipe it ──────
{
  const root = mkdtempSync(join(tmpdir(), "repera-"));
  try {
    writeOldState(root);
    const paths = logsDir(root);
    const t = tracker(root);
    t.verifyFromLogs(paths);
    check("verify counts only the 5.0 completion", sum(t), AWARD);
    check("verify drops the 4.10 Bounty Hunters total", sum(t, "Bounty Hunters Guild"), 0);
    check("verify writes repEra", saved(root).repEra, REP_ERA);
    check("so the startup reset afterwards does nothing", tracker(root).resetRepForEra(paths).reset, false);
    check("...and the verified 5.0 rep survives", sum(tracker(root)), AWARD);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── a live completion on a session KNOWN to be pre-5.0 credits nothing; 5.0 and unknown do ─────
{
  const live = (version: string | null): number => {
    const root = mkdtempSync(join(tmpdir(), "repera-"));
    try {
      const t = new MissionTracker({ dataDir, stateDir: root });
      if (version) t.detectPatch(`<2026-12-01T00:00:00.000Z> ProductVersion: ${version}`);
      else t.loadDataset(); // attached mid-session: no header seen
      t.detectPatch(`<2026-12-01T00:00:00.000Z>    [Cmdline* ] --envtag='PUB'`);
      const ts = new Date().toISOString();
      t.apply({ kind: "accept", ts, missionId: NEW_ID, title: TITLE } as never);
      t.apply({ kind: "contractComplete", ts, missionId: NEW_ID, title: TITLE } as never);
      return sum(t);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  check("live on 4.10: no rep credited", live("4.10.3.13000000"), 0);
  check("live on 5.0: rep credited", live("5.0.0.13468618"), AWARD);
  check("live with no header seen: rep credited (null reads as current)", live(null), AWARD);
}

console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
