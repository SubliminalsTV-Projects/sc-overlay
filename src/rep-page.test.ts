/**
 * Self-check for the REP page reader, on Star Citizen 5.0.
 * Run with:  npx tsx src/rep-page.test.ts     (or `npm run test:reppage`)
 * Exits non-zero on any failed case. Negative controls: `npm run control:rep50`.
 *
 * 🔑 THE FIXTURES ARE REAL. `tools/fixtures/rep-page-5.0/` holds eleven 3440x1440 stills Sub took
 * of the 5.0 LIVE REP page on 2026-12-20 (7:04-7:05 PM CT), one per faction he has standing with,
 * and `ocr.json` beside them is the app's own Windows OCR over each, verbatim
 * (`npx tsx tools/rep-fixtures-ocr.mts` regenerates it). Every line is kept, including the
 * left-hand faction list, the bottom nav and the icons OCR mistakes for words: a reader that only
 * works once the noise has been removed by hand has not been tested against anything the app will
 * ever be handed.
 *
 * Two layers:
 *   · TEXT — `readRepPage` over the verbatim OCR. Fast, no pixels.
 *   · PIXELS — the real bar reader (`electron/rep-bars.cjs`, under Electron, exactly as the probe
 *     and the app run it) over the stills themselves, then `repRankFromBars`. This is the layer
 *     that says which rank the player HOLDS, and it is graded against what Sub's screen shows.
 *
 * 🔑 WHAT THE PAGE MEANS, read off these stills: the tile with the green OUTLINE is the rank held.
 * Every rank below it has a full green bar; the held rank's own bar is green and PARTLY full
 * (progress through that rank); ranks above are grey. That is the 4.10 rule unchanged, and three
 * stills prove the bar is progress THROUGH the held rank rather than toward the next one: CFP,
 * UWC and Wikelo hold rank 0 (Applicant / New Customer, floor 0, and those ladders have no Not
 * Eligible) with a partial bar on that tile. The word under the heading is NOT the rank: it reads
 * NEUTRAL on all eleven, whatever the rank.
 */
import { readFileSync, writeFileSync, existsSync, mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  readRepPage, repReadPayload, repRankFromBars, repFloorForRank, barSearchBox, normRep,
  REP_HEADING_ALIASES,
  type RepScopes, type RepBarRead,
} from "./rep-page.js";
import type { OcrLine, OcrResult } from "./screen-read.js";

let failed = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"}  ${name}${detail ? "  " + detail : ""}`);
}

const SCOPES: RepScopes = JSON.parse(readFileSync("data/rep-scopes.json", "utf8")).scopes;

function L(x: number, y: number, w: number, h: number, text: string): OcrLine {
  return { x, y, w, h, text };
}
const frame = (lines: OcrLine[]): OcrResult => ({ w: 3440, h: 1440, lines });

// ── The fixtures ─────────────────────────────────────────────────────────────
const FIX = "tools/fixtures/rep-page-5.0";
const OCR = JSON.parse(readFileSync(join(FIX, "ocr.json"), "utf8")) as
  Record<string, { w: number; h: number; lines: [number, number, number, number, string][] }>;
const shot = (file: string): OcrResult => {
  const o = OCR[file];
  return { w: o.w, h: o.h, lines: o.lines.map(([x, y, w, h, text]) => ({ x, y, w, h, text })) };
};

/** giver -> scopes, built from the shipped dataset the way the app builds it
 *  (`MissionTracker.giverScopes`): grouped by `normRep`, first dataset spelling wins. Without the
 *  grouping Citizens For Prosperity, which the dataset spells two ways, resolves to no giver. */
const DATASET = JSON.parse(readFileSync("data/blueprints.latest.json", "utf8"))
  .missions as Record<string, { giver?: string; reputationGained?: { scope?: string }[] }>;
const GIVERS: Record<string, string[]> = (() => {
  const out = new Map<string, { giver: string; scopes: Set<string> }>();
  for (const m of Object.values(DATASET)) {
    if (!m.giver) continue;
    const key = normRep(m.giver);
    let e = out.get(key);
    if (!e) out.set(key, (e = { giver: m.giver, scopes: new Set<string>() }));
    for (const r of m.reputationGained ?? []) if (r.scope && SCOPES[r.scope]) e.scopes.add(r.scope);
  }
  return Object.fromEntries([...out.values()].map((e) => [e.giver, [...e.scopes]]));
})();

/** What Sub's screen shows on each still: the outlined tile, read by eye off the capture. */
const EXPECT: { file: string; label: string; faction: string; scope: string; rank: number; name: string }[] = [
  { file: "ScreenShot-2026-12-20_19-04-55-299.jpg", label: "Adagio", faction: "ADAGIO HOLDINGS",
    scope: "FactionReputation", rank: 2, name: "Contractor" },
  { file: "ScreenShot-2026-12-20_19-04-58-C60.jpg", label: "BHG", faction: "BOUNTY HUNTERS GUILD",
    scope: "BountyHunter_BountyHuntersGuild", rank: 3, name: "Junior Guild Member" },
  { file: "ScreenShot-2026-12-20_19-05-01-71F.jpg", label: "CFP", faction: "CITIZENS FOR PROSPERITY",
    scope: "FactionReputation", rank: 0, name: "Applicant" },
  { file: "ScreenShot-2026-12-20_19-05-03-FF9.jpg", label: "CDF", faction: "CIVILIAN DEFENSE FORCE",
    scope: "Emergency", rank: 2, name: "First Responder Trainee" },
  { file: "ScreenShot-2026-12-20_19-05-06-A95.jpg", label: "Covalex", faction: "COVALEX",
    scope: "Hauling", rank: 6, name: "Senior" },
  { file: "ScreenShot-2026-12-20_19-05-10-AB6.jpg", label: "Headhunters ship combat", faction: "HEADHUNTERS",
    scope: "ShipCombat_HeadHunters", rank: 2, name: "Rank I" },
  { file: "ScreenShot-2026-12-20_19-05-14-AC4.jpg", label: "Headhunters standing", faction: "HEADHUNTERS",
    scope: "FactionReputation", rank: 3, name: "Sr. Contractor" },
  { file: "ScreenShot-2026-12-20_19-05-19-F8D.jpg", label: "InterSec", faction: "INTERSEC DEFENSE SOLUTIONS",
    scope: "FactionReputation", rank: 5, name: "Head Contractor" },
  { file: "ScreenShot-2026-12-20_19-05-22-9CD.jpg", label: "Battaglia", faction: "RECCO BATTAGLIA",
    scope: "MissionProviderReputation_Battaglia", rank: 3, name: "Prestige 1" },
  { file: "ScreenShot-2026-12-20_19-05-24-3C5.jpg", label: "UWC", faction: "UNITED WAYFARERS CLUB",
    scope: "FactionReputation", rank: 0, name: "Applicant" },
  { file: "ScreenShot-2026-12-20_19-05-27-D8B.jpg", label: "Wikelo", faction: "WIKELO EMPORIUM",
    scope: "Wikelo", rank: 0, name: "New Customer" },
];
const byLabel = (label: string) => EXPECT.find((e) => e.label === label)!;
const BHG = shot(byLabel("BHG").file);
const ADAGIO = shot(byLabel("Adagio").file);

