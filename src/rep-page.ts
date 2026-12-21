// The 4.10 mobiGlas REP page — turning a screenshot of it into "which rank am I, with whom".
//
// 4.10 gave reputation its own page, and unlike everything else the app reads off the screen
// this one is set LARGE: Windows OCR reads every rank name on it correctly, so none of the
// RapidOCR machinery the Contract Manager needed applies here. Measured on two real 3440x1440
// PTU stills (2026-08-26) — see references/rep-scan.md for the numbers.
//
// 🔴 THE PAGE STATES YOUR RANK IN COLOUR, NOT IN TEXT. Every rank is drawn as a card with a
// progress bar above its name; the bar is bright green up to the rank you hold and grey after
// it. There is no number anywhere on the page and no word that says where you are. So this
// module does the half that text can do — WHICH ladder is on screen, and WHERE each card's bar
// is — and hands the bar boxes to whoever holds the bitmap to have their pixels read. Exactly
// the split the mining scanner already uses for its scan glyph (`glyphSearchBox`).
//
// The other half of the design is that nothing here is located by pixel coordinates. The page
// is found by ANCHOR TEXT and by VOCABULARY WE ALREADY SHIP: the faction heading is the largest
// text on screen, the section header is a rep scope's own display name, and the rank cards are
// found by looking for the rank names that scope's ladder says must be there. A layout that
// does not match a ladder we know is refused rather than guessed at — see `RepRefusal`.

import type { OcrLine, OcrResult, Rect } from "./screen-read.js";

/** One rank ladder as `data/rep-scopes.json` ships it. */
export interface RepScope {
  /** Nullable to match the dataset: a scope with no display name simply can never be matched to
   *  a section header, which is the safe direction — it declines rather than joining on "". */
  displayName: string | null;
  ranks: { minRep: number; name: string }[];
}
export type RepScopes = Record<string, RepScope>;

/** A rank card located on screen: its name, and the box to read its progress bar out of. */
export interface RepCardBox {
  /** Index into the scope's ladder — by construction, not by reading the card's position. */
  rank: number;
  name: string;
  /** The card's own label box, for diagnostics and for drawing a read-out over the game. */
  label: Rect;
  /** Where to hunt this card's progress bar. See `barSearchBox` for how it is derived. */
  bar: Rect;
}

/** What the TEXT of the page yields, before anyone has looked at a single pixel. */
export interface RepLayout {
  /** The faction heading, verbatim from OCR (upper case, as the game draws it). */
  factionRaw: string;
  /** The word under the heading ("NEUTRAL"). Kept for diagnostics only, and deliberately never
   *  written anywhere.
   *
   *  🔴 IT IS NOT A RANK, AND ON 5.0 IT IS NOT EVEN THE STANDING LADDER'S RANK. Measured on Sub's
   *  eleven 5.0 captures (2026-12-20): it read NEUTRAL on EVERY faction, including Bounty Hunters
   *  Guild with the player at Junior Guild Member and InterSec at Head Contractor. It is the
   *  faction's attitude to the player, and 5.0 renamed the bottom rank from "Neutral" to
   *  "Applicant", so the two no longer even share a word. The rank is read from the TILES. */
  standingRaw: string | null;
  /** The section header, verbatim ("BOUNTY HUNTING"). */
  sectionRaw: string;
  /** The scope key this page resolved to, e.g. `BountyHunter_BountyHuntersGuild`. */
  scope: string;
  /** The dataset giver spelling the faction heading resolved to, when it resolved to exactly
   *  one. Null when the caller supplied no giver list, or when the heading matched none. */
  giver: string | null;
  cards: RepCardBox[];
}

/** Why a page could not be read. Every one of these is a REFUSAL, not a degraded answer: the
 *  scan overwrites the stored floor, so a page we are not sure about must produce nothing. */
export type RepRefusal =
  | "no-heading"          // nothing on screen looks like a faction heading
  | "heading-not-decisive" // two lines are the same size; we cannot tell which is the heading
  | "no-section"          // no line below the heading names a rep scope we ship
  | "no-scope"            // the section named a scope, but no candidate ladder matched the cards
  | "scope-ambiguous"     // two ladders matched equally well and nothing separates them
  | "cards-incomplete";   // the visible rank cards have a hole in them, or are too few to read

export interface RepLayoutResult {
  layout: RepLayout | null;
  refusal: RepRefusal | null;
  /** Every candidate considered and how it scored, so a refusal can be explained rather than
   *  just reported. This is what a diagnostics dump prints.
   *
   *  🔑 AN EMPTY `tried` ON A `no-scope` IS ITSELF THE DIAGNOSIS, and it is the one worth having:
   *  it means the loop skipped every candidate on `giverScopeSet` — the heading resolved to a
   *  giver our dataset says never awards the scope this page is showing. A NON-empty `tried` on
   *  the same refusal means the opposite: we considered ladders and none matched the cards. One
   *  refusal string, two completely different fixes (a giver→scope gap vs an OCR/ladder problem). */
  tried: { scope: string; matched: number; of: number }[];
  /** The faction heading and section header as OCR read them, carried on a REFUSAL as well as on
   *  a good read. Without them "it isn't working" names nothing anyone can act on — which is
   *  exactly the state the Covalex / Wikelo Emporium report arrived in. Null until they are known
   *  (`no-heading`, `heading-not-decisive`). */
  factionRaw?: string | null;
  sectionRaw?: string | null;
  /** The dataset giver the heading resolved to, or null when it matched none or several. On a
   *  refusal this separates "we do not know this faction" from "we know it and declined". */
  giver?: string | null;
}

