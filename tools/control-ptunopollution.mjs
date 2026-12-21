/**
 * ptunopollution — THE NEGATIVE CONTROLS for src/ptu-nopollution.test.ts.
 *
 * 🔴 AN ASSERTION YOU HAVE NEVER SEEN FAIL IS NOT EVIDENCE. "Nothing reached the site" is exactly
 * the kind of claim that passes for the wrong reason (a fake site nobody talks to, a sidecar that
 * never read the log). So each PTU guard is removed in turn, and the end-to-end test must go RED
 * on the sentence that guard exists to keep true. Each control names that sentence rather than
 * counting failures.
 *
 * ⚠️ IT PATCHES THE REAL FILE, IN PLACE. Unlike the other control runners, this one cannot
 * mutate a copy: the test spawns the whole sidecar (overlay-server.ts and everything it imports),
 * so a copy of one module would never be loaded. The original text is held in memory and written
 * back in a `finally`, on SIGINT/SIGTERM, and on process exit, then compared byte for byte. Run it
 * only in a worktree nobody else is editing.
 *
 * Graded on the TEXT plus the summary terminator, never the exit code.
 *
 *   node tools/control-ptunopollution.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const runSuite = () =>
  spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "src/ptu-nopollution.test.ts", "--ptu-only"],
    { encoding: "utf8", timeout: 300_000, killSignal: "SIGKILL" });

const CONTROLS = [
  {
    id: "C1",
    what: "uploadsAllowed() always says yes: the completion, report, reward and fab-tick gates all open",
    file: "src/overlay-server.ts",
    anchor: "  return tracker.envIsLiveForScan;",
    mutant: "  return true;",
    expect: ["PTU: NOT ONE write request reached the site", "PTU: the completion was neither queued nor sent"],
  },
  {
    id: "C2",
    what: "SiteSync forgets the test server: the replace:true push goes out from a PTU session",
    file: "src/sync.ts",
    anchor: "    if (!isLiveEnvTag(snap.env)) {",
    mutant: "    if (false) {",
    expect: ["PTU: no collection sync was sent", "PTU: NOT ONE write request reached the site"],
  },
  {
    id: "C3",
    what: "a PTU receipt is recorded as a LIVE unlock instead of going to the PTU list",
    file: "src/missions.ts",
    anchor: "        if (!this.isLiveEnv) { this.notePtuReceipt(ev.name, ev.ts); break; }",
    mutant: "        // (control C3: PTU routing removed)",
    expect: ["PTU: the blueprint is NOT in the LIVE collection file"],
  },
  {
    id: "C4",
    what: "a PTU completion credits the LIVE reputation estimate again",
    file: "src/missions.ts",
    anchor: "    if (this.isLiveEnv) {",
    mutant: "    if (true) {",
    expect: ["PTU: the mission did not raise the LIVE reputation estimate"],
  },
];

const originals = new Map();
function restoreAll() {
  for (const [file, text] of originals) writeFileSync(file, text);
}
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { restoreAll(); process.exit(130); });
process.on("exit", restoreAll);

const terminated = (out) => /all \d+ tests passed/.test(out) || /FAILED \(\d+\) of \d+/.test(out);
let bad = 0;

console.log("baseline: the unmutated tree must be green");
const base = runSuite();
const baseOut = (base.stdout ?? "") + (base.stderr ?? "");
if (!/all \d+ tests passed/.test(baseOut) || baseOut.includes("FAIL ")) {
  console.log(baseOut.slice(-3000));
  console.log("ABORT: the baseline is not green, so no control can mean anything");
  process.exit(1);
}
console.log("  ok baseline green\n");

for (const c of CONTROLS) {
  const real = readFileSync(c.file, "utf8");
  originals.set(c.file, real);
  const hits = real.split(c.anchor).length - 1;
  if (hits !== 1) {
    console.log(`  FAIL ${c.id}: anchor found ${hits} times in ${c.file} — the patch would be a no-op or ambiguous`);
    bad++;
    originals.delete(c.file);
    continue;
  }
  let out = "";
  try {
    writeFileSync(c.file, real.replace(c.anchor, c.mutant));
    const r = runSuite();
    out = (r.stdout ?? "") + (r.stderr ?? "");
  } finally {
    writeFileSync(c.file, real);
    originals.delete(c.file);
  }
  if (readFileSync(c.file, "utf8") !== real) {
    console.log(`  FAIL ${c.id}: ${c.file} was NOT restored byte for byte — stop and check git diff`);
    process.exit(2);
  }
  const missing = c.expect.filter((s) => !out.includes(`FAIL ${s}`));
  const ok = terminated(out) && missing.length === 0;
  console.log(`  ${ok ? "ok" : "FAIL"} ${c.id} ${c.what}`);
  if (!ok) {
    bad++;
    if (!terminated(out)) console.log("       the suite never printed its summary line");
    for (const s of missing) console.log(`       expected red, stayed green: ${s}`);
    console.log(out.split("\n").filter((l) => l.startsWith("  FAIL") || l.startsWith("FAILED") || l.startsWith("all ")).join("\n"));
  }
}

console.log(bad ? `\nCONTROLS FAILED (${bad}) of ${CONTROLS.length}` : `\nall ${CONTROLS.length} controls went red where they should`);
process.exitCode = bad ? 1 : 0;