// Positive first: the fixtures are all there, or every check below passes over nothing.
check("all eleven 5.0 stills and their OCR are present",
  EXPECT.every((e) => existsSync(join(FIX, e.file)) && !!OCR[e.file]),
  `[${EXPECT.filter((e) => !existsSync(join(FIX, e.file)) || !OCR[e.file]).map((e) => e.label).join(", ") || "all"}]`);

// ── TEXT: every still is read, as the right ladder ───────────────────────────
const layouts = new Map<string, ReturnType<typeof readRepPage>>();
for (const e of EXPECT) {
  const r = readRepPage(shot(e.file), SCOPES, GIVERS);
  layouts.set(e.file, r);
  const l = r.layout;
  check(`5.0 ${e.label}: the page is read`, r.refusal === null && !!l, `[${r.refusal}]`);
  check(`5.0 ${e.label}: heading is ${e.faction}`, l?.factionRaw === e.faction, `[${l?.factionRaw}]`);
  check(`5.0 ${e.label}: resolves to ${e.scope}`, l?.scope === e.scope, `[${l?.scope}]`);
  check(`5.0 ${e.label}: joins to a dataset giver`, !!l?.giver, `[${l?.giver}]`);
  check(`5.0 ${e.label}: the held rank's card is located`,
    !!l?.cards.some((c) => c.rank === e.rank && c.name === e.name),
    `[${l?.cards.map((c) => c.rank).join(",")}]`);
  check(`5.0 ${e.label}: no card absorbed reward or subtitle text`,
    l?.cards.every((c) => !/ADDITIONAL|CONTRACT\b|GOLEM|PROSPECTOR|MOLE|SPECIAL/.test(normRep(c.name))) === true,
    `[${l?.cards.map((c) => c.name).join(" | ")}]`);
}
{
  // 🔴 THE HEADER WORD IS NOT THE RANK. It reads NEUTRAL on every still, from rank 0 to rank 6.
  // Positive first: the ranks really do span the ladders, or "always NEUTRAL" proves nothing.
  const ranks = new Set(EXPECT.map((e) => e.rank));
  check("the eleven stills cover low and high ranks alike", ranks.has(0) && ranks.has(6) && ranks.size >= 5,
    `[${[...ranks].sort().join(",")}]`);
  const words = EXPECT.map((e) => layouts.get(e.file)?.layout?.standingRaw);
  check("5.0: the word under the heading is NEUTRAL on every page, whatever the rank",
    words.every((w) => w === "NEUTRAL"), `[${words.join(", ")}]`);
}