/**
 * The wire shape of a page read — what BOTH sidecar routes hand to the capture loop.
 *
 * 🔴 THIS EXISTS BECAUSE THE PROJECTION WAS WRITTEN OUT BY HAND IN TWO PLACES AND THEY DIVERGED.
 * `readRepPage` is called from `/api/screen-read` (the one the capture loop actually consumes)
 * and from `/api/rep-read`. Adding the refusal detail to only the second shipped a log line
 * reading `refused: no-scope (heading ? -> no giver matched) [no candidate ladders were even
 * considered]` — which is not just unhelpful, it CONFIDENTLY REPORTED A DATA GAP, because an
 * absent `tried` was indistinguishable from an empty one. A diagnostic that invents a diagnosis
 * is worse than no diagnostic at all.
 *
 * 🔑 The repo's standing rule is "when something must hold in several places, enumerate the call
 * sites". Better still is to remove the second place: one function, two callers, nothing to keep
 * in sync. Add a field here and both routes get it.
 */
export function repReadPayload(r: RepLayoutResult): Record<string, unknown> {
  return r.layout
    ? { ok: true, scope: r.layout.scope, giver: r.layout.giver,
        faction: r.layout.factionRaw, section: r.layout.sectionRaw, cards: r.layout.cards }
    : { ok: false, refusal: r.refusal, faction: r.factionRaw ?? null,
        section: r.sectionRaw ?? null, giver: r.giver ?? null, tried: r.tried,
        report: repRefusalWorthReporting(r) };
}

/**
 * Is this refusal worth telling the player about?
 *
 * Most frames are not the rep page and refuse every tick, so forwarding everything would put
 * "you are not looking at the thing" on the widget several times a second. These mean the
 * opposite — the page IS up and we are declining it — which is the only case where silence reads
 * as a broken feature.
 *
 * 🔴 IT LIVES HERE, NOT IN `capture.cjs`, BECAUSE A REFUSAL VOCABULARY IN THE CAPTURE LOOP IS A
 * SECOND COPY OF THIS MODULE'S OWN — the same shape as the prefilter/parser drift this repo has
 * been bitten by before, and in a file no suite can load. The loop just reads `report` off the
 * payload now.
 *
 * 🔴 `no-section` IS INCLUDED **WHEN THE HEADING RESOLVED TO A GIVER WE KNOW**, and that clause is
 * the whole Wikelo lesson. `no-section` is normally the commonest refusal there is (any frame with
 * a big line of text on it), which is why it was excluded outright — but it is also how Sub's
 * Wikelo page failed, and because it was not forwarded that page produced **no feedback anywhere
 * at all**: not on the widget, not in `sidecar.log`. It was silent as well as wrong.
 * 🔑 The giver clause is what makes it safe: a random game screen does not have its largest line
 * of text equal to a dataset mission giver's name. Quiet everywhere else, loud on a rep page we
 * could not finish reading.
 */
export function repRefusalWorthReporting(r: RepLayoutResult): boolean {
  if (!r.refusal) return false;
  if (r.refusal === "cards-incomplete" || r.refusal === "scope-ambiguous"
      || r.refusal === "no-scope") return true;
  return r.refusal === "no-section" && !!r.giver;
}

// ── Text normalisation ────────────────────────────────────────────────────────
//
// OCR gives us upper case with the game's own letter-spacing, and the dataset gives us mixed
// case with punctuation ("Jr. Runner", "Rough & Ready"). Compare on a form that survives both.

/** Roman numerals come back with I/l/| swapped ("III" -> "Ill"), which matters because six
 *  ladders are nothing but `Rank I`..`Rank VI`. Same rule `screen-read.ts` applies to item names.
 *
 *  ⚠️ It has to run BEFORE the uppercasing, or the lowercase `l` it exists to repair has already
 *  become an `L` and nothing matches. That ordering is the whole of this function.
 *
 *  ⚠️ A token made only of these letters is normalised whether or not it was a numeral, so a real
 *  word like "Ill" would become "III". That is unavoidable without context and it is harmless
 *  here, because the vocabulary is closed: no rank name in `rep-scopes.json` is such a word, and
 *  the test asserts that against the shipped file rather than taking it on trust.
 *
 *  🔑 A DIGIT ONE IS THE THIRD GLYPH OCR RETURNS FOR A CAPITAL I. Measured on Sub's 5.0 capture of
 *  the Headhunters page (2026-12-20): `Rank II` came back as "RANK 11". Only tokens of two or more
 *  characters are touched, so a real lone digit ("Prestige 1") is never rewritten, and no shipped
 *  name has a token made only of ones (asserted with the rest of the vocabulary). */
