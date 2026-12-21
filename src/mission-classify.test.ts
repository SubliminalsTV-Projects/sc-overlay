/**
 * Self-check for the mission combat/activity classifier.
 * Run with:  npx tsx src/mission-classify.test.ts
 * Exits non-zero on any failed case.
 *
 * Half of this runs against the REAL shipped dataset rather than fixtures. That's deliberate:
 * the value of this classifier is a coverage number (how many missions never have to ask the
 * player), and a fixture can't regress that. If a patch adds a generator class, the coverage
 * assertion moves and someone has to look at it — which is the point.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyMission, needsCombatSurvey } from "./mission-classify.js";

let failed = 0;
function check(name: string, got: unknown, want: unknown): void {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}  (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`);
}

// --- the labelled pair that motivates the whole feature -----------------------------------
check("HeadHunters_Mercenary_FPS -> fps",
  classifyMission({ generatorClass: "HeadHunters_Mercenary_FPS", missionType: "Mercenary" }).combat, "fps");
check("HeadHunters_Mercenary_Ship -> ship",
  classifyMission({ generatorClass: "HeadHunters_Mercenary_Ship", missionType: "Mercenary" }).combat, "ship");

// --- the CIG typo: KIllShip (capital I) sits beside KillShip -------------------------------
check("BountyHuntersGuild_KIllShip -> ship",
  classifyMission({ generatorClass: "BountyHuntersGuild_KIllShip" }).combat, "ship");
check("InterSec_KillShip -> ship",
  classifyMission({ generatorClass: "InterSec_KillShip" }).combat, "ship");

// --- FPSMining is on foot but is NOT combat ------------------------------------------------
check("Shubin_..._FPSMining -> none/mining",
  classifyMission({ generatorClass: "Shubin_ResourceGathering_FPSMining" }),
  { combat: "none", activity: "mining", source: "generator" });

// --- the generator wins over missionType ---------------------------------------------------
check("generator beats missionType",
  classifyMission({ generatorClass: "HeadHunters_Mercenary_FPS", missionType: "Hauling" }).source, "generator");

// --- deliberately NOT classified: these sound derivable and aren't ---------------------------
for (const g of ["HeadHunters_Patrol", "FoxwellEnforcement_Ambush", "InterSec_StationAssault",
                 "EckhartSecurity_KillNPC", "CitizensForProsperity_DestroyItems",
                 "HeadHunters_DefendEntitiesAndEscort", "HockrowAgency_FacilityDelve"]) {
  check(`${g} stays unknown (asks the player)`, needsCombatSurvey({ generatorClass: g, missionType: "Mercenary" }), true);
}

// --- missionType fallback -------------------------------------------------------------------
check("Hauling - Planetary -> none via missionType",
  classifyMission({ missionType: "Hauling - Planetary" }), { combat: "none", activity: "hauling", source: "missionType" });
check("Mercenary with no generator -> unknown",
  classifyMission({ missionType: "Mercenary" }).combat, null);
check("Bounty Hunter with no generator -> unknown",
  classifyMission({ missionType: "Bounty Hunter" }).combat, null);
check("empty input -> unknown", classifyMission({}).combat, null);

// --- coverage over the REAL dataset ----------------------------------------------------------
// --- career-board guild (5.0): the game's guild slug, after generator and missionType ----------
check("a resource-guild career-board contract -> none via guild",
  classifyMission({ generatorClass: "Shubin_CareerBoard", missionType: null, guild: "resource" }),
  { combat: "none", activity: null, source: "guild" });
check("a mercenary-guild one still asks (fps or ship is not in the guild)",
  needsCombatSurvey({ generatorClass: "EckhartSecurity_CareerBoard", missionType: "Mercenary", guild: "mercenary" }), true);
check("missionType still beats guild",
  classifyMission({ generatorClass: "Shubin_CareerBoard", missionType: "Collection", guild: "resource" }).source, "missionType");

type Row = { generatorClass?: string; missionType?: string; guild?: string | null };
const dataPath = join(import.meta.dirname, "..", "data", "blueprints.latest.json");
// The guild comes from the same game data the app reads (MissionTracker.guildOfGenerator).
const guildOf: Record<string, string> = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "data", "guild-contracts.json"), "utf8")).generators;
const missions: Row[] = (Object.values(JSON.parse(readFileSync(dataPath, "utf8")).missions) as Row[])
  .map((m) => ({ ...m, guild: m.generatorClass ? guildOf[m.generatorClass] ?? null : null }));

let byGenerator = 0, byType = 0, byGuild = 0, unknown = 0;
const profile: Record<string, number> = {};
for (const m of missions) {
  const c = classifyMission(m);
  if (c.source === "generator") byGenerator++;
  else if (c.source === "missionType") byType++;
  else if (c.source === "guild") byGuild++;
  else unknown++;
  if (c.combat) profile[c.combat] = (profile[c.combat] ?? 0) + 1;
}

// 🔑 THE EVIDENCE FOR THE GUILD RULE, re-measured on every dataset: every resource-guild contract the
// generator/missionType tables can classify WITHOUT the guild must already be "none". The day CIG
// gives the Resource Workers a contract those tables call fps or ship, this fails and the rule has
// to be revisited, rather than quietly labelling a fight "no combat required".
const resourceKnown = missions.filter((m) => m.guild === "resource")
  .map((m) => classifyMission({ generatorClass: m.generatorClass, missionType: m.missionType }).combat)
  .filter((c) => c !== null);
check("resource guild: every contract the tables already classify is no-combat (27 of 27)",
  [resourceKnown.length, resourceKnown.filter((c) => c !== "none").length], [27, 0]);

// 🔑 These are LOWER than a first pass suggests, on purpose. Folding the 51 `_Patrol` missions
// into "ship" would push generator coverage to 940 — but a patrol can be flown or walked, so
// they go to the player instead. Coverage is the thing to resist optimising here.
// ⚠️ REBASELINED 2026-08-13, and only after checking the move was honest. `203c989` refreshed the
// bundled dataset from 2,763 missions to 4,075 (the app was a patch behind) and left these
// expectations behind, so the suite sat red for weeks — which is the failure mode it exists to
// prevent, just aimed at us. Every count grew roughly in proportion and derived coverage went
// 40.7% → 56.2%, i.e. the classifier got BETTER on a bigger dataset rather than starting to
// guess; the band check below is the real guard and it passes comfortably. The old numbers, for
// anyone comparing: 2763 / 893 / 746 / 1124 / 127 / 159 / 1353.
//
// ⚠️ REBASELINED AGAIN 2026-08-27 for 4.10 LIVE (`c01e789` landed 12519617; the counts above were
// 4.9's 12344265). This time the move was accounted for mission-by-mission before a single number
// was touched, because the whole point of these assertions is that a human looks:
//
//   4,075 -> 4,096 is NOT "+21 added". It is +30 ADDED and -9 REMOVED.
//   NOT ONE mission present in both patches changed its classification — re-bucketed = 0 — so
//   nothing was silently relabelled and the classifier itself did not move.
//
//   ship  260 -> 272 (+12)  exactly the 12 new FoxwellEnforcement_*_DefendShipNamed_* records
//                           (Nyx/Pyro/Stanton x E/M/H, plus 3 _NearLocation), every one of them
//                           generator `FoxwellEnforcement_DefendShip` -> ship. Same 12 are the
//                           whole of the generatorClass +12: 1264 -> 1276.
//   fps   136 -> 136 ( 0)   NOT suspicious, and this asymmetry was the thing worth checking.
//                           None of the 30 new missions is FPS combat, so the correct delta is 0.
//   type 1027 -> 1030 (+3)  a NET of +12 in / -9 out: CIG reshaped the Refueling family by ship
//                           size (Hydrogen_1L_Rank2 -> Hydrogen_1M_1L_Rank2, Both_2S_1M -> ...),
//                           79 -> 82 keys. Both sides classify none/missionType, hence...
//   none 1895 -> 1898 (+3)  ...the same +12/-9 net here.
//   unk  1784 -> 1790 (+6)  3x BattagliaStory, SOO2_Intro, TheCollector_SuperHeavyCombat, and one
//                           new Eckhart bounty location (Greycat Lobby — a genuinely new record;
//                           its two same-title siblings are both still present, so not a rename).
//
// 🔑 old + added - removed == new for ALL SIX counters, exactly, with no residue. That
// reconciliation is what licenses editing these numbers; a leftover of even 1 would mean something
// moved that the added/removed sets do not explain, and the right response then is to go and find
// it rather than to write down what the run happened to print.
//
// ⚠️ REBASELINED 2026-11-07 for 4.10.2 LIVE (12913470, flight data4102). Reconciled the same way:
//
//   4,096 -> 4,128 is +33 ADDED and -1 REMOVED; re-bucketed = 0.
//   unk  1790 -> 1822 (+32) the 31 `Iasi_*` contracts of RSI Discovery Month (generator
//                           VisitingIasi, missionType "RSI Discovery Event") plus two new Wikelo
//                           orders (TheCollector_GMNI_LMG, TheCollector_GreyHeavyCombatArmour).
//                           None of them has a classifier rule, so the player is asked.
//   type 1030 -> 1030, none 1898 -> 1898: +1/-1, one Covalex delivery RENAMED
//                           (..._MazeMedGelMilitary_Rank1 -> ..._MedicalSuppliesMedGelMilitary_Rank1).
//   gen, fps, ship: unchanged.
//   old + added - removed == new for all seven counters, no residue.
// ⚠️ Coverage is now 55.9%, close to the 55% floor below. That floor is the guard against guessing,
// so do not lower it to make room. A Discovery Month rule (31 missions) would add ~0.75 points.
// ⚠️ REBASELINED 2026-11-12 for 4.10.3 LIVE (13165946, flight pull4103). Reconciled the same way:
//
//   4,128 -> 4,141 is +15 ADDED and -2 REMOVED; re-bucketed = 0.
//   gen  1276 -> 1285 (+9)  11 new Intersec_ShipWaveAttack Nyx records (3Way / DrawOutBoss /
//                           ShipWaveAttack, mostly `_Van`) in, the two old
//                           Intersec_ShipWaveAttack_DrawOutBoss_Nyx_{Super,VeryHard} out. All ship.
//   ship  272 -> 281 (+9)   the same 11 in / 2 out.
//   type 1030 -> 1031 (+1)  IDS_ResourceGathering_CryoP_Blue (missionType Collection -> none),
//   none 1898 -> 1899 (+1)  which is also the whole no-combat delta.
//   unk  1822 -> 1825 (+3)  InterSec_BoardShip, InterSec_DefendDestructibleEntities_Nyx_Hard and
//                           Intersec_EliminateSpecific_Rank1 (generator InterSec_KillFPS, no rule).
//   fps: unchanged. old + added - removed == new for all seven counters; coverage stays 55.9%.
// ⚠️ REBASELINED 2026-12-20 for 5.0.0 LIVE (13468618, flight overlay-0151-prep). Reconciled the
// same way:
//
//   4,141 -> 4,417 is +309 ADDED and -33 REMOVED; re-bucketed = 0.
//   Most of the added set is 5.0's career board: *_CareerBoard generators across Shubin (64),
//   Hockrow (30), Adagio (30), Eckhart (19), Red Wind (17), FTL (16), Ling (15), Northrock (13),
//   Covalex (12), Cornerstone (12), BHG (10), Rayari (5), plus 13 NoticeBoard_Nyx1.
//   gen  1285 -> 1311 (+27 -1)  incl. 9 new BountyHuntersGuild_KIllShip (all ship).
//   type 1031 -> 1139 (+108)    missionType rules, all combat none.
//   unk  1825 -> 1967 (+174 -32) mostly career-board contracts with no classifier rule; the 32
//                               removed are HeadHunters_DestroyItems (12) and a 16-for-16 swap of
//                               CitizensForProsperity_DestroyItems keys, plus 4 EckhartSecurity_KillNPC.
//   ship  281 ->  290 (+9)   none 1899 -> 2024 (+126 -1)   fps unchanged at 136.
//   old + added - removed == new for all seven counters, no residue.
// ⚠️ RE-PINNED 2026-12-20 for the same build's revision 4 publish (20261220T174626Z-13468618),
// which restored 29 contracts and the real "Verified Bounty: …" titles:
//
//   4,417 -> 4,446 is +29 ADDED and -0 REMOVED; re-bucketed = 0 (title changes do not classify).
//   type 1139 -> 1151 (+12)  Adaigo_{Nyx,PyroRegionA,Stanton1}_Lawful_Salvage_* (none).
//   gen  1311 -> 1320 (+9)   BountyHuntersGuild_Bounty_Pyro_* (5) + MG_S_..._Space (4), KIllShip (ship).
//   unk  1967 -> 1975 (+8)   CB_MG_R_BountyHuntersGuild_Bounty_* (BountyHuntersGuild_CareerBoard).
//   ship 290 -> 299 (+9)   none 2024 -> 2036 (+12)   fps unchanged at 136. Coverage 55.5% -> 55.6%.
// ⚠️ Coverage is now 55.6%, just above the 55% floor. Do not lower the floor; a career-board
// rule is the lever if it gets closer.
// ⚠️ 2026-12-20 (flight 50fixes, Sub's call): THAT LEVER, pulled. The career-board GUILD rule above
// (resource -> none). Same dataset, so nothing was added or removed; 79 missions move bucket:
//   unk  1975 -> 1896 (-79)  Shubin_CareerBoard 63, Adagio_CareerBoard 13, Cornerstone 3 (its
//                            "Run Diagnostics" Investigation contracts), all missionType null or
//                            a type with no rule.
//   guild   0 ->   79 (+79)  the same 79.   none 2036 -> 2115 (+79).   gen, type, fps, ship unchanged.
//   Coverage 55.6% -> 57.4%. The 80 career-board contracts still asking are the mercenary guild's 72
//   (fps or ship is not in the data) and 8 NoticeBoard_Nyx1, which no guild claims.
check("dataset size", missions.length, 4446);
check("classified by generatorClass", byGenerator, 1320);
check("classified by missionType", byType, 1151);
check("classified by career-board guild", byGuild, 79);
check("needs the player to answer", unknown, 1896);
check("fps count", profile.fps, 136);
check("ship count", profile.ship, 299);
check("no-combat count", profile.none, 2115);
check("every mission accounted for", byGenerator + byType + byGuild + unknown, missions.length);

// A wrong auto-label is worse than none, so guard the ceiling: if a future edit pushes coverage
// way up, it probably started guessing. 61% is the honest number today.
const covered = (byGenerator + byType + byGuild) / missions.length;
check("coverage in the honest band (55-70%)", covered > 0.55 && covered < 0.70, true);

console.log(`\n${failed === 0 ? "ALL PASS" : failed + " FAILED"}  —  ${(covered * 100).toFixed(1)}% derived, ${unknown} missions ask the player`);
process.exit(failed === 0 ? 0 : 1);