// ── TEXT: the 5.0 defects, each pinned where it was measured ─────────────────
{
  // The Bounty Hunters Guild crest is OCR'd as a 59px line, taller than the 39px heading.
  const crest = BHG.lines.find((l) => l.text === "Ci?D");
  check("5.0 BHG: the crest really is OCR'd as the tallest line on the page",
    !!crest && BHG.lines.every((l) => l.h <= crest.h), `[${crest?.h}px]`);
  check("5.0 BHG: the heading is the faction name, not the crest OCR'd as text",
    layouts.get(byLabel("BHG").file)?.layout?.factionRaw === "BOUNTY HUNTERS GUILD");
}
{
  const hh = layouts.get(byLabel("Headhunters ship combat").file)?.layout;
  // The game shows the unresolved localization key as the section title, behind its icon glyph.
  check("5.0 Headhunters: the ship-combat section is its loc key, read through the icon glyph",
    hh?.sectionRaw === "I @REPSCOPE-SHIPCOMBAT-HEADHUNTERS-NAME" && hh?.scope === "ShipCombat_HeadHunters",
    `[${hh?.sectionRaw} -> ${hh?.scope}]`);
  check("5.0 Headhunters: RANK 11 is read as Rank II",
    hh?.cards.some((c) => c.rank === 3 && c.name === "Rank II") === true,
    `[${hh?.cards.map((c) => c.name).join(" | ")}]`);
  check("5.0 Headhunters: Rank IV is placed by elimination though OCR read only RANK",
    hh?.cards.some((c) => c.rank === 5 && c.label.x === 1753) === true,
    `[${hh?.cards.map((c) => `${c.rank}@${c.label.x}`).join(",")}]`);
  check("5.0 Headhunters: all eight cards located",
    hh?.cards.map((c) => c.rank).join(",") === "0,1,2,3,4,5,6,7", `[${hh?.cards.map((c) => c.rank).join(",")}]`);
}
{
  const hs = layouts.get(byLabel("Headhunters standing").file)?.layout;
  check("5.0 Headhunters scrolled: the icon-glued section header still names Standing",
    hs?.sectionRaw === "I STANDING" && hs?.scope === "FactionReputation", `[${hs?.sectionRaw}]`);
  // OCR dropped the "JR." of Jr. Contractor: the longest unbroken run is the window.
  check("5.0 Headhunters scrolled: the hole where Jr. Contractor was missed reads as the window 2-6",
    hs?.cards.map((c) => c.rank).join(",") === "2,3,4,5,6", `[${hs?.cards.map((c) => c.rank).join(",")}]`);
}
{
  const bt = layouts.get(byLabel("Battaglia").file)?.layout;
  check("5.0 Battaglia: Prestige 1 is placed by elimination though OCR dropped its 1",
    bt?.cards.some((c) => c.rank === 3 && c.label.x === 2396) === true,
    `[${bt?.cards.map((c) => `${c.rank}@${c.label.x}`).join(",")}]`);
  // The same bare stem, moved to where no Prestige 1 can be (after Prestige 3, on the next row):
  // elimination must not place a card out of reading order just because the count works out.
  const moved = frame(shot(byLabel("Battaglia").file).lines.map((l) =>
    l.text === "PRESTIGE" ? { ...l, x: 2085, y: 998 } : l));
  const m = readRepPage(moved, SCOPES, GIVERS).layout;
  check("a bare stem out of reading order is NOT placed by elimination",
    !m?.cards.some((c) => c.rank === 3), `[${m?.cards.map((c) => `${c.rank}@${c.label.x}`).join(",")}]`);
}
{
  // 🔴 THE HAZARD THE STRUCTURAL HEADING RULE MUST NOT CREATE. With the real heading gone, a
  // left-list entry names a faction we know and the STANDING section is still on screen. Taking
  // the list entry as the heading would write this page's rank onto the wrong faction.
  const r = readRepPage(frame(ADAGIO.lines.filter((l) => !(l.text === "ADAGIO HOLDINGS" && l.h === 40))),
    SCOPES, GIVERS);
  check("a page whose heading OCR missed is refused, not attributed to a left-list faction",
    r.layout === null, `[${r.refusal} / ${r.layout?.giver}]`);
}

// ── PIXELS: the real bar reader, then the rank ───────────────────────────────
{
  const ELECTRON = "node_modules/electron/dist/electron.exe";
  const jobs = EXPECT.map((e) => ({ image: join(FIX, e.file), cards: layouts.get(e.file)?.layout?.cards ?? [] }));
  const tmp = mkdtempSync(join(tmpdir(), "rep-test-"));
  writeFileSync(join(tmp, "jobs.json"), JSON.stringify(jobs));
  const run = spawnSync(ELECTRON, ["tools/rep-bars-read.cjs", "--batch", join(tmp, "jobs.json")],
    { encoding: "utf8", windowsHide: true });
  const line = (run.stdout ?? "").split(/\r?\n/).find((s) => s.startsWith("REPBARS-BATCH "));
  const all: (RepBarRead & { why?: string })[][] = line ? JSON.parse(line.slice(14)) : [];
  check("the bar reader ran over every still", all.length === EXPECT.length,
    `[${all.length} of ${EXPECT.length}${run.error ? " / " + run.error.message : ""}]`);
  EXPECT.forEach((e, i) => {
    const bars = all[i] ?? [];
    const v = repRankFromBars(bars, SCOPES[e.scope].ranks.length);
    check(`5.0 ${e.label}: the player holds ${e.name} (rank ${e.rank})`,
      v.refusal === null && v.rank === e.rank,
      `[${v.refusal ?? v.rank} | ${bars.map((b) => `${b.rank}${b.found ? (b.reached ? "G" : "-") : "?"}`).join(" ")}]`);
    check(`5.0 ${e.label}: progress through it is a real fraction`,
      typeof v.progress === "number" && v.progress > 0 && v.progress <= 1, `[${v.progress}]`);
  });
  const wik = all[EXPECT.indexOf(byLabel("Wikelo"))] ?? [];
  check("5.0 Wikelo: the Very Best bar is found though OCR placed its label too high",
    wik.find((b) => b.rank === 2)?.found === true, `[${wik.find((b) => b.rank === 2)?.why}]`);
}

// ── The ladder separates two scopes sharing a display name ───────────────────
//
// "Bounty Hunting" is the display name of BOTH `BountyHunter` and
// `BountyHunter_BountyHuntersGuild`. Their ladders differ, so the BHG page is decidable even with
// no giver map at all — which is the case for a faction the dataset has never seen.
{
  const r = readRepPage(BHG, SCOPES);
  check("BHG with NO giver map: still resolves, on the ladder alone",
    r.refusal === null && r.layout?.scope === "BountyHunter_BountyHuntersGuild",
    `[${r.refusal ?? r.layout?.scope}]`);
  check("BHG with NO giver map: reports no giver rather than guessing one",
    r.layout?.giver === null, `[${r.layout?.giver}]`);
  const generic = r.tried.find((t) => t.scope === "BountyHunter");
  check("BHG: the losing candidate was really considered and really lost",
    !!generic && generic.matched > 0 && generic.matched < generic.of,
    `[BountyHunter ${generic?.matched}/${generic?.of}]`);
}