function romanFix(tok: string): string {
  if (tok.length < 2 || !/^[ilvx|1]+$/i.test(tok)) return tok.toUpperCase();
  return tok.replace(/[l|1]/g, "I").toUpperCase();
}

/** 🔴 WINDOWS OCR READS THE GAME'S AMPERSAND AS A LOWERCASE `e`.
 *
 *  Measured on Sub's own 3440x1440 capture of the Wikelo Emporium REP page, 2026-09-06: the
 *  section header "BARTER & TRADE" came back as **"BARTER e TRADE"**, so it normalised to
 *  `BARTER E TRADE` and could never match the scope's `Barter & Trade` -> `BARTER AND TRADE`.
 *  The page refused `no-section` on every tick, which is a refusal the capture loop does not even
 *  forward — so it was silent as well as wrong.
 *
 *  Same family as `romanFix` and for the same reason it is safe: the vocabulary is CLOSED. Across
 *  all 304 scope display names, rank names and dataset givers on 12519617, **zero** have a
 *  standalone `E` token anywhere — so nothing real can be corrupted by turning one into `AND`.
 *  `rep-page.test.ts` asserts that against the shipped files rather than taking it on trust,
 *  exactly as the roman-numeral repair does.
 *
 *  ⚠️ Restricted to a MID-PHRASE token, which is the only position an ampersand occupies. It is
 *  belt-and-braces (the count is 0 either way) but it keeps the repair describing the thing it is
 *  actually repairing. */
function ampFix(toks: string[]): string[] {
  return toks.map((t, i) => (t === "E" && i > 0 && i < toks.length - 1 ? "AND" : t));
}

