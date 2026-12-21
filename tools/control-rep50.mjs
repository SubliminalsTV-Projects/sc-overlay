// Negative controls for the 5.0 REP-page reader (feat/standingrep, 2026-12-20).
//
//   npm run control:rep50
//
// Sub's eleven 5.0 captures broke the 4.10 reader in six independent ways (see `src/rep-page.ts`
// and `electron/rep-bars.cjs`). Each control below re-injects ONE of those failures, names the
// `test:reppage` assertion it must REDDEN and one it must leave GREEN, aborts on a no-op patch,
// requires the suite to reach its own terminator, grades on the output TEXT (never the exit code),
// and restores the file from a copy held in memory.
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const CONTROLS = [
  { name: "C1 the heading need not line up with its section (so the tallest line wins again)",
    file: "src/rep-page.ts",
    from: "        && Math.abs(s.x - cand.x) <= s.h * 1.5\r\n",
    to: "\r\n",
    reddens: ["5.0 BHG: the heading is the faction name, not the crest OCR'd as text"],
    stays: ["5.0 InterSec: the player holds Head Contractor (rank 5)"] },
  { name: "C2 the heading need not be set larger than its section",
    file: "src/rep-page.ts",
    from: "        && cand.h > s.h),",
    to: "),",
    // With the heading gone, NEUTRAL sits on the heading's left edge right above STANDING.
    reddens: ["a page whose heading OCR missed is refused, not attributed to a left-list faction"],
    stays: ["5.0 BHG: the heading is the faction name, not the crest OCR'd as text"] },
  { name: "C3 two anchored headings of a size are picked between",
    file: "src/rep-page.ts",
    from: "decisive: !rival || a.line.h >= rival.line.h * HEADING_MARGIN };",
    to: "decisive: true };   // CONTROL",
    reddens: ["two same-size headings are refused rather than picked between"],
    stays: ["a same-size line with no section under it does not displace the heading"] },
  { name: "C4 the section icon glyph is no longer stripped",
    file: "src/rep-page.ts",
    from: "  if (toks.length > 1 && toks[0].length === 1) {",
    to: "  if (false) {   // CONTROL",
    reddens: ["5.0 Headhunters scrolled: the icon-glued section header still names Standing",
              "5.0 Headhunters: the ship-combat section is its loc key, read through the icon glyph"],
    // The backslash form of the same icon is removed by the punctuation strip, not by this.
    stays: ["5.0 Covalex: the player holds Senior (rank 6)"] },
  { name: "C5 a digit one is no longer read as an I",
    file: "src/rep-page.ts",
    from: "  if (tok.length < 2 || !/^[ilvx|1]+$/i.test(tok)) return tok.toUpperCase();",
    to: "  if (tok.length < 2 || !/^[ilvx|]+$/i.test(tok)) return tok.toUpperCase();   // CONTROL",
    reddens: ["a digit one for an I is repaired too", "5.0 Headhunters: RANK 11 is read as Rank II"],
    stays: ["OCR's l-for-I in a roman numeral is repaired"] },
  { name: "C6 a card whose numeral OCR dropped is no longer placed by elimination",
    file: "src/rep-page.ts",
    from: "  recoverDroppedNumeral(ranks, cardLines, used, hits);\r\n",
    to: "\r\n",
    reddens: ["5.0 Battaglia: the player holds Prestige 1 (rank 3)"],
    // Headhunters loses Rank IV too, but its held rank is inside the longest run, so it still reads.
    stays: ["5.0 Headhunters ship combat: the player holds Rank I (rank 2)"] },
  { name: "C7 elimination ignores reading order",
    file: "src/rep-page.ts",
    from: "    if (next && !before(line, next.first)) continue;\r\n",
    to: "\r\n",
    reddens: ["a bare stem out of reading order is NOT placed by elimination"],
    stays: ["5.0 Battaglia: Prestige 1 is placed by elimination though OCR dropped its 1"] },
  { name: "C8 a missed label nudges no bar box (Wikelo's tilted capture)",
    file: "electron/rep-bars.cjs",
    from: "    if (!r.found) {",
    to: "    if (false) {   // CONTROL",
    reddens: ["5.0 Wikelo: the Very Best bar is found though OCR placed its label too high",
              "5.0 Wikelo: the player holds New Customer (rank 0)"],
    stays: ["5.0 CFP: the player holds Applicant (rank 0)"] },
];

let bad = 0;
for (const c of CONTROLS) {
  const original = readFileSync(c.file, "utf8");
  const patched = original.split(c.from).join(c.to);
  if (patched === original) {
    console.log(`\nNO-OP PATCH — ${c.name}\n  anchor: ${JSON.stringify(c.from)}`);
    bad++;
    continue;
  }
  let out = "";
  try {
    writeFileSync(c.file, patched);
    const r = spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "src/rep-page.test.ts"],
      { encoding: "utf8", timeout: 300_000, windowsHide: true });
    out = (r.stdout ?? "") + (r.stderr ?? "");
  } finally {
    writeFileSync(c.file, original);
  }
  const lines = out.split(/\r?\n/);
  const finished = /all rep-page checks passed|FAILED \(\d+\)/.test(out);
  const red = (n) => lines.some((l) => l.startsWith("FAIL") && l.includes(n));
  const green = (n) => lines.some((l) => l.startsWith("ok") && l.includes(n));
  const okR = c.reddens.every(red), okG = c.stays.every(green);
  const ok = finished && okR && okG;
  if (!ok) bad++;
  console.log(`\n${ok ? "PASS" : "BROKEN"}  ${c.name}  finished=${finished} reddened=${okR} staysGreen=${okG}`);
  for (const l of lines.filter((l) => l.startsWith("FAIL"))) console.log("    " + l);
}
console.log(bad ? `\nCONTROLS BROKEN (${bad})` : `\nall ${CONTROLS.length} controls behaved`);
process.exit(bad ? 1 : 0);