// ── Windows and refusals ─────────────────────────────────────────────────────
{
  // A page with its last cards off screen is read as a WINDOW; whether the RANK is safely inside
  // it is the bar step's call (see "a window onto the ladder" below).
  const scrolled = frame(BHG.lines.filter((l) => !(l.y > 980 && l.y < 1300 && l.x > 2000)));
  const w = readRepPage(scrolled, SCOPES, GIVERS);
  check("a page with its last cards off screen is read as a WINDOW, not refused",
    !!w.layout && w.layout.cards.map((c) => c.rank).join(",") === "0,1,2,3,4,5",
    `[${w.refusal} / ${w.layout?.cards.map((c) => c.rank).join(",")}]`);
  // A hole: JUNIOR GUILD MEMBER (rank 3) missing. The longer run either side of it is the window.
  const holed = frame(BHG.lines.filter((l) => !(l.x > 2380 && l.y < 760 && l.y > 600)));
  const h = readRepPage(holed, SCOPES, GIVERS);
  check("a window with a HOLE in it reads its longest unbroken run",
    h.layout?.cards.map((c) => c.rank).join(",") === "4,5,6,7",
    `[${h.refusal} / ${h.layout?.cards.map((c) => c.rank).join(",")}]`);
}
// Two holes leaving three runs of two: nothing says which one to read.
const TIED = frame(BHG.lines.filter((l) =>
  !(l.x > 2050 && l.x < 2300 && l.y > 600 && l.y < 760)      // Probationary Guild Member, rank 2
  && !(l.x > 1700 && l.x < 1950 && l.y > 980 && l.y < 1100))); // Senior Guild Member, rank 5
{
  const r = readRepPage(TIED, SCOPES, GIVERS);
  check("two equally long runs are REFUSED, not picked between",
    r.layout === null && r.refusal === "cards-incomplete", `[${r.refusal}]`);
  // 🔴 A REFUSAL HAS TO SAY WHICH FACTION IT REFUSED. Sub reported "Covalex and Wikelo Emporium
  // don't seem to be working" and nothing anywhere said which page had been declined or why.
  check("...and it names the faction heading it read", r.factionRaw === "BOUNTY HUNTERS GUILD",
    `[${r.factionRaw}]`);
  check("...and the section header", r.sectionRaw === "BOUNTY HUNTING", `[${r.sectionRaw}]`);
  check("...and whether the heading resolved to a giver at all",
    r.giver === "Bounty Hunters Guild", `[${r.giver}]`);
}
{
  // Nothing on screen names a scope we ship. The Adagio page is used because its heading is also
  // its tallest line; on the BHG page the size fallback names the crest instead (see the report).
  const noSection = frame(ADAGIO.lines.filter((l) => l.text !== "STANDING"));
  const r = readRepPage(noSection, SCOPES, GIVERS);
  check("a page with no scope header is refused", r.refusal === "no-section", `[${r.refusal}]`);
  check("...and still names the faction, which is all it managed to read",
    r.factionRaw === "ADAGIO HOLDINGS" && !r.sectionRaw, `[${r.factionRaw} / ${r.sectionRaw}]`);
}
{
  // 🔴 AN EMPTY `tried` ON A `no-scope` IS THE DIAGNOSIS: the candidate loop skipped everything on
  // `giverScopeSet` — the heading resolved to a giver our dataset says never awards the scope this
  // page is showing. A DATA gap, and a different fix from "we weighed ladders and none matched".
  const starved = readRepPage(BHG, SCOPES, { "Bounty Hunters Guild": ["Wikelo"] });
  check("a giver that never awards the section's scope refuses no-scope",
    starved.refusal === "no-scope", `[${starved.refusal}]`);
  check("...with an EMPTY tried, which is what says it was a data gap and not a bad read",
    starved.tried.length === 0, `[${starved.tried.length} considered]`);
  check("...and still names the giver it resolved, so the gap is reportable",
    starved.giver === "Bounty Hunters Guild" && starved.sectionRaw === "BOUNTY HUNTING",
    `[${starved.giver} / ${starved.sectionRaw}]`);
  // POSITIVE CONTROL off the SAME frame: with the real giver map it resolves and `tried` is filled.
  const ok2 = readRepPage(BHG, SCOPES, GIVERS);
  check("...while the same frame with the real giver map reads fine and DID weigh ladders",
    ok2.refusal === null && ok2.tried.length > 0, `[${ok2.refusal} / ${ok2.tried.length} tried]`);
}
{
  // A same-size line with no section under it is not a rival: it cannot be a heading.
  const stray = readRepPage(frame([...ADAGIO.lines, L(1404, 1200, 470, 40, "SOME OTHER ORG")]), SCOPES, GIVERS);
  check("a same-size line with no section under it does not displace the heading",
    stray.layout?.factionRaw === "ADAGIO HOLDINGS", `[${stray.refusal ?? stray.layout?.factionRaw}]`);
  // Two headings of a size, EACH with a section under it: a frame between two factions.
  const twoHeads = frame([...ADAGIO.lines,
    L(1395, 1100, 470, 40, "SOME OTHER ORG"), L(1410, 1180, 153, 22, "STANDING")]);
  const r = readRepPage(twoHeads, SCOPES, GIVERS);
  check("two same-size headings are refused rather than picked between",
    r.refusal === "heading-not-decisive", `[${r.refusal}]`);
}
{
  const r = readRepPage(frame([]), SCOPES, GIVERS);
  check("an empty frame is refused", r.refusal === "no-heading", `[${r.refusal}]`);
}

// ── Where the bar box lands ──────────────────────────────────────────────────
//
// Measured on the 5.0 BHG still: the APPLICANT card's label is at (1749,668,h14) and its bar
// really runs x 1747..1919 at y=648. The box has to contain that, and must NOT reach the
// neighbouring PROBATIONARY card's bar, which starts at x=2071.
{
  const applicant = L(1749, 668, 117, 14, "APPLICANT");
  const box = barSearchBox(applicant, 3440, 1440, 2074);
  const contains = (x: number, y: number) =>
    x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h;
  check("bar box contains the measured bar's left end", contains(1747, 648), JSON.stringify(box));
  check("bar box contains the measured bar's right end", contains(1919, 648), JSON.stringify(box));
  check("bar box does not reach down into the label", box.y + box.h < 668, `bottom=${box.y + box.h}`);

  // ⚠️ At this text size the 16h cap, not the neighbour clamp, is what keeps the box out of the
  // next card. So "it stops short of the next card" would pass with the clamp deleted, and is NOT
  // evidence the clamp works. Assert each mechanism where it is the one that binds.
  const lone = barSearchBox(applicant, 3440, 1440);
  check("with no neighbour at all, the 16h cap keeps the box inside the column pitch",
    lone.x + lone.w < 2071 && lone.w < 325, `right=${lone.x + lone.w} w=${lone.w}`);
  check("...and that cap is what decides it here, so the clamp is belt-and-braces",
    lone.x + lone.w === box.x + box.w, `${lone.x + lone.w} vs ${box.x + box.w}`);
  const tight = barSearchBox(applicant, 3440, 1440, 1880);
  check("a close neighbour DOES pull the box in — the clamp binds",
    tight.x + tight.w < 1880 && tight.x + tight.w < lone.x + lone.w, `right=${tight.x + tight.w}`);

  // Anchored on the text, so a different UI scale moves it proportionally.
  const big = barSearchBox(L(3498, 1336, 234, 28, "APPLICANT"), 6880, 2880, 4148);
  check("the box scales with the text rather than with the frame",
    Math.abs((big.y - 1336) / 28 - (box.y - 668) / 14) < 0.01,
    `${(big.y - 1336) / 28} vs ${(box.y - 668) / 14}`);
}