export function normRep(s: string): string {
  return ampFix(
    s
      .replace(/&/g, " and ")
      // The pipe survives the punctuation strip on purpose: it is one of the glyphs OCR returns
      // for a capital I, so romanFix has to still be able to see it. Anything left over after
      // that is dropped on the way out.
      .replace(/[^A-Za-z0-9|]+/g, " ")
      .trim()
      .split(" ")
      .filter(Boolean)
      .map(romanFix),
  )
    .join(" ")
    .replace(/\|/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// ── Where a card's progress bar is ────────────────────────────────────────────

/**
 * The box to hunt a rank card's progress bar in: the band immediately ABOVE the card's first
 * label line, anchored on that line's own OCR bbox so it travels with the text — UI scale and
 * resolution both stop mattering, the same reasoning as `glyphSearchBox`.
 *
 * Measured on the two 3440x1440 stills: label height 14-15px, bar sitting 15-20px above the
 * label top and running 169-175px wide. In text-heights that is ~1.3h above and ~12h long. The
 * band is generous vertically (0.3h..3.2h above) because the bar's exact offset is not worth
 * betting on, and the run-finder that reads it locates the bar's REAL extent inside this box
 * rather than trusting the width — so being too wide costs nothing and being too narrow would
 * silently truncate the fill measurement.
 *
 * `nextCardX` clamps the right edge so the box can never reach into the neighbouring card,
 * whose own bar would otherwise be read as this one's. Callers pass the next located card's
 * label x; with only one card in a row we fall back to 16h, which is comfortably inside the
 * 22.6h column pitch that was measured.
 */
export function barSearchBox(line: OcrLine, frameW: number, frameH: number, nextCardX?: number): Rect {
  const th = Math.max(6, line.h);
  const x = Math.round(line.x - th * 1.5);
  const y = Math.round(line.y - th * 3.2);
  const right = nextCardX !== undefined
    ? Math.min(Math.round(nextCardX - th * 1.5), Math.round(line.x + th * 16))
    : Math.round(line.x + th * 16);
  const h = Math.round(th * 2.9);
  const cx = Math.max(0, Math.min(x, frameW - 1));
  const cy = Math.max(0, Math.min(y, frameH - 1));
  return {
    x: cx,
    y: cy,
    w: Math.max(1, Math.min(right - cx, frameW - cx)),
    h: Math.max(1, Math.min(h, frameH - cy)),
  };
}

// ── Reading the page ──────────────────────────────────────────────────────────

/** The faction heading is the largest text on the page, by a wide margin: 39-40px against 27px
 *  for the next largest (the search box) on both measured 4.10 stills. Only the FALLBACK below
 *  still leans on that margin; see `findHeading` for why 5.0 broke it as the primary rule. */
const HEADING_MARGIN = 1.25;

/**
 * Find the faction heading, and the section header that belongs to it.
 *
 * 🔴 "THE TALLEST TEXT ON SCREEN" STOPPED BEING THE HEADING ON 5.0. Measured over Sub's eleven
 * 3440x1440 captures (2026-12-20), three of them failed on it:
 *   · the Bounty Hunters Guild crest OCRs as a 59px line, "Ci?D", against a 39px heading;
 *   · the section header's own icon is glued onto it ("I STANDING", 33px), which leaves a 39px
 *     heading short of a decisive margin;
 *   · a left-list icon on the Battaglia page OCRs as "O) 'keto" at 33px against a 40px heading.
 * The crest and the icons are drawn, not set in type, so OCR gives them whatever height it likes.
 *
 * 🔑 SO THE HEADING IS FOUND BY STRUCTURE, NOT SIZE: it is the tallest line that has a SECTION
 * HEADER (a scope display name we ship) beneath it, sharing its left edge and set smaller. That is
 * how the page is laid out on all eleven captures (left edges within 24px), and it is vocabulary
 * plus geometry rather than a pixel guess: a crest off to the left, or a list entry 600px away,
 * has no section header lined up under it. A section header is never itself taken as a heading,
 * so a page showing two sections cannot read its second one as the first one's faction.
 *
 * When no line has a section under it, the old size rule runs as a FALLBACK, so the refusals the
 * capture loop reports (`no-section` for a faction we know, `heading-not-decisive`) still come out
 * the way they did — they are how a page we could not finish reading gets named.
 */
function findHeading(
  lines: OcrLine[],
  isSection: (l: OcrLine) => boolean,
): { line: OcrLine; section: OcrLine | null; decisive: boolean } | null {
  const sorted = [...lines].filter((l) => l.text.trim().length >= 3).sort((a, b) => b.h - a.h);
  if (!sorted.length) return null;
  const sections = lines.filter(isSection).sort((a, b) => a.y - b.y);
  const anchored = sorted
    .filter((cand) => !isSection(cand))
    .map((cand) => ({
      line: cand,
      section: sections.find((s) =>
        s.y > cand.y + cand.h * 0.5
        && Math.abs(s.x - cand.x) <= s.h * 1.5
        && cand.h > s.h),
    }))
    .filter((a): a is { line: OcrLine; section: OcrLine } => !!a.section);
  if (anchored.length) {
    // Two headings of a size, each with a section under it, is not a page we can attribute
    // (a frame caught between two factions): refused, exactly as the size rule refused it.
    const a = anchored[0];
    const rival = anchored.find((o) => o !== a && Math.abs(o.line.y - a.line.y) > a.line.h * 0.8);
    return { line: a.line, section: a.section, decisive: !rival || a.line.h >= rival.line.h * HEADING_MARGIN };
  }
  const top = sorted[0];
  // The runner-up must be meaningfully smaller. Lines that are part of the SAME heading (a
  // wrapped faction name) sit at the same height, so compare against the tallest line that is
  // not on the heading's own row.
  const other = sorted.find((l) => l !== top && Math.abs(l.y - top.y) > top.h * 0.8);
  return { line: top, section: null, decisive: !other || top.h >= other.h * HEADING_MARGIN };
}

/**
 * The section-header key a line names, or null.
 *
 * 🔴 5.0 DRAWS AN ICON IN FRONT OF THE SECTION HEADER, AND OCR SOMETIMES READS IT AS A LETTER.
 * Measured: "I STANDING" (Headhunters, scrolled) and "I @REPSCOPE-SHIPCOMBAT-HEADHUNTERS-NAME"
 * (Headhunters, top); on other pages the same icon came back as a backslash, which the punctuation
 * strip already removes. So a single-character first token is also tried without it. Safe because
 * the vocabulary is closed: no shipped display name starts with a one-character word (asserted).
 *
 * ⚠️ That second capture is not an OCR fault. The game itself shows the UNRESOLVED localization key
 * as the Headhunters ship-combat section title, and our dataset carries the same unresolved key as
 * that scope's display name (`RepScope_ShipCombat_HeadHunters_Name`), so the two normalise to the
 * same words and the join holds. If CIG localizes it, the dataset extract picks the new string up.
 */
function sectionKey(text: string, byDisplay: Map<string, string[]>): string | null {
  const n = normRep(text);
  if (byDisplay.has(n)) return n;
  const toks = n.split(" ");
  if (toks.length > 1 && toks[0].length === 1) {
    const rest = toks.slice(1).join(" ");
    if (byDisplay.has(rest)) return rest;
  }
  return null;
}

/** Group OCR lines into card labels: runs of vertically consecutive lines sharing a left edge.
 *  A rank name wraps onto up to three lines ("PROBATIONARY" / "GUILD MEMBER"), and the reward
 *  text below it ("ADDITIONAL CONTRACTS") shares that left edge too — which is precisely why
 *  this does NOT try to decide where a name ends. It offers every prefix, and the LADDER picks. */
function stacksAt(lines: OcrLine[], startIdx: number, ordered: OcrLine[]): OcrLine[][] {
  const first = ordered[startIdx];
  const th = Math.max(6, first.h);
  const run = [first];
  for (let i = startIdx + 1; i < ordered.length; i++) {
    const l = ordered[i];
    if (Math.abs(l.x - first.x) > th * 1.2) continue;      // a different column
    const prev = run[run.length - 1];
    if (l.y <= prev.y) continue;
    if (l.y - prev.y > th * 2.6) break;                     // too far down to be the same block
    run.push(l);
    if (run.length >= 3) break;
  }
  return run.map((_, i) => run.slice(0, i + 1));
}

/**
 * 🔴 WHAT THE GAME CALLS A FACTION vs WHAT OUR DATASET CALLS ITS MISSION GIVER.
 *
 * The REP page's heading is the FACTION. `repWitnessed` is keyed by GIVER. Those are usually the
 * same string and occasionally are not, and when they are not the page is unreadable in a way no
 * amount of care in the reader can fix — the join simply has no edge.
 *
 * Keys are `normRep` form (what a heading normalises to); values are the dataset giver spelling to
 * attribute the scan to. Sub's call, 2026-09-06, taken over merging the givers outright: this
 * changes only where a SCAN writes, and leaves the tracker's separate mission tracks alone.
 *
 * 🔴 EVERY ENTRY IS A MEASUREMENT, NOT A GUESS, AND THERE IS NO PREFIX RULE HERE ON PURPOSE.
 * A "heading is a prefix of a giver" heuristic is the same shape as the substring matches that
 * have burned this repo repeatedly (`region A` matching `Regional`; `Atlas` matching
 * "GreyCAT LASer"). There are only TWO prefix pairs in the whole 12519617 dataset and both were
 * inspected by hand, so an explicit table costs nothing and cannot over-reach. `rep-page.test.ts`
 * asserts the pair count against the shipped dataset, so a patch that introduces a third one
 * fails loudly instead of being silently mishandled.
 *
 * ⚠️ An alias OVERRIDES a heading that would otherwise resolve — "COVALEX" is itself a dataset
 * giver, it is simply the wrong one — so the target must exist or the alias silently does nothing.
 * Asserted.
 */
export const REP_HEADING_ALIASES: Record<string, string> = {
  // Measured from Sub's own live sidecar.log, 2026-09-06:
  //   refused: no-scope (heading "COVALEX" / section "HAULING" -> giver "Covalex")
  //            [no candidate ladders were even considered (the giver awards none of them)]
  // The dataset splits Covalex in two: `Covalex` (35 missions, Courier only) and
  // `Covalex Independent Contractors` (925 missions, Hauling + Standing + Courier). The game shows
  // ONE faction. The big one is also the key his 8,950 Hauling rep is already stored under, so
  // attributing the scan there is what makes the re-baseline land where the tracker reads it.
  // ⚠️ Deliberately NOT aliasing Civilian Defense Force / CIVILIAN DEFENSE FORCE INITIATIVE, the
  // other prefix pair: both award Emergency, the heading already resolves, and it scans fine today.
  "COVALEX": "Covalex Independent Contractors",
  // Measured from Sub's own 3440x1440 capture of the page, 2026-09-06: the heading really is
  // "WIKELO EMPORIUM" and the section resolves to the `Wikelo` scope 3/3 ranks — but the dataset
  // giver is spelled plain `Wikelo`, which is where his 20 rep is stored.
  // 🔑 Note this alias runs the OPPOSITE way to Covalex's: there the heading is a PREFIX of the
  // canonical giver, here it is the giver plus a suffix. That asymmetry is the argument for an
  // explicit table rather than the prefix rule that was considered — a prefix rule would not have
  // caught this one at all.
  "WIKELO EMPORIUM": "Wikelo",
};

/**
 * Read a REP page out of a full-frame OCR result.
 *
 * `scopes` is `data/rep-scopes.json`'s `scopes` map. `giverScopes`, when supplied, maps a
 * dataset giver spelling to the scope keys that giver's missions actually award — the third
 * and strongest join. Supplying it is what separates the ladders that are character-identical
 * (`Courier` vs `Courier_TransportGuild`, `Security` vs `Security_MercenaryGuild`, and the four
 * `Mercenary` scopes); without it those pages resolve to `scope-ambiguous` and are refused.
 */
export function readRepPage(
  ocr: OcrResult,
  scopes: RepScopes,
  giverScopes?: Record<string, string[]>,
): RepLayoutResult {
  const tried: { scope: string; matched: number; of: number }[] = [];

  // The section header names a scope we ship. Vocabulary, not geometry — and built first, because
  // finding the heading now depends on it (see `findHeading`).
  const byDisplay = new Map<string, string[]>();
  for (const [key, s] of Object.entries(scopes)) {
    if (!s.displayName) continue;
    const k = normRep(s.displayName);
    if (!k) continue;
    const arr = byDisplay.get(k);
    if (arr) arr.push(key); else byDisplay.set(k, [key]);
  }

  const head = findHeading(ocr.lines, (l) => sectionKey(l.text, byDisplay) !== null);
  if (!head) return { layout: null, refusal: "no-heading", tried };
  if (!head.decisive) return { layout: null, refusal: "heading-not-decisive", tried };

  const factionRaw = head.line.text.trim();
  const factionKey = normRep(factionRaw);

  // Which givers could this heading be? Case-insensitive, because the game sets the page in
  // capitals — which also collapses the dataset's two spellings of Citizens f/For Prosperity.
  // An alias is consulted FIRST and wins outright — see REP_HEADING_ALIASES. It only applies when
  // its target is really in the map, so a stale entry degrades to the ordinary match rather than
  // resolving the page to a giver that no longer exists.
  const alias = REP_HEADING_ALIASES[factionKey];
  const giverMatches = !giverScopes
    ? []
    : alias && giverScopes[alias]
      ? [alias]
      : Object.keys(giverScopes).filter((g) => normRep(g) === factionKey);
  const giver = giverMatches.length === 1 ? giverMatches[0] : null;
  const giverScopeSet = giver ? new Set(giverScopes![giver]) : null;

  // Everything below the heading is the page's body. The left panel's faction list sits above
  // and to the left, and the bottom nav sits below the cards; both are excluded by the ladder
  // match rather than by a y-cutoff, because a cutoff is a pixel guess and this is not.
  const below = ocr.lines
    .filter((l) => l.y > head.line.y + head.line.h * 0.5 && l.x > head.line.x - head.line.h)
    .sort((a, b) => a.y - b.y || a.x - b.x);

  const sectionLine = head.section;
  if (!sectionLine) return { layout: null, refusal: "no-section", tried, factionRaw, giver };
  const sectionRaw = sectionLine.text.trim();

  // The standing word is whatever sits between the heading and the section header on the
  // heading's own left edge. Diagnostics only — it is not a rank on any ladder (see
  // `RepLayout.standingRaw`), and conflating it with one is the two-standings-at-once bug the
  // widget already had once.
  const standing = below.find(
    (l) => l.y < sectionLine.y && Math.abs(l.x - head.line.x) <= head.line.h * 0.6,
  );

  const cardLines = below.filter((l) => l.y > sectionLine.y + sectionLine.h * 0.5);

  // Score every candidate ladder by how much of it is actually on screen, in order.
  let best: { key: string; cards: RepCardBox[] } | null = null;
  let bestMatched = -1;
  let bestTied = false;
  for (const key of byDisplay.get(sectionKey(sectionRaw, byDisplay)!)!) {
    if (giverScopeSet && !giverScopeSet.has(key)) continue;   // this giver never awards it
    const ranks = [...scopes[key].ranks].sort((a, b) => a.minRep - b.minRep);
    const found = locateLadder(ranks, cardLines, ocr);
    tried.push({ scope: key, matched: found.length, of: ranks.length });
    if (found.length > bestMatched) { bestMatched = found.length; best = { key, cards: found }; bestTied = false; }
    else if (found.length === bestMatched && found.length > 0) bestTied = true;
  }
  if (!best || bestMatched === 0) return { layout: null, refusal: "no-scope", tried, factionRaw, sectionRaw, giver };
  if (bestTied) return { layout: null, refusal: "scope-ambiguous", tried, factionRaw, sectionRaw, giver };

  // 🔴 THE WHOLE LADDER DOES NOT HAVE TO BE ON SCREEN — AN UNBROKEN RUN OF IT DOES.
  //
  // This used to demand every rank at once, and that is a layout assumption, not a safety rule.
  // It held on Sub's 3440x1440 screen (four cards a row, two rows, so a seven-rank Standing
  // ladder fits). On a smaller screen the same page needs scrolling, the top row leaves as the
  // bottom one arrives, and all seven are NEVER in view together — so a standing-only faction
  // (Adagio Holdings, Bit Zeros: their only ladder is the 7-rank FactionReputation) asked the
  // player to scroll forever and never saved. Reported by a viewer, 2026-11-08.
  //
  // 🔑 What a partial ladder actually risks is the player's rank being OFF SCREEN, and that is
  // decided by the BARS, not here: `repRankFromBars` refuses unless the green run ends on a
  // visible grey card (and starts inside the window, or at its bottom edge). Every card index is
  // assigned by matching its NAME against the ladder, never by its position on screen, so a
  // window does not shift anyone's index.
  //
  // 🔑 A HOLE IS NOT A REASON TO REFUSE — THE LONGEST UNBROKEN RUN IS READ AS THE WINDOW. This
  // used to refuse any page where OCR missed a card mid-ladder. On 5.0 that refused a page Sub was
  // looking at: on the scrolled Headhunters capture OCR dropped the "JR." off Jr. Contractor
  // (2026-12-20). Reading ranks 2-6 as the window is the same as if ranks 0-1 had been scrolled
  // off, and that case is already safe: the bars decide, and they refuse whenever the rank could
  // lie outside what is read. What is still refused is a window of one card (too little to have
  // picked a ladder on) and two equally long runs (nothing says which one to read).
  const runs: RepCardBox[][] = [];
  for (const c of best.cards) {
    const run = runs[runs.length - 1];
    if (run && c.rank === run[run.length - 1].rank + 1) run.push(c); else runs.push([c]);
  }
  const longest = Math.max(...runs.map((r) => r.length));
  const window = runs.filter((r) => r.length === longest);
  if (longest < 2 || window.length !== 1) {
    return { layout: null, refusal: "cards-incomplete", tried, factionRaw, sectionRaw, giver };
  }

  return {
    layout: {
      factionRaw,
      standingRaw: standing ? standing.text.trim() : null,
      sectionRaw,
      scope: best.key,
      giver,
      cards: window[0],
    },
    refusal: null,
    tried,
  };
}

/**
 * Place a card whose trailing NUMERAL OCR dropped, by elimination.
 *
 * 🔴 MEASURED ON TWO OF SUB'S ELEVEN 5.0 CAPTURES (2026-12-20), and both times it was the card that
 * mattered: Battaglia's "Prestige 1" came back as "PRESTIGE" (and that was the rank he held), and
 * Headhunters' "Rank IV" as "RANK". A lone short token at the end of a line is what Windows OCR
 * loses. Without this the current rank sits in a hole and the page is refused.
 *
 * 🔑 IT IS ELIMINATION, NOT FUZZY MATCHING, and every condition is there to keep it that way:
 *   · the rank's name must end in a numeral (digits or roman), the only thing seen dropped;
 *   · every OTHER rank sharing that stem must already be placed exactly, so exactly one is missing;
 *   · exactly one unused line must read as the bare stem;
 *   · that line must sit between its placed neighbours in reading order (row, then left to right).
 * Any doubt leaves the card unplaced, which is the hole the window rule already handles safely.
 */
function recoverDroppedNumeral(
  ranks: { minRep: number; name: string }[],
  cardLines: OcrLine[],
  used: Set<OcrLine>,
  hits: { rank: number; name: string; first: OcrLine; label: Rect }[],
): void {
  const placed = new Set(hits.map((h) => h.rank));
  const split = (name: string) => {
    const toks = normRep(name).split(" ");
    const last = toks[toks.length - 1];
    return toks.length > 1 && /^([IVX]+|\d+)$/.test(last) ? toks.slice(0, -1).join(" ") : null;
  };
  // a reads before b: on an earlier row, or on the same row and further left.
  const before = (a: OcrLine, b: OcrLine) =>
    b.y - a.y > a.h * 1.5 || (Math.abs(b.y - a.y) <= a.h * 1.5 && a.x < b.x);
  for (let r = 0; r < ranks.length; r++) {
    if (placed.has(r)) continue;
    const stem = split(ranks[r].name);
    if (!stem) continue;
    const missing = ranks.filter((k, i) => split(k.name) === stem && !placed.has(i));
    if (missing.length !== 1) continue;
    const cands = cardLines.filter((l) => !used.has(l) && normRep(l.text) === stem);
    if (cands.length !== 1) continue;
    const line = cands[0];
    const prev = hits.filter((h) => h.rank < r).sort((a, b) => b.rank - a.rank)[0];
    const next = hits.filter((h) => h.rank > r).sort((a, b) => a.rank - b.rank)[0];
    if (prev && !before(prev.first, line)) continue;
    if (next && !before(line, next.first)) continue;
    used.add(line);
    hits.push({ rank: r, name: ranks[r].name, first: line, label: { x: line.x, y: line.y, w: line.w, h: line.h } });
  }
  hits.sort((a, b) => a.rank - b.rank);
}

/** Find each of a ladder's ranks among the card lines, in ladder order. A rank may wrap over up
 *  to three OCR lines; the accumulated text has to equal the rank name exactly once normalised,
 *  so the reward text below a card can never be absorbed into its name. */
function locateLadder(
  ranks: { minRep: number; name: string }[],
  cardLines: OcrLine[],
  ocr: OcrResult,
): RepCardBox[] {
  const hits: { rank: number; name: string; first: OcrLine; label: Rect }[] = [];
  const used = new Set<OcrLine>();

  for (let r = 0; r < ranks.length; r++) {
    const want = normRep(ranks[r].name);
    let hit: { first: OcrLine; label: Rect } | null = null;
    for (let i = 0; i < cardLines.length && !hit; i++) {
      if (used.has(cardLines[i])) continue;
      for (const stack of stacksAt(cardLines, i, cardLines)) {
        if (stack.some((l) => used.has(l))) continue;
        if (normRep(stack.map((l) => l.text).join(" ")) !== want) continue;
        const x = Math.min(...stack.map((l) => l.x));
        const y = Math.min(...stack.map((l) => l.y));
        const x2 = Math.max(...stack.map((l) => l.x + l.w));
        const y2 = Math.max(...stack.map((l) => l.y + l.h));
        stack.forEach((l) => used.add(l));
        hit = { first: stack[0], label: { x, y, w: x2 - x, h: y2 - y } };
        break;
      }
    }
    if (hit) hits.push({ rank: r, name: ranks[r].name, ...hit });
  }

  recoverDroppedNumeral(ranks, cardLines, used, hits);

  // Clamp each bar box against the next card to the RIGHT on the same row, so one card's box
  // can never reach into its neighbour's bar. Derived from the cards we found rather than from
  // a column pitch we assumed.
  return hits.map((h) => {
    const rowMates = hits
      .filter((o) => o !== h && Math.abs(o.first.y - h.first.y) < h.first.h * 1.5 && o.first.x > h.first.x)
      .sort((a, b) => a.first.x - b.first.x);
    return {
      rank: h.rank,
      name: h.name,
      label: h.label,
      bar: barSearchBox(h.first, ocr.w, ocr.h, rowMates.length ? rowMates[0].first.x : undefined),
    };
  });
}

// ── Turning bar readings into a rank ──────────────────────────────────────────

/** What reading one card's bar box yielded. Produced wherever the bitmap is — `capture.cjs` in
 *  the app, the probe tool offline — never here. */
export interface RepBarRead {
  rank: number;
  /** The bar was found at all. A card whose bar could not be located is not the same as a card
   *  whose bar is empty, and the difference decides between a rank and a refusal. */
  found: boolean;
  /** True when this bar is the bright "reached" green rather than the grey locked track.
   *  Measured separation on the stills: peak luminance 216-218 green against 83-94 grey, over a
   *  card fill of 61-72. The test is made RELATIVE to the card's own fill by the reader, so it
   *  is not a fixed colour band — the mining glyph's lesson. */
  reached: boolean;
  /** Fraction of the bar that is lit, 0..1. Display only — see `repRankFromBars`. */
  fill: number;
}

export type RepRankRefusal =
  | "bars-unreadable"     // one or more cards' bars could not be found
  | "no-rank-reached"     // nothing is green: the page is not showing this player's progress
  | "rank-not-contiguous" // green cards are not one unbroken run — not a ladder state
  | "cards-incomplete";   // only part of the ladder is visible and the rank could be off screen

export interface RepRankResult {
  rank: number | null;
  /** The lit fraction of the current rank's own bar. Shown to the player, never stored. */
  progress: number | null;
  refusal: RepRankRefusal | null;
}

/**
 * Which rank is the player at, given every card's bar?
 *
 * The rule, measured on both stills: **the current rank is the highest-index card whose bar is
 * green.** Cards below it are green and full; cards above it are grey. Index 0 (`Not Eligible`)
 * is grey even for a player well past it, because it is the below-zero state rather than an
 * achievement — so the green run legitimately starts at 1, and this must not be read as a gap.
 *
 * 🔴 THE FILL FRACTION IS NOT CONVERTED INTO A REPUTATION NUMBER, and it would be easy and
 * wrong to do so. The bar is uncalibrated: nothing tells us it is linear across a rank's span,
 * or whether it clamps, and the two spans it was measured over (0->1 and 1->3000) are four
 * orders of magnitude apart. What the page states honestly is a RANK; the number that follows
 * is that rank's own floor, which is already exactly the quantity `giverTrack()` reconciles as
 * `rankFloor`. Interpolating would turn an observed fact into an estimate while looking like an
 * improvement.
 *
 * 🔴 `ladderLength` IS REQUIRED, because the cards may be only a WINDOW onto the ladder (a page
 * that needs scrolling — see `readRepPage`). A window is safe exactly when the player's rank is
 * strictly inside it, and that is provable from what IS on screen:
 *   · the top of the ladder is off screen → the highest visible card must be GREY. Then the green
 *     run ends below it, and every rank above it, seen or not, is grey too.
 *   · the bottom is off screen → a visible card must be GREEN. Then the rank is at or above the
 *     window's bottom and the unseen ranks below it are all behind the player.
 * Anything else could put the player's rank off screen, and since a scan OVERWRITES the stored
 * standing that is refused, not guessed. Pass `undefined` only when the scope is unknown; the
 * cards are then taken as the whole ladder, which is the pre-window contract.
 */
export function repRankFromBars(bars: RepBarRead[], ladderLength: number | undefined): RepRankResult {
  if (!bars.length || bars.some((b) => !b.found)) {
    return { rank: null, progress: null, refusal: "bars-unreadable" };
  }
  const seen = bars.map((b) => b.rank).sort((a, b) => a - b);
  for (let i = 1; i < seen.length; i++) {
    // A hole in the window. `readRepPage` never produces one; refuse rather than trust a caller.
    if (seen[i] !== seen[i - 1] + 1) return { rank: null, progress: null, refusal: "cards-incomplete" };
  }
  const lo = seen[0];
  const hi = seen[seen.length - 1];
  const top = (ladderLength ?? hi + 1) - 1;
  const green = bars.filter((b) => b.reached).map((b) => b.rank).sort((a, b) => a - b);
  if (!green.length) {
    // With the bottom of the ladder off screen, "nothing green" means the rank is below the window.
    return { rank: null, progress: null, refusal: lo > 0 ? "cards-incomplete" : "no-rank-reached" };
  }
  for (let i = 1; i < green.length; i++) {
    if (green[i] !== green[i - 1] + 1) {
      return { rank: null, progress: null, refusal: "rank-not-contiguous" };
    }
  }
  const rank = green[green.length - 1];
  // Green right up to the last visible card, with more ladder above it: the rank may be off screen.
  if (rank === hi && hi < top) return { rank: null, progress: null, refusal: "cards-incomplete" };
  return { rank, progress: bars.find((b) => b.rank === rank)?.fill ?? null, refusal: null };
}

/** The reputation floor a scanned rank puts under the player: that rank's own `minRep`.
 *  Negative floors (`Not Eligible` ships at -1000, and -320000 for Emergency) are clamped to 0
 *  — they are the game's way of saying "locked", not a debt, and letting one through would
 *  drag a witnessed total DOWN below zero on a re-baseline. */
export function repFloorForRank(scope: RepScope, rank: number): number | null {
  const ranks = [...scope.ranks].sort((a, b) => a.minRep - b.minRep);
  const r = ranks[rank];
  if (!r) return null;
  return Math.max(0, r.minRep);
}
