// The contract advisor: title parsing, the two effort regimes, and the claims this module
// makes about the shipped datasets.
//
//   npx tsx src/hauling-advisor.test.ts
//
// 🔑 The second half runs against data/blueprints.latest.json + data/hauling-orders.json for
// real. That is deliberate: every headline in hauling-advisor.ts's doc comment is a measurement,
// and a measurement nobody re-checks is a rumour. If CIG reshuffles the rep table these tests
// fail loudly instead of the widget quietly giving bad advice.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  HAULING_LADDER,
  buildContracts,
  climbToNextRung,
  handlingEffort,
  isStub,
  parseBoardTitle,
  parseRouteShape,
  rankContracts,
  regimeFor,
  rungAt,
  type AdvisorContract,
  type AdvisorMission,
} from "./hauling-advisor.js";

let failures = 0;
const check = (name: string, ok: boolean, extra = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "  ok  " : "FAIL  "}${name}${extra ? "  — " + extra : ""}`);
};

// ── Titles ────────────────────────────────────────────────────────────────────────────────
console.log("\n── board titles ──");
const t1 = parseBoardTitle("Experienced Rank - Direct Medium Cargo Haul");
check("rank, size and Direct all come out", t1.rank === "Experienced" && t1.size === "Medium" && t1.direct);
const t2 = parseBoardTitle("Junior Rank - Small Cargo Haul");
check("no Direct means multi-drop", t2.rank === "Junior" && t2.size === "Small" && !t2.direct);
const t3 = parseBoardTitle("Rookie Rank - Direct Extra Small Cargo Haul");
check("Extra Small beats Small to the match", t3.size === "Extra Small", String(t3.size));
const t4 = parseBoardTitle("Opportunity for Independent Cargo Hauler");
check("an off-pattern promo yields nulls, not guesses", t4.rank === null && t4.size === null);
check("empty title is safe", parseBoardTitle("").rank === null);

// ── Route shape ───────────────────────────────────────────────────────────────────────────
console.log("\n── route shape ──");
const s1 = parseRouteShape("HaulCargo_SingleToMulti4_Processed_Stims_Stanton1_SmallGrade");
check("SingleToMulti4 is 1 pickup, 4 drops", s1.pickups === 1 && s1.dropoffs === 4);
const s2 = parseRouteShape("HaulCargo_Multi3ToSingle_Waste_Scrap_Stanton2");
check("Multi3ToSingle is 3 pickups, 1 drop", s2.pickups === 3 && s2.dropoffs === 1);
const s3 = parseRouteShape("HaulCargo_AToB_Gas_Hydrogen_CrossStanton");
check("AToB is 1 and 1", s3.pickups === 1 && s3.dropoffs === 1);
// 🔑 The reason shape is read from the key and not from orders.length.
const s4 = parseRouteShape("HaulCargo_SingleToMulti2_Processed_ProcessedFood_Stanton3_SmallGrade", 4);
check("4 orders across 2 drops is still 2 drops", s4.dropoffs === 2, `got ${s4.dropoffs}`);
const s5 = parseRouteShape("HaulCargo_SingleToMulti_Bulk_Mixed", 3);
check("an unnumbered shape falls back to the order count", s5.dropoffs === 3);
// 5.0: the Transport Guild's keys carry a prefix before the token and spell the shape `1to3`.
const s6 = parseRouteShape("CB_ITG_Covalex_G_HaulCargo_1to3_AidConstruction_Reverse_Bulk", 3);
check("5.0 `1to3` behind a prefix is 1 pickup, 3 drops", s6.pickups === 1 && s6.dropoffs === 3, `${s6.pickups}->${s6.dropoffs}`);
const s7 = parseRouteShape("CB_ITG_Covalex_G_HaulCargo_3to1_AidConstruction_Bulk", 3);
check("5.0 `3to1` is 3 pickups, 1 drop", s7.pickups === 3 && s7.dropoffs === 1, `${s7.pickups}->${s7.dropoffs}`);
const s8 = parseRouteShape("ITG_Covalex_S_HaulCargo_AToB_Nyx_MassResource_Bulk", 2);
check("AToB behind a prefix is still 1 and 1", s8.pickups === 1 && s8.dropoffs === 1);
const s9 = parseRouteShape("ITG_Covalex_S_HaulCargo__Nyx_Small_Medical_Intro", 2);
check("an empty shape segment (the renamed intro) reads as 1 and 1", s9.pickups === 1 && s9.dropoffs === 1);

// ── The ladder ────────────────────────────────────────────────────────────────────────────
console.log("\n── the ladder ──");
check("a fresh account is Trainee", rungAt(0).current.name === "Trainee" && rungAt(0).next?.name === "Rookie");
check("499 rep is still Rookie", rungAt(499).current.name === "Rookie");
check("500 rep is Junior", rungAt(500).current.name === "Junior");
check("Master is the top rung", rungAt(999_999).current.name === "Master" && rungAt(999_999).next === null);
check("the ladder ascends", HAULING_LADDER.every((r, i) => i === 0 || r.minRep > HAULING_LADDER[i - 1].minRep));
{
  // 🔴 The copy must BE the shipped scope. It sat on 4.9 numbers through the 5.0 dataset update
  // (Member 5250 against the game's 950) because nothing compared the two.
  const shipped = (JSON.parse(readFileSync("data/rep-scopes.json", "utf8")).scopes.Hauling.ranks as
    { minRep: number; name: string }[])
    .filter((r) => r.name !== "Not Eligible")
    .sort((a, b) => a.minRep - b.minRep)
    .map((r) => `${r.name}:${r.minRep}`).join(" ");
  const ours = HAULING_LADDER.map((r) => `${r.name}:${r.minRep}`).join(" ");
  check("HAULING_LADDER is the shipped Hauling scope, rung for rung", ours === shipped,
    `[ours ${ours} | shipped ${shipped}]`);
}

// ── Effort, and the regime split ──────────────────────────────────────────────────────────
console.log("\n── effort ──");
const mk = (over: Partial<AdvisorContract> = {}): AdvisorContract => ({
  key: "HaulCargo_AToB_Test", title: "Junior Rank - Direct Small Cargo Haul", giver: "Covalex",
  missionType: "Hauling - Planetary", rank: "Junior", size: "Small",
  shape: { pickups: 1, dropoffs: 1, raw: "AToB" },
  rep: 500, payout: 50_000, scuLo: 32, scuHi: 32,
  boxesAtScuLo: 8, boxesAtScuHi: 8, boxesMax: 8, maxContainerScu: 4,
  ...over,
});

check("an unknown ship is manual", regimeFor(null) === "manual" && regimeFor("AEGS_Vulture") === "manual");
check("a Hull C auto-loads", regimeFor("MISC_Hull_C") === "auto");

const manual = handlingEffort(mk(), "manual");
check("manual cost is the box count and no seconds", manual.cost === 8 && manual.seconds === null);

// 32 SCU @ cap 4 = eight 4-boxes = 8 * 5s = 40s each way, plus 2 stops * 120s base.
const auto = handlingEffort(mk(), "auto");
check("auto = per-stop base + both directions of box time", auto.seconds === 2 * 120 + 2 * 40, String(auto.seconds));

// 🔑 The flat base is charged PER STOP, which is what makes multi-drop expensive under auto-load.
const auto4 = handlingEffort(mk({ shape: { pickups: 1, dropoffs: 4, raw: "SingleToMulti4" } }), "auto");
check("a 4-drop run pays the base five times", auto4.seconds === 5 * 120 + 2 * 40, String(auto4.seconds));
check("...while the manual cost is unchanged by stop count", handlingEffort(mk({ shape: { pickups: 1, dropoffs: 4, raw: "SingleToMulti4" } }), "manual").cost === manual.cost);

// Same SCU, bigger boxes: auto gets cheaper (fewer, cheaper-per-SCU boxes), manual gets cheaper
// too (fewer boxes) — the regimes only diverge once stop count enters.
const big = mk({ maxContainerScu: 32, boxesAtScuLo: 1, boxesAtScuHi: 1, boxesMax: 1, scuHi: 32 });
check("a 32 SCU box beats eight 4s under auto", handlingEffort(big, "auto").seconds! < auto.seconds!);

// ⚠️ Greedy partitioning is not monotone, so effort must price the WORST end, not the high end.
const jagged = mk({ scuLo: 7, scuHi: 8, boxesAtScuLo: 3, boxesAtScuHi: 2, boxesMax: 3, maxContainerScu: 4 });
check("effort uses the worse end when fewer SCU means more boxes", handlingEffort(jagged, "manual").boxes === 3);

// ── Ranking ───────────────────────────────────────────────────────────────────────────────
console.log("\n── ranking ──");
const pool: AdvisorContract[] = [
  mk({ key: "A_rookie", rank: "Rookie", rep: 50, payout: 50_000 }),
  mk({ key: "B_master", rank: "Master", rep: 8000, payout: 300_000 }),
  mk({ key: "C_junior", rank: "Junior", rep: 500, payout: 60_000 }),
];
const asJunior = rankContracts(pool, { rep: 500, goal: "rep" });   // a 5.0 Junior
check("the locked Master contract sorts last", asJunior[asJunior.length - 1].contract.key === "B_master");
check("...and is flagged, not hidden", asJunior.find((r) => r.contract.key === "B_master")!.locked);
check("the best unlocked contract leads", asJunior[0].contract.key === "C_junior");
check("dropping locked rows works", rankContracts(pool, { rep: 500, includeLocked: false }).length === 2);
check("no standing given means nothing is locked", rankContracts(pool, {}).every((r) => !r.locked));

const byMoney = rankContracts([mk({ key: "cheap", rep: 8000, payout: 1000 }), mk({ key: "rich", rep: 1, payout: 900_000 })], { goal: "money" });
check("the money goal reorders", byMoney[0].contract.key === "rich");

// Ties break toward the shorter run.
const tie = rankContracts([
  mk({ key: "long", rep: 500, shape: { pickups: 1, dropoffs: 4, raw: "SingleToMulti4" } }),
  mk({ key: "short", rep: 500, shape: { pickups: 1, dropoffs: 1, raw: "AToB" } }),
], { goal: "rep" });
check("equal rates break toward fewer stops", tie[0].contract.key === "short");

check("mission type filters", rankContracts(pool, { missionType: "Hauling - Stellar" }).length === 0);

// ── Climb ─────────────────────────────────────────────────────────────────────────────────
console.log("\n── climb to the next rung ──");
// 5.0 ladder: Junior opens at 500, Member at 950.
const climb = climbToNextRung(mk({ rep: 50 }), 500, "manual");
check("Junior->Member needs 450 rep", climb.repNeeded === 450 && climb.to?.name === "Member");
check("...which is 9 runs at 50 a go", climb.runs === 9);
check("manual reports boxes, never seconds", climb.boxes === 72 && climb.seconds === null);
const climbAuto = climbToNextRung(mk({ rep: 50 }), 500, "auto");
check("auto reports seconds too", climbAuto.seconds === 9 * (2 * 120 + 2 * 40));
check("a zero-rep contract climbs nothing", climbToNextRung(mk({ rep: 0 }), 500, "auto").runs === null);
check("at the top there is nowhere to climb", climbToNextRung(mk(), 999_999, "auto").to === null);

// ══ Against the shipped datasets ══════════════════════════════════════════════════════════
console.log("\n── the shipped data ──");
const dataDir = join(import.meta.dirname, "..", "data");
const missions = JSON.parse(readFileSync(join(dataDir, "blueprints.latest.json"), "utf8"))
  .missions as Record<string, AdvisorMission>;
const orders = JSON.parse(readFileSync(join(dataDir, "hauling-orders.json"), "utf8"))
  .contracts as Record<string, { orders?: { maxContainerSize?: number; minScu?: number; maxScu?: number }[] }>;

const allHaul = Object.keys(missions).filter((k) => k.startsWith("HaulCargo"));
// 5.0.0-LIVE.13468618: 853 -> 852. HaulCargo_AToB_Nyx_Small_Medical_Intro was RENAMED to
// ITG_Covalex_S_HaulCargo__Nyx_Small_Medical_Intro, which this prefix no longer matches; no other
// HaulCargo key moved. It was a real contract, so the survivors go 441 -> 440 for the same reason.
check("852 HaulCargo keys (853 before 5.0)", allHaul.length === 852, String(allHaul.length));

const stubs = allHaul.filter((k) => isStub(missions[k], orders[k]?.orders ?? []));
check("412 of them are generator stubs", stubs.length === 412, String(stubs.length));
check("...and every literal TEMPLATE key is among them",
  allHaul.filter((k) => /TEMPLATE/i.test(k)).every((k) => isStub(missions[k], orders[k]?.orders ?? [])));
// ⚠️ Each signal alone misclassifies a real contract — this is why isStub needs both.
check("a capped contract with no generatorClass is NOT a stub",
  !isStub(missions["HaulCargo_AToB_RefinedOre_Laranite_Stanton1"], orders["HaulCargo_AToB_RefinedOre_Laranite_Stanton1"]?.orders ?? []));

const real = buildContracts(missions, orders);
// 440 classic (`HaulCargo_` prefix) survivors, PLUS what the token + employer rule admits since
// 2026-12-20 (isHaulContract). Reconciled by KEY, not just by count, so a swap cannot hide.
const classicReal = real.filter((c) => c.key.startsWith("HaulCargo"));
check("440 classic contracts survive (441 before 5.0)", classicReal.length === 440, String(classicReal.length));
const added = real.filter((c) => !c.key.startsWith("HaulCargo")).map((c) => c.key).sort();
check("21 more come in by the HaulCargo token: 461 in all", real.length === 461 && added.length === 21,
  `${real.length} rows, ${added.length} added`);
// 5.0's Transport Guild hauls, which the prefix filter silently dropped (finding d).
const cbHauls = added.filter((k) => k.startsWith("CB_ITG_"));
check("all 12 Covalex career-board hauls (`*_CareerBoard`) are in", cbHauls.length === 12
  && cbHauls.every((k) => missions[k].generatorClass === "Covalex_CareerBoard"), cbHauls.join(","));
const itg = added.filter((k) => k.startsWith("ITG_"));
check("all 7 renamed `ITG_Covalex_S_HaulCargo_...` keys are in", itg.length === 7
  && itg.every((k) => k.startsWith("ITG_Covalex_S_HaulCargo_")), itg.join(","));
check("...including the renamed intro haul that used to be HaulCargo_AToB_Nyx_Small_Medical_Intro",
  itg.includes("ITG_Covalex_S_HaulCargo__Nyx_Small_Medical_Intro"));
// The other two: event hauls posted by a hauling employer (Ling). Real hauls, kept on purpose.
const rest = added.filter((k) => !k.startsWith("CB_ITG_") && !k.startsWith("ITG_"));
check("the remaining 2 are Ling's RSI Discovery Month hauls",
  rest.length === 2 && rest.every((k) => k.startsWith("Iasi_") && missions[k].giver === "Ling Family Hauling"), rest.join(","));
// What the token alone would have let in, and why it does not.
const realKeys = new Set(real.map((c) => c.key));
const fights = Object.keys(missions).filter((k) => /^(Foxwell|HH)_.*_HaulCargo_/.test(k));
check("Foxwell / Headhunters cargo RECOVERIES stay out (employers who never post a plain haul)",
  fights.length >= 3 && fights.every((k) => !realKeys.has(k)), fights.join(","));
const parcels = Object.keys(missions).filter((k) => /^(CB_)?ITG_.*HaulCargo_.*SmallBits/.test(k));
check("Ling's SmallBits parcel runs stay out (mission items, no SCU to price)",
  parcels.length === 7 && parcels.every((k) => !realKeys.has(k)), `${parcels.length}`);

// 🔑 THE HEADLINE. Within the three CORE families, rep is a pure function of the rank tier: not
// a median, the only value in the set. Interstellar is excluded and tested separately below.
// The tier rule is about the CLASSIC board's titled ladder; the 5.0 career-board rows carry no rank
// word and (in the dataset) no rep, so they are measured separately above.
const core = classicReal.filter((c) => c.missionType !== "Hauling - Interstellar");
const REP_BY_RANK: Record<string, number> = {
  Rookie: 50, Junior: 500, Member: 1000, Experienced: 2000, Senior: 4000, Master: 8000,
};
for (const [rank, expected] of Object.entries(REP_BY_RANK)) {
  const rs = core.filter((c) => c.rank === rank);
  const off = rs.filter((c) => c.rep !== expected);
  check(`core: every ${rank} contract awards exactly ${expected} rep (n=${rs.length})`,
    rs.length > 0 && off.length === 0,
    off.length ? `${off.length} outliers, e.g. ${off[0].key}=${off[0].rep}` : "");
}

// ⚠️ Interstellar is the one family that breaks the tier rule, and only at the two ends.
const inter = classicReal.filter((c) => c.missionType === "Hauling - Interstellar");
check("Interstellar exists and is small", inter.length === 48, String(inter.length));
for (const rank of ["Junior", "Member", "Experienced", "Senior"] as const) {
  const rs = inter.filter((c) => c.rank === rank);
  check(`Interstellar ${rank} still matches core (n=${rs.length})`, rs.every((c) => c.rep === REP_BY_RANK[rank]));
}
const interMaster = inter.filter((c) => c.rank === "Master");
check("Interstellar Master pays almost no rep — money contracts, rep switched off",
  interMaster.length > 0 && interMaster.every((c) => c.rep <= 200),
  `reps: ${[...new Set(interMaster.map((c) => c.rep))].join(",")}`);

// ⚠️ The claim that reverses the brief: route shape is not the discriminator once rank is fixed.
const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const repPerBox = (cs: AdvisorContract[]) => median(cs.map((c) => c.rep / Math.max(1, c.boxesMax)));
for (const [rank, size] of [["Junior", "Small"], ["Rookie", "Small"], ["Experienced", "Medium"]] as const) {
  const cell = core.filter((c) => c.rank === rank && c.size === size);
  const direct = cell.filter((c) => c.shape.dropoffs === 1 && c.shape.pickups === 1);
  const multi = cell.filter((c) => c.shape.dropoffs > 1 || c.shape.pickups > 1);
  const ratio = repPerBox(multi) / Math.max(0.001, repPerBox(direct));
  check(`${rank}/${size}: shape moves rep/box under 2x (n=${cell.length})`,
    direct.length > 0 && multi.length > 0 && ratio < 2 && ratio > 0.5, `multi/direct = ${ratio.toFixed(2)}`);
}
// ...whereas the rung moves it by an order of magnitude at a FIXED size band.
const small = (r: string) => repPerBox(core.filter((c) => c.rank === r && c.size === "Small"));
check("the rung moves rep/box 20x from Rookie to Experienced at the same size band",
  small("Experienced") / small("Rookie") >= 20, `${small("Rookie").toFixed(1)} -> ${small("Experienced").toFixed(1)}`);
// ...and inside one rung, the smaller size band wins, because rep is flat per tier but boxes are not.
const expSmall = repPerBox(core.filter((c) => c.rank === "Experienced" && c.size === "Small"));
const expLarge = repPerBox(core.filter((c) => c.rank === "Experienced" && c.size === "Large"));
check("within a rung, Small beats Large on rep/box by 2.5x", expSmall >= expLarge * 2.5,
  `Small ${expSmall.toFixed(1)} vs Large ${expLarge.toFixed(1)}`);

// ⚠️ And the regime really does reorder the list — the reason this module takes a ship at all.
const withRep = real.filter((c) => c.rep > 0);
const order = (regime: "auto" | "manual") =>
  new Map(rankContracts(withRep, { ship: regime === "auto" ? "MISC_Hull_C" : null, goal: "rep" })
    .map((r, i) => [r.contract.key, i]));
const mo = order("manual"), ao = order("auto");
const shifts = withRep.map((c) => Math.abs(mo.get(c.key)! - ao.get(c.key)!)).sort((a, b) => a - b);
check("swapping regime shifts the median contract 10+ places", shifts[Math.floor(shifts.length / 2)] >= 10,
  `median ${shifts[Math.floor(shifts.length / 2)]}, max ${shifts[shifts.length - 1]}`);
/* 🔴 THIS ASSERTION USED TO READ "the two regimes disagree about the BEST contract", and it stopped
   being true when the sort moved from per-box to per-hour — for a defensible reason, so it is
   rewritten rather than deleted or loosened until it passes.
   Per-hour counts the stops and the flying between them, and travel is regime-independent: an
   auto-loading hull and a tractor-beam hull wait exactly as long to fly between two outposts. On
   the very top contract that shared cost now dominates the loading difference, so both regimes
   agree on it. They still disagree about almost everything else — the median contract moves 17
   places (65 at the extreme), which is the property this pair of checks exists to guard.
   So: assert the ORDER still diverges near the top, which is what "the regime matters" means. */
const topAuto = rankContracts(withRep, { ship: "MISC_Hull_C", goal: "rep" }).slice(0, 10).map((r) => r.contract.key);
const topManual = rankContracts(withRep, { goal: "rep" }).slice(0, 10).map((r) => r.contract.key);
check("the two regimes still order the top of the board differently",
  topAuto.length === 10 && topManual.length === 10 && topAuto.join("|") !== topManual.join("|"),
  `${topAuto.filter((k, i) => k !== topManual[i]).length} of the top 10 differ by position`);

// Sanity, plus the non-monotone partition documented on AdvisorContract.
check("scuLo <= scuHi always", real.every((c) => c.scuLo <= c.scuHi));
check("boxesMax really is the worst end", real.every((c) => c.boxesMax === Math.max(c.boxesAtScuLo, c.boxesAtScuHi)));
check("every real contract carries at least one box", real.every((c) => c.boxesMax >= 1));
check("every real contract has a container cap", real.every((c) => c.maxContainerScu >= 1));
// 🔑 Documented, not hypothetical: fewer SCU really can need more boxes.
const nonMonotone = real.filter((c) => c.boxesAtScuLo > c.boxesAtScuHi);
check("the non-monotone partition case is present in shipped data", nonMonotone.length === 1,
  nonMonotone.map((c) => `${c.key} ${c.scuLo}scu=${c.boxesAtScuLo}box vs ${c.scuHi}scu=${c.boxesAtScuHi}box`).join("; "));

// ── the hold is a gate ────────────────────────────────────────────────────────────────────────
/* 🔴 REACHED SUB IN THE APP. He selected an Anvil Paladin — one grid, ~4 SCU, whose shape takes
   nothing bigger than a 1 SCU container — and the board went on recommending contracts that ship
   8 SCU boxes. Total capacity was never the right test: a container is indivisible, so the
   question is whether ONE fits, and that is geometric. */
{
  const paladinish = 1;   // what largestBoxScu() returns for the real Anvil Paladin
  const c2ish = 32;       // ...and for the real Crusader C2

  const gated = rankContracts([big], { maxBoxScu: paladinish });
  check("an 8+ SCU container is flagged oversize for a hold that takes 1 SCU boxes",
    gated.length === 1 && gated[0].oversize === true,
    gated.map((r) => r.contract.key + " oversize=" + r.oversize).join("; "));

  const roomy = rankContracts([big], { maxBoxScu: c2ish });
  check("...and is NOT flagged for a hull that can take it",
    roomy.length === 1 && roomy[0].oversize === false, String(roomy[0]?.oversize));

  /* Unknown hull must flag NOTHING: "we do not know what you are flying" reading as "it does not
     fit" would quietly empty the board for every player who has not picked a ship. */
  check("an unknown hull flags nothing", rankContracts([big], {}).every((r) => !r.oversize));

  check("dropOversize removes them outright",
    rankContracts([big], { maxBoxScu: paladinish, dropOversize: true }).length === 0);

  /* Both sides asserted non-empty, or this passes on a board where nothing was gated at all. */
  const mixed = rankContracts([big, jagged], { maxBoxScu: 4 });
  const fits = mixed.filter((r) => !r.oversize);
  const cannot = mixed.filter((r) => r.oversize);
  check("cannot-fit sorts below can-fit", fits.length > 0 && cannot.length > 0
    && mixed.findIndex((r) => r.oversize) === fits.length,
    mixed.map((r) => r.contract.key + ":" + (r.oversize ? "no" : "yes")).join(" "));
}

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