// ── Bars to a rank ───────────────────────────────────────────────────────────
//
// The 5.0 BHG still, measured: Not Eligible grey, Applicant and Probationary green and full,
// Junior Guild Member green 53%, the rest grey. CDF: Not Eligible grey, Applicant green 100%,
// First Responder Trainee green 83%, the rest grey.
const bars = (spec: [boolean, number][]): RepBarRead[] =>
  spec.map(([reached, fill], rank) => ({ rank, found: true, reached, fill }));
{
  const r = repRankFromBars(bars([
    [false, 0], [true, 1.0], [true, 1.0], [true, 0.53], [false, 0], [false, 0], [false, 0], [false, 0],
  ]), 8);
  check("BHG bars: current rank is Junior Guild Member (3)", r.rank === 3, `[${r.rank}]`);
  check("BHG bars: progress is the CURRENT rank's own fill", r.progress === 0.53, `[${r.progress}]`);
  check("BHG: the floor that puts under the player is rank 3's minRep",
    repFloorForRank(SCOPES.BountyHunter_BountyHuntersGuild, 3) === 1050,
    `[${repFloorForRank(SCOPES.BountyHunter_BountyHuntersGuild, 3)}]`);
}
{
  const r = repRankFromBars(bars([[false, 0], [true, 1.0], [true, 0.83], [false, 0], [false, 0]]), 5);
  check("CDF bars: current rank is First Responder Trainee (2)", r.rank === 2, `[${r.rank}]`);
  check("CDF: Applicant's floor is 0, and 0 is a real answer",
    repFloorForRank(SCOPES.Emergency, 1) === 0, `[${repFloorForRank(SCOPES.Emergency, 1)}]`);
}
{
  // 🔴 Not Eligible ships at -1000 (and -320000 on Emergency). A negative floor would DROP a
  // witnessed total below zero on a re-baseline, so it is clamped rather than passed through.
  check("a negative Not Eligible floor is clamped to 0",
    repFloorForRank(SCOPES.Emergency, 0) === 0, `[${repFloorForRank(SCOPES.Emergency, 0)}]`);
  check("...and the raw dataset value really IS negative, so the clamp is doing work",
    SCOPES.Emergency.ranks.find((x) => x.name === "Not Eligible")!.minRep < 0);
}
{
  const r = repRankFromBars(bars([[false, 0], [false, 0], [false, 0]]), 3);
  check("no green anywhere is refused, not read as rank 0",
    r.rank === null && r.refusal === "no-rank-reached", `[${r.refusal}]`);
}
{
  const r = repRankFromBars(bars([[true, 1], [false, 0], [true, 0.4], [false, 0]]), 4);
  check("a gap in the green run is refused", r.rank === null && r.refusal === "rank-not-contiguous",
    `[${r.refusal}]`);
}
{
  const spec = bars([[false, 0], [true, 1], [true, 0.19]]);
  spec[2].found = false;
  const r = repRankFromBars(spec, 3);
  check("one unreadable bar refuses the whole page",
    r.rank === null && r.refusal === "bars-unreadable", `[${r.refusal}]`);
}
{
  check("no bars at all is refused", repRankFromBars([], 8).refusal === "bars-unreadable");
}

// ── Normalisation ────────────────────────────────────────────────────────────
const VOCAB: string[] = [];
for (const s of Object.values(SCOPES)) {
  if (s.displayName) VOCAB.push(s.displayName);
  for (const r of s.ranks) VOCAB.push(r.name);
}
for (const m of Object.values(DATASET)) if (m.giver) VOCAB.push(m.giver);
/** Raw tokens, NOT normRep's output — normRep is the thing under test. */
const rawTokens = (v: string) => v.replace(/[^A-Za-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
{
  check("case and punctuation fall out", normRep("Jr. Runner") === normRep("JR RUNNER"));
  check("an ampersand becomes a word", normRep("Rough & Ready") === "ROUGH AND READY");
  check("OCR's l-for-I in a roman numeral is repaired", normRep("Rank Ill") === normRep("Rank III"));
  check("a pipe for an I is repaired too", normRep("Rank |V") === normRep("Rank IV"));
  check("a digit one for an I is repaired too", normRep("RANK 11") === normRep("Rank II"));
  check("...but a lone digit is a digit", normRep("PRESTIGE 1") === "PRESTIGE 1");
  check("a word that is not all-roman is untouched",
    normRep("Live") === "LIVE" && normRep("Villa") === "VILLA");
  // The repair cannot tell "Ill" from a mis-read "III", or "11" from a mis-read "II", so it
  // normalises both. That is only safe because the vocabulary is closed — assert that against
  // every shipped name rather than asserting it about the code.
  check("the closed vocabulary was really assembled", VOCAB.length > 250, `[${VOCAB.length} entries]`);
  const allRoman = VOCAB.filter((n) => rawTokens(n).some((t) => t.length >= 2 && /^[ilvx1]+$/i.test(t)
    && !/^[IVX]+$/.test(t)));
  check("no shipped name has an all-roman-letter WORD the repair could mangle",
    allRoman.length === 0, allRoman.join(" | ") || "(none)");
  // The section icon is dropped when it reads as a one-character first word. Safe only while no
  // scope display name genuinely starts with one.
  const oneChar = Object.values(SCOPES).map((s) => s.displayName ?? "")
    .filter((d) => rawTokens(d).length > 1 && rawTokens(d)[0].length === 1);
  check("no shipped section name starts with a one-character word the icon strip could eat",
    oneChar.length === 0, oneChar.join(" | ") || "(none)");
}

// ── The wire shape both routes send ──────────────────────────────────────────
{
  // 🔴 THE BUG THIS BLOCK EXISTS FOR: the projection from a RepLayoutResult to the JSON the
  // capture loop reads was written out BY HAND IN TWO PLACES. Refusal detail was added to one, so
  // the log confidently asserted a DATA GAP about a frame nobody had asked. One projection now;
  // this pins its contract.
  const good = repReadPayload(readRepPage(BHG, SCOPES, GIVERS));
  check("a good read is projected with everything the bar reader needs",
    good.ok === true && !!good.scope && !!good.cards && good.giver === "Bounty Hunters Guild",
    `[${good.scope} / ${good.giver}]`);

  const bad = repReadPayload(readRepPage(TIED, SCOPES, GIVERS));
  check("a refusal is projected with the heading, the section and the giver",
    bad.ok === false && bad.faction === "BOUNTY HUNTERS GUILD"
      && bad.section === "BOUNTY HUNTING" && bad.giver === "Bounty Hunters Guild",
    `[${bad.faction} / ${bad.section} / ${bad.giver}]`);
  check("...and always carries `tried`, so absent and empty stay distinguishable",
    Array.isArray(bad.tried), `[${typeof bad.tried}]`);

  // 🔴 WHICH refusals reach the player is decided HERE, not in capture.cjs.
  check("an unreadable ladder is reported to the player", bad.report === true, `[${bad.report}]`);
  check("...and a frame that is not the rep page at all is NOT",
    repReadPayload(readRepPage(frame([]), SCOPES, GIVERS)).report === false,
    `[no-heading -> ${repReadPayload(readRepPage(frame([]), SCOPES, GIVERS)).report}]`);
  // 🔴 THE WIKELO CLAUSE. `no-section` is only reported when the heading resolved to a giver we
  // know. Both halves asserted, or "report on no-section" would look like "report on everything".
  const noSectionFrame = frame(ADAGIO.lines.filter((l) => l.text !== "STANDING"));
  const noSectionKnown = readRepPage(noSectionFrame, SCOPES, GIVERS);
  check("a rep page whose section we cannot match IS reported when we know the faction",
    noSectionKnown.refusal === "no-section" && !!noSectionKnown.giver
      && repReadPayload(noSectionKnown).report === true,
    `[${noSectionKnown.refusal} / ${noSectionKnown.giver}]`);
  const noSectionUnknown = readRepPage(noSectionFrame, SCOPES, { "Someone Else": [] });
  check("...and stays quiet on a no-section frame whose heading is nobody we know",
    noSectionUnknown.refusal === "no-section" && !noSectionUnknown.giver
      && repReadPayload(noSectionUnknown).report === false,
    `[${noSectionUnknown.refusal} / ${noSectionUnknown.giver}]`);

  const blank = repReadPayload(readRepPage(frame([]), SCOPES, GIVERS));
  check("a refusal with nothing read yet still projects the keys, as nulls",
    blank.ok === false && blank.refusal === "no-heading"
      && blank.faction === null && blank.section === null && Array.isArray(blank.tried),
    `[${blank.refusal} / ${blank.faction} / ${blank.section}]`);
}

// ── Heading aliases: what the GAME calls a faction vs what our dataset calls its giver ───────
{
  // 🔴 Measured on Sub's own live log: the REP page heading is "COVALEX" with a "HAULING"
  // section, and the dataset splits Covalex into `Covalex` (Courier only) and
  // `Covalex Independent Contractors` (Hauling + Standing + Courier).
  const real: Record<string, Set<string>> = {};
  const missionCount: Record<string, number> = {};
  for (const m of Object.values(DATASET)) {
    if (!m.giver) continue;
    (real[m.giver] ??= new Set());
    missionCount[m.giver] = (missionCount[m.giver] ?? 0) + 1;
    for (const r of m.reputationGained ?? []) if (r.scope && SCOPES[r.scope]) real[m.giver].add(r.scope);
  }
  const realGivers = Object.fromEntries(Object.entries(real).map(([g, s]) => [g, [...s]]));

  check("the dataset really does split Covalex into two givers",
    !!realGivers["Covalex"] && !!realGivers["Covalex Independent Contractors"],
    `[Covalex ${missionCount["Covalex"]}m, CIC ${missionCount["Covalex Independent Contractors"]}m]`);
  check("...and only the big one awards Hauling, which is why the small one refused",
    !realGivers["Covalex"].includes("Hauling")
      && realGivers["Covalex Independent Contractors"].includes("Hauling"),
    `[Covalex ${realGivers["Covalex"]} | CIC ${realGivers["Covalex Independent Contractors"]}]`);

  for (const [heading, canon] of Object.entries(REP_HEADING_ALIASES)) {
    check(`alias ${JSON.stringify(heading)} points at a giver that exists`,
      !!realGivers[canon], `[${canon}]`);
    check(`...and ${JSON.stringify(heading)} is already normRep form, or it can never match`,
      normRep(heading) === heading, `[${normRep(heading)}]`);
  }

  // 🔴 THE GUARD THAT MATTERS ON THE NEXT PATCH: pin the prefix-pair count, so a dataset that
  // grows a third one fails here rather than being silently mishandled.
  const pairs: string[] = [];
  const names = Object.keys(realGivers);
  for (const a of names) for (const b of names) {
    if (a !== b && normRep(b).startsWith(normRep(a) + " ")) pairs.push(`${a} < ${b}`);
  }
  check("the dataset still has exactly the two hand-inspected prefix pairs",
    pairs.length === 2, pairs.join(" ; ") || "[none]");
  check("...and they are the two that were inspected",
    pairs.some((p) => p.startsWith("Covalex <"))
      && pairs.some((p) => p.toLowerCase().startsWith("civilian defense force <")),
    pairs.join(" ; "));
  check("the un-aliased prefix pair really needs no alias — both spellings award the same scope",
    !REP_HEADING_ALIASES[normRep("Civilian Defense Force")]
      && realGivers["Civilian Defense Force"].includes("Emergency")
      && realGivers["CIVILIAN DEFENSE FORCE INITIATIVE"].includes("Emergency"),
    `[${realGivers["Civilian Defense Force"]} | ${realGivers["CIVILIAN DEFENSE FORCE INITIATIVE"]}]`);

  // The real 5.0 Covalex page is attributed to the canonical giver, end to end.
  check("the 5.0 COVALEX page is attributed to the canonical giver, not the 35-mission one",
    layouts.get(byLabel("Covalex").file)?.layout?.giver === "Covalex Independent Contractors",
    `[${layouts.get(byLabel("Covalex").file)?.layout?.giver}]`);
  // The alias actually changes the answer: stand a Covalex heading in for the BHG page's own.
  const asCovalex = frame(BHG.lines.map((l) =>
    l.text === "BOUNTY HUNTERS GUILD" ? { ...l, text: "COVALEX" } : l));
  const aliased = readRepPage(asCovalex, SCOPES,
    { ...GIVERS, "Covalex": ["Courier"],
      "Covalex Independent Contractors": ["BountyHunter_BountyHuntersGuild"] });
  check("a COVALEX heading is attributed to the canonical giver, not the 35-mission one",
    aliased.layout?.giver === "Covalex Independent Contractors" && aliased.refusal === null,
    `[${aliased.layout?.giver ?? aliased.refusal}]`);
  // POSITIVE CONTROL: without the alias target the same frame falls back to the ordinary match.
  const { ["Covalex Independent Contractors"]: _cic, ...noCanon } = GIVERS;
  const unaliased = readRepPage(asCovalex, SCOPES, { ...noCanon, "Covalex": ["Courier"] });
  check("...and with only the small giver present it refuses, exactly as Sub saw",
    unaliased.refusal === "no-scope" && unaliased.giver === "Covalex" && unaliased.tried.length === 0,
    `[${unaliased.refusal} / ${unaliased.giver} / ${unaliased.tried.length} tried]`);
}

// ── The ampersand OCR reads as a lowercase e ─────────────────────────────────
{
  // 🔴 Measured, not supposed: Windows OCR returns "BARTER e TRADE" for the game's
  // "BARTER & TRADE" — on the 4.10 capture and again on the 5.0 one.
  check("the ampersand misread normalises to the same thing as a real ampersand",
    normRep("BARTER e TRADE") === normRep("Barter & Trade"),
    `[${normRep("BARTER e TRADE")} vs ${normRep("Barter & Trade")}]`);
  check("...and a real ampersand is unaffected",
    normRep("Rough & Ready") === "ROUGH AND READY", `[${normRep("Rough & Ready")}]`);
  check("...and the misread form of that one lands in the same place too",
    normRep("ROUGH e READY") === normRep("Rough & Ready"), `[${normRep("ROUGH e READY")}]`);
  check("a leading or trailing E is left alone",
    normRep("E TRADE") === "E TRADE" && normRep("BARTER E") === "BARTER E",
    `[${normRep("E TRADE")} | ${normRep("BARTER E")}]`);
  // 🔴 THE SAFETY ARGUMENT, ASSERTED AGAINST THE SHIPPED FILES: the substitution is only safe while
  // no scope display name, rank name or dataset giver has a standalone mid-phrase E token.
  const withE = VOCAB.filter((v) => {
    const t = rawTokens(v);
    return t.some((x, i) => x.toUpperCase() === "E" && i > 0 && i < t.length - 1);
  });
  check("no shipped name has a standalone E the ampersand repair could corrupt",
    withE.length === 0, withE.join(" | ") || "(none)");
}

// ── The Wikelo page, end to end on the real capture ──────────────────────────
{
  // Two defects at once on the 4.10 capture, both still present on 5.0: the ampersand misread and
  // the heading being the longer in-game name. Fixing either alone leaves the page unreadable.
  const r = layouts.get(byLabel("Wikelo").file)!;
  check("wikelo: the page reads at all", r.refusal === null && !!r.layout, String(r.refusal));
  check("wikelo: the ampersand-misread section still resolves to the right scope",
    r.layout?.scope === "Wikelo" && r.layout?.sectionRaw === "BARTER e TRADE",
    `[${r.layout?.scope} / ${r.layout?.sectionRaw}]`);
  check("wikelo: the heading is aliased to the dataset giver rep is stored under",
    r.layout?.giver === "Wikelo", `[${r.layout?.giver}]`);
  check("wikelo: the heading really is the longer in-game name, so the alias is load-bearing",
    r.layout?.factionRaw === "WIKELO EMPORIUM", `[${r.layout?.factionRaw}]`);
  check("wikelo: all three ranks located, in order",
    r.layout?.cards.map((c) => c.rank).join(",") === "0,1,2",
    `[${r.layout?.cards.map((c) => c.rank).join(",")}]`);
  // ⚠️ The left-hand faction list also says WIKELO EMPORIUM. The heading must be the large one.
  check("wikelo: the heading is the large one, not the left-list copy",
    (r.layout?.cards[0]?.label.x ?? 0) > 1200, `[card0 x=${r.layout?.cards[0]?.label.x}]`);
}

// ── A standing-only faction, and a page that needs scrolling ─────────────────
//
// Reported in Twitch chat by a viewer, 2026-11-08: factions like Adagio Holdings and Bit Zeros,
// whose ONLY reputation is Standing, never saved on a screen too small to show their whole 7-rank
// ladder at once. Seven cards fit in two rows of four at 3440x1440; on a smaller screen the page
// scrolls and the rows are never in view together. No still of a smaller screen exists, so the
// windows below are cut from Sub's real 5.0 Adagio still the way a scrolled page would show it.
const ROW2_Y = 980;
const topWindow = frame(ADAGIO.lines.filter((l) => !(l.y > ROW2_Y && l.y < 1300)));
const ladderLen = SCOPES.FactionReputation.ranks.length;
{
  check("the Standing ladder really has 7 ranks", ladderLen === 7, `[${ladderLen}]`);
  check("5.0 renamed the bottom Standing rank Applicant",
    [...SCOPES.FactionReputation.ranks].sort((a, b) => a.minRep - b.minRep)[0].name === "Applicant");
  const full = layouts.get(byLabel("Adagio").file)!;
  check("standing-only: the whole page reads, as it does on Sub's screen",
    full.refusal === null && full.layout?.scope === "FactionReputation"
      && full.layout.giver === "Adagio Holdings"
      && full.layout.cards.map((c) => c.rank).join(",") === "0,1,2,3,4,5,6",
    `[${full.refusal} / ${full.layout?.scope} / ${full.layout?.cards.map((c) => c.rank).join(",")}]`);
  // 5.0 wraps "Jr. / Contractor" and the whole second row onto two lines, so a bare "CONTRACTOR"
  // appears four times. Rank 2's own card must not lose to one of the wrapped second lines.
  check("standing-only: rank 2's card is its own one-line CONTRACTOR, not a wrapped second line",
    full.layout?.cards.find((c) => c.rank === 2)?.label.x === 2074,
    `[x=${full.layout?.cards.find((c) => c.rank === 2)?.label.x}]`);

  // THE VIEWER'S CASE: only the top row is on screen.
  const w = readRepPage(topWindow, SCOPES, GIVERS);
  check("standing-only, top row only: the page is READ, not refused cards-incomplete",
    w.refusal === null && w.layout?.cards.map((c) => c.rank).join(",") === "0,1,2,3",
    `[${w.refusal} / ${w.layout?.cards.map((c) => c.rank).join(",")}]`);
  // ...and an Applicant saves after ONE read: Applicant green, Jr. Contractor grey.
  const low = repRankFromBars(
    (w.layout?.cards ?? []).map((c) => ({ rank: c.rank, found: true, reached: c.rank === 0, fill: c.rank === 0 ? 0.6 : 0 })),
    ladderLen);
  check("standing-only, top row only: an Applicant's rank is read in one pass",
    low.refusal === null && low.rank === 0 && low.progress === 0.6,
    `[${low.refusal} / ${low.rank} / ${low.progress}]`);
  // Bit Zeros: same ladder, a giver that also awards other scopes. The section still picks Standing.
  const bz = frame(topWindow.lines.map((l) => (/ADAGIO/.test(l.text) ? { ...l, text: "BIT ZEROS" } : l)));
  const b = readRepPage(bz, SCOPES, GIVERS);
  check("standing-only: Bit Zeros' top row reads the same way",
    b.refusal === null && b.layout?.giver === "Bit Zeros" && b.layout.scope === "FactionReputation",
    `[${b.refusal} / ${b.layout?.giver} / ${b.layout?.scope}]`);
}

// ── A window onto the ladder: when is the rank provably on screen? ────────────
{
  const win = (ranks: number[], green: number[]): RepBarRead[] =>
    ranks.map((rank) => ({ rank, found: true, reached: green.includes(rank), fill: green.includes(rank) ? 0.5 : 0 }));
  let r = repRankFromBars(win([0, 1, 2, 3], [0, 1]), 7);
  check("window 0-3, green to 1, card 2 grey: rank 1 is read", r.rank === 1 && r.refusal === null,
    `[${r.rank} / ${r.refusal}]`);
  // 🔴 Green all the way to the last visible card: the rank could be 3, or 5, or 6. Refused.
  r = repRankFromBars(win([0, 1, 2, 3], [0, 1, 2, 3]), 7);
  check("window 0-3, ALL green: refused, the rank may be off screen",
    r.rank === null && r.refusal === "cards-incomplete", `[${r.rank} / ${r.refusal}]`);
  r = repRankFromBars(win([3, 4, 5, 6], [3, 4]), 7);
  check("window 3-6, green 3-4: rank 4 is read", r.rank === 4 && r.refusal === null,
    `[${r.rank} / ${r.refusal}]`);
  r = repRankFromBars(win([3, 4, 5, 6], []), 7);
  check("window 3-6, nothing green: refused cards-incomplete, not no-rank-reached",
    r.rank === null && r.refusal === "cards-incomplete", `[${r.rank} / ${r.refusal}]`);
  r = repRankFromBars(win([3, 4, 5, 6], [3, 4, 5, 6]), 7);
  check("window 3-6 reaching the top, all green: the top rank is read",
    r.rank === 6 && r.refusal === null, `[${r.rank} / ${r.refusal}]`);
  r = repRankFromBars(win([0, 1, 3], [0]), 7);
  check("bars with a hole in the window are refused", r.refusal === "cards-incomplete", `[${r.refusal}]`);
  // A single visible card is not a window: too little to have picked a ladder on.
  const one = frame(ADAGIO.lines.filter((l) => l.y < 600 || l.y > 1300 || l.text === "APPLICANT"));
  const o = readRepPage(one, SCOPES, GIVERS);
  check("a single visible card is refused, not read as a window",
    o.layout === null && o.refusal === "cards-incomplete", `[${o.refusal}]`);
}

console.log(failed ? `\nFAILED (${failed})` : "\nall rep-page checks passed");
process.exit(failed ? 1 : 0);
