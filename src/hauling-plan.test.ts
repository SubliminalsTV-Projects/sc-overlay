// The join between live contract state, the bundled datasets and the solver.
//
//   npx tsx src/hauling-plan.test.ts
//
// Driven end-to-end through the REAL pieces — HaulingTracker fed the dev-replay log lines, the
// real ships.json / hauling-orders.json off `data/` — because the bugs this file exists to catch
// live in the joins, not in any one function. Two of them are load-bearing:
//   • a contract whose dataset row is a RANGE must never be reported as an exact figure;
//   • the packer must be handed the CONTRACT's container cap and the DATASET's box table.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseLine } from "./parser.js";
import { parseMissionEvent } from "./missions-parser.js";
import { HaulingTracker } from "./hauling.js";
import { HaulingDataStore } from "./hauling-data.js";
import { HAUL_SCENARIOS, haulReplayLines, type HaulScenario } from "./dev-replay.js";
import { boxSetFrom, buildHaulingPlan } from "./hauling-plan.js";
import { packCargo, itemsFromBoxes } from "./cargo-pack.js";

let failures = 0;
const check = (name: string, ok: boolean, extra = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "  ok  " : "FAIL  "}${name}${extra ? "  — " + extra : ""}`);
};

const DATA_DIR = join(process.cwd(), "data");
const data = new HaulingDataStore(DATA_DIR);
const counts = data.counts();
check("datasets loaded", counts.ships > 0 && counts.contracts > 0, JSON.stringify(counts));

/** Run a set of dev-replay scenarios through the tracker and return its view. */
function viewOf(scenarios: HaulScenario[]) {
  const tracker = new HaulingTracker();
  let n = 0;
  for (const s of scenarios) {
    const missionId = `0000000${++n}-0000-4000-8000-00000000000${n}`;
    for (const line of haulReplayLines(s, missionId)) {
      const ev = parseMissionEvent(parseLine(line));
      if (ev) tracker.apply(ev);
    }
  }
  return tracker.view();
}
const byId = (id: string) => HAUL_SCENARIOS.filter((s) => s.id === id);

// ── the box table comes off the dataset, not the pre-verdict default ───────
const set = boxSetFrom(data.boxes());
check("box set is the shipped table, largest first",
  set.map((b) => b.scu).join() === "32,24,16,8,4,2,1", set.map((b) => b.scu).join());
check("🔑 footprints are the dataset's Y-MAJOR ones (32 = 2x8x2, not 8x2x2)",
  set[0].dims.join("x") === "2x8x2", set[0].dims.join("x"));
check("every shipped size is treated as confirmed — the 24-vs-32 dispute is settled data",
  set.every((b) => b.confidence === "confirmed"));

// ── a TRACKED contract: the log's number wins, and it is exact ─────────────
const tracked = buildHaulingPlan(viewOf(byId("haul-tracked")), data);
const t0 = tracked.contracts[0];
check("tracked contract is planned from the log", t0?.source === "log" && t0.exact === true, t0?.source);
check("tracked contract carries the log's 81 SCU", t0?.scu === 81, String(t0?.scu));
check("nothing is asked to be tracked", tracked.untracked.length === 0);
check("the C2 from the log is resolved to a real hull",
  tracked.ship?.className === "CRUS_Starlifter_C2" && tracked.ship.totalScu === 696 && tracked.ship.source === "log",
  JSON.stringify(tracked.ship && { c: tracked.ship.className, s: tracked.ship.totalScu }));
check("the C2 is TWO grids, 8x15x4 and 6x9x4 — not one pool of SCU",
  tracked.ship?.grids.length === 2 &&
  tracked.ship.grids[0].w === 8 && tracked.ship.grids[0].l === 15 && tracked.ship.grids[0].h === 4 &&
  tracked.ship.grids[1].w === 6 && tracked.ship.grids[1].l === 9 && tracked.ship.grids[1].h === 4);
// Its drop-off already completed in the scenario, so there is nothing left to fly or to pack.
check("a delivered leg leaves the route and the hold", tracked.trips.length === 0 && tracked.totals.scu === 0);
check("the payout the log reported is carried", tracked.totals.recentPayout === 56000, String(tracked.totals.recentPayout));

// ── 🔴 an UNTRACKED contract: bounded, never invented ──────────────────────
const untracked = buildHaulingPlan(viewOf(byId("haul-untracked")), data);
const u0 = untracked.contracts[0];
check("an untracked contract is listed for tracking",
  untracked.untracked.length === 1 && untracked.untracked[0].missionId === u0.missionId);
check("its source is never 'log'", u0?.source !== "log");
check("🔴 a ranged contract is not marked exact", u0?.source !== "range" || u0.exact === false);
check("a bounded contract reports both ends",
  u0?.source === "unknown" || (u0.minScu != null && u0.maxScu != null),
  `${u0?.source} ${u0?.minScu}-${u0?.maxScu}`);
// ⚠️ This used to assert the note said "track it". Tracking cannot pin a tonnage — the Deliver
// line fires on objective assignment and re-tracking never replays it — so the note now tells the
// player the only thing that actually works, and the test asserts it does NOT say track.
check("the widget is told to type the load in, not to track it",
  untracked.notes.some((n) => /type the real load in/i.test(n)) || u0?.source === "dataset" || u0?.source === "unknown",
  untracked.notes.join(" | "));
check("🔴 no note tells the player to track — that advice is false",
  !untracked.notes.some((n) => /track/i.test(n)),
  untracked.notes.join(" | "));

// The scenario's contract key is not one the dataset carries, which is itself a case to survive:
// a plan with an unknown load must degrade to "we cannot say" rather than to a guess.
if (u0?.source === "unknown") {
  check("an unknown load is excluded from the plan rather than guessed",
    u0.scu === null && u0.plannable === false && untracked.totals.unknownContracts === 1);
}

// ── a contract the DATASET does know, exercised through a pin ──────────────
// 🔑 Sub's own 2026-08-16 contract: `maxContainerSize: 4, minScu: 7, maxScu: 16` PER ORDER, two
// orders. It is the proof that the dataset bounds rather than states, so it is worth asserting
// against directly even though no scenario accepts it.
const SUBS_KEY = "HaulCargo_SingleToMulti2_Processed_ProcessedFood_Stanton3_SmallGrade";
const subs = data.contract(SUBS_KEY);
check("Sub's contract is a two-order range in the shipped data",
  subs?.orders.length === 2 && subs.orders[0].minScu === 7 && subs.orders[0].maxScu === 16 &&
  subs.orders[0].maxContainerSize === 4,
  JSON.stringify(subs?.orders[0]));
check("its family is Planetary, whose caps never include 24",
  subs?.missionType === "Hauling - Planetary", String(subs?.missionType));
check("maxBoxScu reads the contract's own cap, not a global one", data.maxBoxScu(SUBS_KEY) === 4);

// ── multi-leg: two drop-offs, one already delivered ────────────────────────
const multi = buildHaulingPlan(viewOf(byId("haul-multi")), data);
const m0 = multi.contracts[0];
check("both legs are modelled", m0?.legs.length === 2, String(m0?.legs.length));
check("the delivered leg is ticked and the other is not",
  m0?.legs.filter((l) => l.dropoffState === "completed").length === 1);
check("only the undelivered leg is still to be flown", multi.totals.scu === 6, String(multi.totals.scu));
check("the remaining leg produces a pickup and a drop-off",
  multi.trips.length === 1 && multi.trips[0].stops.length === 2, JSON.stringify(multi.trips[0]?.stops.map((s) => s.kind)));
check("the pickup comes before the drop-off",
  multi.trips[0]?.stops[0].kind === "pickup" && multi.trips[0].stops[1].kind === "dropoff");
check("a tracked drop-off is named from the log, an unnamed place is numbered honestly",
  multi.trips[0]?.stops[1].name === "Levski" && /^Site \d+( · .+)?$/.test(multi.trips[0].stops[0].name),
  multi.trips[0]?.stops.map((s) => s.name).join(" -> "));
// 🔴 An unnamed place must NOT guess which body it is on. This briefly appended the contract key's
// region ("Site 1 · Hurston"), and the idea is wrong: a key bounds where the CONTRACT runs, not
// where a given stop sits. On Sub's live board it labelled Samson & Son's Salvage Center — which is
// on Wala, a MOON he has to quantum to — as being on ArcCorp, the planet he was standing on. He
// would have gone looking for it locally. An honest "Site 1" invites the question; a confident
// wrong planet answers it falsely.
check("an unnamed place does NOT guess which body it is on",
  /^Site \d+$/.test(multi.trips[0]?.stops[0].name ?? ""),
  multi.trips[0]?.stops[0].name);

// ── the whole board at once ────────────────────────────────────────────────
const all = buildHaulingPlan(viewOf(HAUL_SCENARIOS), data, { ship: "CRUS_Starlifter_C2" });
check("the manual ship pick is honoured and flagged as manual", all.ship?.source === "manual");
check("every scenario contract is present", all.contracts.length === HAUL_SCENARIOS.length, String(all.contracts.length));
check("the whole board fits a C2", all.pack?.fits === true, `${all.pack?.loadedScu}/${all.pack?.capacityScu}`);
// 🔴 THE LAYOUT IS THE HOLD RIGHT NOW, not the whole trip. It used to pack every undelivered leg,
// and that describes a hold which never exists: cargo aboard today is handed over long before the
// last pickup is collected. Sub, carrying Stims he would deliver before ever touching the Waste:
// "showing me how to load the ship if I picked up everything doesn't really help me."
// So the pack is what is COLLECTED and undelivered — a subset of what is left to move, never all
// of it once the board has more than one pickup ahead.
check("the layout packs the current hold, not the whole trip",
  all.pack != null && all.pack.loadedScu <= all.totals.scu && all.pack.loadedScu > 0,
  `packed ${all.pack?.loadedScu} of ${all.totals.scu} still to move`);
check("no box is placed outside its grid", (all.pack?.placements ?? []).every((p) => {
  const g = all.ship?.grids.find((x) => x.name === p.grid);
  return !!g && p.x >= 0 && p.y >= 0 && p.z >= 0 && p.x + p.dx <= g.w && p.y + p.dy <= g.l && p.z + p.dz <= g.h;
}));
/* 🔴 REGRESSION — this one reached the player. Sub was told to stow his Scrap at the door and his
   Silicon behind it, then drove to Riker (the SILICON drop), unloaded, and handed over the wrong
   cargo: "so it told me to do it backwards."

   `packCargo` fills from the door outward, so groupOrder[0] is what sits NEAREST the door and comes
   off FIRST — it is UNLOAD order. It had been handed LOAD order, which is the reverse.

   The invariant, for any two loads collected at the same stop: the one dropped EARLIER sits nearer
   the door. Cargo collected at different stops is governed by the stronger physical rule (you load
   through the door, so later pickups cannot be buried) and is excluded here. */
{
  /* ⚠️ ONE NUMBER PER LANDING. This model used to number each ACTION, which made two loads
     collected on the SAME visit look like different collection times — so it judged them by the
     collection rule and never applied the delivery rule at all. That is precisely the bug Sub found
     on 2026-08-18 (Scrap at the ramp, Silicon and Tin buried), and the test's own model shared it,
     which is why it went green over a broken stow order. The assertion below never changed; what
     was wrong was this definition of "collected before". */
  const pickupSeq = new Map<string, number>();
  const dropSeq = new Map<string, number>();
  let seq = 0;
  for (const t of all.trips) for (const st of t.stops) {
    const at = seq++;
    for (const a of st.actions) {
      if (a.kind === "pickup") { if (!pickupSeq.has(a.group)) pickupSeq.set(a.group, at); }
      else if (!dropSeq.has(a.group)) dropSeq.set(a.group, at);
    }
  }
  const minY = new Map<string, number>();
  for (const pl of all.pack?.placements ?? []) {
    if (!pl.group) continue;
    minY.set(pl.group, Math.min(minY.get(pl.group) ?? Infinity, pl.y));
  }
  let checked = 0, wrong = 0;
  const groups = [...minY.keys()];
  for (const a of groups) for (const b of groups) {
    if (a === b) continue;
    const pa = pickupSeq.get(a) ?? -1, pb = pickupSeq.get(b) ?? -1;
    // Which of the two SHOULD be nearer the door: collected later wins outright, and only when
    // they were collected together does the delivery order decide.
    let aShouldBeNearer: boolean;
    if (pa !== pb) aShouldBeNearer = pa > pb;
    else {
      const da = dropSeq.get(a), db = dropSeq.get(b);
      if (da == null || db == null || da === db) continue;
      aShouldBeNearer = da < db;
    }
    if (!aShouldBeNearer) continue;                            // each pair is judged once
    checked++;
    if ((minY.get(a) ?? 0) > (minY.get(b) ?? 0)) wrong++;
  }
  // ⚠️ A vacuous pass is worse than no test — the first cut of this compared ZERO pairs and went
  // green on a board that had just shipped the bug.
  check("the stow order is judged against real pairs", checked > 0, `${checked} pairs`);
  check("cargo coming off FIRST is stowed nearest the door",
    checked > 0 && wrong === 0, `${checked} pairs compared, ${wrong} stowed backwards`);
}

check("no two boxes overlap", (() => {
  const ps = all.pack?.placements ?? [];
  for (let i = 0; i < ps.length; i++) for (let j = i + 1; j < ps.length; j++) {
    const a = ps[i], b = ps[j];
    if (a.grid !== b.grid) continue;
    if (a.x < b.x + b.dx && b.x < a.x + a.dx && a.y < b.y + b.dy && b.y < a.y + a.dy && a.z < b.z + b.dz && b.z < a.z + a.dz) return false;
  }
  return true;
})());
check("grid usage sums to what was loaded",
  (all.ship?.grids ?? []).reduce((s, g) => s + g.usedScu, 0) === (all.pack?.loadedScu ?? -1));

// ── the container cap is enforced PER CONTRACT ─────────────────────────────
// The mission-item scenario's key is `HH_Pyro_VeryEasy_RecoverCargo`; whatever cap the dataset
// carries for a contract, no box in that contract's manifest may exceed it. Checked across every
// planned leg rather than for one fixture, so a future scenario is covered for free.
check("no leg's boxes exceed that leg's own container cap",
  all.contracts.every((c) => c.legs.every((l) => l.maxContainerScu == null || l.boxes.every((b) => b.scu <= l.maxContainerScu!))));
check("a leg with a known load partitions to exactly that load",
  all.contracts.every((c) => c.legs.every((l) =>
    l.scu == null || l.boxes.reduce((s, b) => s + b.scu * b.count, 0) === l.scu)));
check("where the cap was not declared, the plan says so rather than pretending",
  all.contracts.every((c) => c.legs.every((l) => l.capSource === "dataset" || l.capSource === "assumed")));

// ── a pin overrides a range, and only a range ──────────────────────────────
const pinned = buildHaulingPlan(viewOf(byId("haul-untracked")), data, {
  pins: { [u0.missionId]: 40 },
});
check("a pinned load is used and labelled 'pinned'",
  pinned.contracts[0]?.scu === 40 && pinned.contracts[0].source === "pinned" && pinned.contracts[0].exact === true,
  `${pinned.contracts[0]?.scu} ${pinned.contracts[0]?.source}`);
const pinnedTracked = buildHaulingPlan(viewOf(byId("haul-tracked")), data, {
  pins: { [t0.missionId]: 999 },
});
check("🔑 a pin never overrides the game's own number", pinnedTracked.contracts[0]?.scu === 81);

// ── a sibling order's cap beats the biggest box in the game ──────────────────
// 🔴 Sub, 4.10 PTU: "every single one of these cargo grids is full, but I only have 100 and
// something SCU on board." When an order declares no maxContainerSize the guess jumped to the
// largest box that exists (32). ORS_MA_HaulingMedium is the mixed case — Iron (no cap) and
// Medical Supplies (cap 8) — so the Iron leg took 32 and a 96 SCU load partitioned to 3x32.
// A Hull B cargo grid is 2x8x2 = EXACTLY 32 SCU, so each box filled a whole grid by itself.
{
  const orders = data.contract("ORS_MA_HaulingMedium")?.orders ?? [];
  // Non-empty guard first: everything below describes this contract's shape, and an empty list
  // would make the interesting assertions unreachable rather than false.
  check("the 4.10 event haul is in the bundled order data", orders.length > 0, String(orders.length));
  check("...and it is the MIXED case: one order declares a cap, one does not",
    orders.some((o) => o.maxContainerSize == null) && orders.some((o) => o.maxContainerSize != null),
    JSON.stringify(orders.map((o) => [o.commodity, o.maxContainerSize ?? null])));
  check("...the contract's own declared cap is 8", data.maxBoxScu("ORS_MA_HaulingMedium") === 8,
    String(data.maxBoxScu("ORS_MA_HaulingMedium")));
  // The number that made this visible, asserted so the reasoning cannot rot: one box of the
  // GLOBAL largest size fills an entire Hull B grid.
  const largest = Math.max(...boxSetFrom(data.boxes()).map((b) => b.scu));
  check("...and the global largest box (32) is exactly one Hull B grid, 2x8x2",
    largest === 2 * 8 * 2, String(largest));
  check("...so the contract's cap must be preferred over it", data.maxBoxScu("ORS_MA_HaulingMedium")! < largest);
}

// ── cargo already in the hold ──────────────────────────────────────────────
// Its pickup objective has COMPLETED, so there is nothing left to fly to for it — but the drop-off
// still has to happen. An earlier cut dropped the whole leg from the route the moment its pickup
// ticked, which quietly deleted a delivery the player still owed.
{
  const v = viewOf(byId("haul-multi"));
  const open = v.contracts[0].stops.filter((s) => s.state !== "completed");
  const drop = open.find((s) => s.role === "dropoff")!;
  const pick = open.find((s) => s.role === "pickup" && s.key === drop.key)!;
  pick.state = "completed";
  const p = buildHaulingPlan(v, data, { ship: "CRUS_Starlifter_C2" });
  check("cargo aboard is counted as aboard", p.aboardScu === 6, String(p.aboardScu));
  check("its pickup is not routed again but its drop-off still is",
    p.trips.length === 1 && p.trips[0].stops.length === 1 && p.trips[0].stops[0].kind === "dropoff",
    JSON.stringify(p.trips[0]?.stops.map((s) => s.kind)));
  check("🔑 the hold reading still counts what is already aboard",
    p.trips[0]?.stops[0].loadAfterScu === 0, String(p.trips[0]?.stops[0].loadAfterScu));
  check("it is still packed — it is cargo either way", p.pack?.loadedScu === 6, String(p.pack?.loadedScu));
  check("nothing is reported unrouted", p.unrouted.length === 0, JSON.stringify(p.unrouted));
}

// ── a drop-off the log never gave a pickup marker for ──────────────────────
// 🔴 Real: one of Sub's live contracts on 2026-08-16 carries a drop-off marker with no matching
// pickup. It cannot be routed — but the widget must SAY so, not quietly leave it out of a route
// that still claims to be the route.
{
  const v = viewOf(byId("haul-multi"));
  const drop = v.contracts[0].stops.filter((s) => s.state !== "completed").find((s) => s.role === "dropoff")!;
  v.contracts[0].stops = v.contracts[0].stops.filter((s) => !(s.role === "pickup" && s.key === drop.key));
  const p = buildHaulingPlan(v, data, { ship: "CRUS_Starlifter_C2" });
  check("an unroutable leg is reported rather than dropped",
    p.unrouted.length === 1 && /pickup marker/.test(p.unrouted[0].reason),
    JSON.stringify(p.unrouted));
  // It stays in the TOTALS — it is still cargo this board owes — but not in the layout. The layout
  // draws the hold, and with its pickup marker missing there is no evidence this leg was ever
  // collected. Drawing it would assert a box is in the ship on the strength of a drop-off alone.
  // Silently omitting it would be the old sin; it is reported in `unrouted`, checked above.
  check("it stays in the totals, and out of a hold we cannot vouch for",
    p.totals.scu === 6 && p.pack?.loadedScu === 0,
    `totals ${p.totals.scu}, packed ${p.pack?.loadedScu}`);
}

// ── 🔑 a mission-item haul: the ONE family with an exact manifest ──────────
// "Deliver 0/9 Cargo Boxes" is a COUNT, not a tonnage. The nine boxes the log enumerates are
// eight 8 SCU and one 1 SCU = 65 SCU, so reading that 9 as SCU under-reports by a factor of seven.
const itemsPlan = buildHaulingPlan(viewOf(byId("haul-items")), data);
const i0 = itemsPlan.contracts[0];
check("an enumerated manifest is the source, and it is exact",
  i0?.source === "manifest" && i0.exact === true, i0?.source);
// ⚠️ The label reads "8 × 8 · 1 × 1 SCU", not "8x8 · 1x1". Sub read the old form as a box
// DIMENSION — "what is 12 by 8? we don't have any boxes that are 12 by 8" — when it meant twelve
// 8 SCU boxes. A player knows what an 8 SCU box is; it has one shape. So: count × size, unit once.
check("nine boxes summing to 65 SCU, not nine SCU",
  i0?.scu === 65 && i0.legs[0].boxCount === 9 && i0.legs[0].boxLabel === "8 × 8 · 1 × 1 SCU",
  `${i0?.scu} SCU / ${i0?.legs[0].boxCount} boxes / ${i0?.legs[0].boxLabel}`);
check("a manifest is not re-partitioned", i0?.legs[0].boxSource === "manifest");

// ── no ship: everything else still works ──────────────────────────────────
// `ship: ""` means "clear the override", so the log's ship still wins — the no-ship case is a
// view that never saw one (on foot, or a relog before climbing in).
const onFoot = viewOf(byId("haul-multi"));
onFoot.ship = null;
const noShip = buildHaulingPlan(onFoot, data);
check("without a ship there is a route but no layout",
  noShip.pack === null && noShip.ship === null && noShip.trips.length === 1 &&
  noShip.notes.some((n) => /Pick the ship/.test(n)), noShip.notes.join(" | "));
check("clearing the override falls back to the log's ship",
  buildHaulingPlan(viewOf(byId("haul-multi")), data, { ship: "" }).ship?.source === "log");

// ── 🔴 SingleToMultiN: ONE pickup marker serves every leg ──────────────────
// Sub, live 2026-08-17, holding two SingleToMulti4 contracts: the widget told him to collect 2 SCU
// of Stims when the contract is 10 across four drops, and six of his eight legs were reported as
// having no pickup marker. The game emits ONE pickup (keyed `…#0`) and N drop-offs, and the leg
// builder was pairing them by key — so only leg #0 ever found an origin.
{
  const stop = (role: "pickup" | "dropoff", i: number, pos: { x: number; y: number; z: number }) => ({
    key: `obj#${i}`, objectiveId: `${role}_obj_${i}`, role, index: i,
    pos, markerEntityId: null, destination: role === "dropoff" ? `Drop ${i}` : null,
    commodity: "Stims", need: role === "dropoff" ? 2 : null, delivered: 0,
    unit: "scu" as const, state: "pending" as const, completedAt: null,
  });
  const c = {
    missionId: "aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa",
    contract: "HaulCargo_SingleToMulti4_Processed_Stims_Stanton3_SmallGrade",
    contractKey: "HaulCargo_SingleToMulti4_Processed_Stims_Stanton3_SmallGrade",
    generator: "Covalex_Hauling", contractDefId: null, title: "Member Rank - Small Cargo Haul",
    board: null, acceptedAt: 1, deliverSeen: true, trackedNow: false,
    // One pickup at #0; four drop-offs at #0..#3 — exactly what the game emits.
    stops: [
      stop("pickup", 0, { x: 1000, y: 0, z: 0 }),
      stop("dropoff", 0, { x: 2000, y: 0, z: 0 }),
      stop("dropoff", 1, { x: 3000, y: 0, z: 0 }),
      stop("dropoff", 2, { x: 4000, y: 0, z: 0 }),
      stop("dropoff", 3, { x: 5000, y: 0, z: 0 }),
    ],
    items: [], totalScu: 8, endedAt: null, completion: null, payout: null,
  };
  const view = {
    updatedAt: 1, playerNodeId: null, ship: null, contracts: [c as never],
    untracked: [], trackedMissionId: null, runStartedAt: null, activeMs: 0, finished: [], atLocation: null, atLocationId: null,
  };
  const p = buildHaulingPlan(view as never, data);
  const legs = p.contracts[0].legs;
  check("🔴 every leg of a SingleToMulti4 gets the contract's single pickup",
    legs.length === 4 && legs.every((l) => l.fromLocation === legs[0].fromLocation && l.fromLocation != null),
    JSON.stringify(legs.map((l) => l.fromLocation)));
  check("…so none of them fall out of the route as un-pickup-able",
    p.unrouted.length === 0, JSON.stringify(p.unrouted.map((u) => u.reason)));
  // The whole point: the route must tell him to collect the FULL contract, not leg #0's share.
  const pickedUp = p.trips.flatMap((t) => t.stops).flatMap((s) => s.actions)
    .filter((a) => a.kind === "pickup").reduce((n, a) => n + (a.scu ?? 0), 0);
  check("…and the route collects all 8 SCU at that one stop, not 2",
    pickedUp === 8, String(pickedUp));
}

// ── degenerate input ───────────────────────────────────────────────────────
const empty = buildHaulingPlan(
  { updatedAt: 0, playerNodeId: null, ship: null, contracts: [], untracked: [], trackedMissionId: null,
    runStartedAt: null, activeMs: 0, finished: [], atLocation: null, atLocationId: null, cargoMove: null },
  data,
);
check("an empty board is an empty plan, not a throw",
  empty.contracts.length === 0 && empty.trips.length === 0 && empty.totals.scu === 0);
// 🔑 BOTH rates null, not zero. "0 aUEC/hour" is a claim about the run; no rate is the truth.
check("an empty board quotes no rate at all",
  empty.rates.actual === null && empty.rates.projected === null);

// ── one place, two marker keys ─────────────────────────────────────────────
//
// 🔴 REPRODUCED FROM SUB'S LIVE PTU BOARD, 2026-08-19. Two "Orison Relief" priority contracts that
// both drop at August Dunlow Spaceport. Their drop markers sit ~1 km apart, and `posKey` rounds to
// the kilometre, so they keyed as `@5297,-873,5280` and `@5297,-872,5281` — two ids for one
// spaceport. The router built a stop for each and produced pickup → drop → pickup → drop, flying
// back and forth across the system for what is one landing.
//
// Both pickups are on microTech, and neither contract key carries a region token
// (`ORS_MA_HaulingSmall`), so `regionByLoc` was empty and every leg was charged the same flat
// cross-body rate — every ordering tied and the optimiser had no reason to group anything.
{
  const stop = (key: string, role: "pickup" | "dropoff", pos: { x: number; y: number; z: number },
                destination: string | null, need: number | null) => ({
    key, objectiveId: key, role, index: 0, pos, markerEntityId: null,
    destination, commodity: "Fresh Food", need, delivered: 0, unit: "scu" as const,
    state: "pending" as const, completedAt: null,
  });
  const contract = (missionId: string, contractKey: string, stops: unknown[]) => ({
    missionId, contract: contractKey, contractKey, generator: "", contractDefId: "",
    title: contractKey, parts: null, acceptedAt: 0, endedAt: null, outcome: null, payout: null,
    stops, items: [], hidden: false,
  });
  const view = {
    updatedAt: 0, playerNodeId: null, ship: null, untracked: [], trackedMissionId: null,
    runStartedAt: null, activeMs: 0, finished: [], atLocation: null, atLocationId: null,
    cargoMove: null,
    contracts: [
      contract("m1", "ORS_MA_HaulingSmall", [
        stop("m1-leg", "pickup", { x: 520_000, y: 435_000, z: 736_000 }, null, null),
        stop("m1-leg", "dropoff", { x: 5_297_000, y: -873_000, z: 5_280_000 }, "August Dunlow Spaceport", 6),
      ]),
      contract("m2", "ORS_MA_HaulingMedium", [
        stop("m2-leg", "pickup", { x: 844_000, y: -179_000, z: 506_000 }, null, null),
        // 🔑 One kilometre away, and it is the SAME spaceport. Named by the player, as Sub had to.
        stop("m2-leg", "dropoff", { x: 5_297_000, y: -872_000, z: 5_281_000 }, null, 96),
      ]),
    ],
  };
  const placeNames = {
    "@520,435,736": "New Babbage",
    "@844,-179,506": "microTech Logistics Depot S4LD13",
    "@5297,-872,5281": "August Dunlow Spaceport",
  };
  const plan = buildHaulingPlan(view as never, data, { placeNames, ship: "MISC Hull C" });
  const trip = plan.trips[0];
  const stops = trip?.stops ?? [];
  const names = stops.map((s) => plan.locationNames[s.locationId] ?? s.locationId);

  check("the board plans a trip at all", !!trip, JSON.stringify(names));
  // 🔴 THE FIX. Four stops means the two drop markers were treated as different places.
  check("both drop-offs collapse into ONE landing", stops.length === 3,
    `${stops.length} stops: ${names.join(" -> ")}`);
  const dunlow = stops.filter((s) => (plan.locationNames[s.locationId] ?? "").includes("Dunlow"));
  check("...and it is the shared spaceport that merged", dunlow.length === 1, JSON.stringify(names));
  // 🔑 Both pickups first, then the single drop — the shape the player expected.
  const kinds = stops.map((s) => (s.actions ?? []).map((a) => a.kind).join("+"));
  check("the route is not empty", kinds.length === 3, JSON.stringify(kinds));
  check("both pickups happen before the drop",
    kinds.length === 3 && kinds.slice(0, 2).every((k) => k === "pickup"), JSON.stringify(kinds));
  check("...and the last stop is the drop", (kinds[2] ?? "").includes("dropoff"), JSON.stringify(kinds));
}


// ── a region derived from the NAME, when the contract key has none ─────────
//
// 🔴 The merge above fixes the double landing; this fixes the COST. `regionByLoc` is populated from
// the contract key (`..._Stanton3_...`), which hand-authored families like Orison Relief simply do
// not carry. With no region every leg is charged the flat cross-body rate, so the router cannot
// prefer keeping a run on one world — and the Rank tab's per-hour projection divides by that
// inflated time.
//
// 🔑 The assertion is on MINUTES, not stop order: with only two contracts the order ties either
// way, so an order-based check passes without the fix and proves nothing. Measured — two contracts
// that each stay on one body cost 25.84 min with name-derived regions and 27.84 without, which is
// exactly the two legs moving from the cross-body rate to the same-body one.
{
  const stop = (key: string, role: "pickup" | "dropoff", x: number, need: number | null) => ({
    key, objectiveId: key, role, index: 0, pos: { x, y: 0, z: 0 }, markerEntityId: null,
    destination: null, commodity: "Fresh Food", need, delivered: 0, unit: "scu" as const,
    state: "pending" as const, completedAt: null,
  });
  const contract = (missionId: string, contractKey: string, stops: unknown[]) => ({
    missionId, contract: contractKey, contractKey, generator: "", contractDefId: "",
    title: contractKey, parts: null, acceptedAt: 0, endedAt: null, outcome: null, payout: null,
    stops, items: [], hidden: false,
  });
  const view = {
    updatedAt: 0, playerNodeId: null, ship: null, untracked: [], trackedMissionId: null,
    runStartedAt: null, activeMs: 0, finished: [], atLocation: null, atLocationId: null,
    cargoMove: null,
    contracts: [
      // Stays on microTech.
      contract("r1", "ORS_MA_HaulingSmall", [stop("r1", "pickup", 1_000, null), stop("r1", "dropoff", 2_000, 6)]),
      // Stays on Crusader.
      contract("r2", "ORS_MA_HaulingMedium", [stop("r2", "pickup", 3_000, null), stop("r2", "dropoff", 4_000, 8)]),
    ],
  };
  const plan = buildHaulingPlan(view as never, data, {
    ship: "MISC Hull C",
    placeNames: { "@1,0,0": "New Babbage", "@2,0,0": "Port Tressler", "@3,0,0": "Orison", "@4,0,0": "Seraphim Station" },
  });
  const trip = plan.trips[0];
  check("the four-stop run plans", !!trip && trip.stops.length === 4,
    trip ? String(trip.stops.length) : "no trip");
  // 25.84 with the fix, 27.84 without. The midpoint separates them and tolerates handling changes.
  check("a name-derived body makes the same-world legs cheaper",
    !!trip && trip.totalMinutes < 26.9, trip ? String(Math.round(trip.totalMinutes * 100) / 100) : "no trip");
}

// ── 🔴 COMMODITY BUYS IN THE SAME ROUTE ────────────────────────────────────
//
// The merged Route sequences whatever the player picked, from either source. What makes that
// cheap is that `hauling-route.ts` was already cargo-agnostic: a buy is a pickup at the shop and a
// drop-off at the buyer, with precedence between them, which is a haul. No second solver.
//
// Three rules are pinned here, and each fails differently:
//   • an unbought pick routes with NO tonnage and the trip says its load figures are a floor;
//   • a bought one carries its real tonnage and the caveat goes away;
//   • a pick at a place the board already visits is ONE landing, not a sixth stop.
{
  const buy = (over: Record<string, unknown> = {}) => ({
    id: "b1", resourceGuid: "accacd33-3a1a-4ec7-8b4a-14b9f028047c", commodity: "Processed Food",
    from: { terminal: "TDD Area 18", body: "ArcCorp", system: "Stanton" },
    to: { terminal: "Baijini Point", body: "ArcCorp", system: "Stanton" },
    buyPrice: 1202, sellPrice: 1506, addedAt: 1, scu: null, boughtAt: null, shopName: null,
    boxScu: null, boxCount: null, purchaseKey: null, autoLoaded: null,
    ...over,
  });
  // The whole scenario set, because a single-contract board solves to no trip at all and every
  // "nothing changed" assertion below would then be true for the most boring reason there is.
  const board = () => viewOf(HAUL_SCENARIOS);

  // POSITIVE FIRST, and it is the control for everything below: a board with no picks is exactly
  // what it was, so any difference the fixture makes is the fixture's.
  const bare = buildHaulingPlan(board(), data, { ship: "CRUS_Starlifter_C2" });
  check("a board with no commodity picks has none, and no trip is caveated",
    bare.trips.length > 0 && bare.buys.length === 0 && bare.trips.every((t) => !t.unknownScu),
    `${bare.trips.length} trip(s), ${bare.trips[0]?.stops.length} stop(s)`);

  // ⚠️ SOLD SOMEWHERE THE BOARD DOES NOT GO. The dev-replay board already visits Baijini Point by
  // name, so a pick selling THERE merges into that landing — which is the next block's subject and
  // would make "two new stops" false here for the right reason. Two fixtures, two rules.
  const AWAY = { terminal: "Port Tressler", body: "microTech", system: "Stanton" };
  const open = buildHaulingPlan(board(), data, { ship: "CRUS_Starlifter_C2", buys: [buy({ to: AWAY })] as never });
  check("🔴 a pick with no tonnage yet is still ROUTED",
    open.buys.length === 1 && open.buys[0].routed === true && open.buys[0].scu === null,
    open.buys[0]?.reason ?? "routed");
  check("...adding two stops to the run", open.trips[0].stops.length === bare.trips[0].stops.length + 2,
    `${bare.trips[0].stops.length} -> ${open.trips[0].stops.length}`);
  check("...with the shop before the buyer, exactly as a pickup precedes its drop-off", (() => {
    const seq = open.trips[0].stops.flatMap((s) => s.actions.filter((a) => a.group === open.buys[0].group).map((a) => a.kind));
    return seq.join(",") === "pickup,dropoff";
  })(), open.trips[0].stops.flatMap((s) => s.actions.filter((a) => a.group === open.buys[0].group).map((a) => a.kind)).join(","));
  check("...and the terminals are named, never numbered 'Site N'",
    open.locationNames[open.buys[0].from.locationId ?? ""] === "TDD Area 18"
    && open.locationNames[open.buys[0].to.locationId ?? ""] === "Port Tressler",
    `${open.locationNames[open.buys[0].from.locationId ?? ""]} -> ${open.locationNames[open.buys[0].to.locationId ?? ""]}`);
  check("...so the naming box never asks about a place the player just chose off a list",
    open.unnamedPlaces.every((u) => u.locationId !== open.buys[0].from.locationId),
    open.unnamedPlaces.map((u) => u.locationId).join(" "));
  // 🔴 THE HONESTY RULE. An unknown quantity is not a zero, and the trip has to say so or the
  // player reads a hold figure that will be wrong the moment they buy.
  check("🔴 the trip says its load figures are a FLOOR", open.trips[0].unknownScu === true);
  check("...and the unknown tonnage adds nothing to the peak",
    open.trips[0].peakScu === bare.trips[0].peakScu,
    `${bare.trips[0].peakScu} -> ${open.trips[0].peakScu}`);

  // ── once the log has said ────────────────────────────────────────────────
  const bought = buildHaulingPlan(board(), data, {
    ship: "CRUS_Starlifter_C2",
    buys: [buy({ scu: 24, boxScu: 8, boxCount: 3, shopName: "TDD_SCShop-001", autoLoaded: true,
                 boughtAt: "2026-08-19T17:43:31.000Z", purchaseKey: "k" })] as never,
  });
  check("🔴 a bought pick carries the tonnage the log stated", bought.buys[0].scu === 24, String(bought.buys[0].scu));
  check("...the caveat is gone, because nothing on the trip is unknown any more",
    bought.trips[0].unknownScu === false);
  check("...and the peak rises by exactly that much",
    bought.trips[0].peakScu === bare.trips[0].peakScu + 24,
    `${bare.trips[0].peakScu} -> ${bought.trips[0].peakScu}`);
  // 🔑 STOW READS THE LOG'S OWN MANIFEST — three boxes of 8, not a partition of 24. This is the
  // half of Sub's ruling that is easy to forget: the real figure "will override it", and the thing
  // it overrides includes what the hold diagram plans against.
  const boughtBoxes = (bought.pack?.placements ?? []).filter((p) => p.group === bought.buys[0].group);
  check("🔴 Stow gets the bought cargo, as the boxes the line stated",
    boughtBoxes.length === 3 && boughtBoxes.every((p) => p.scu === 8),
    `${boughtBoxes.length} box(es): ${boughtBoxes.map((p) => String(p.scu)).join(",")}`);
  // Paired negative: an UNBOUGHT pick has no tonnage, so it has no boxes and must draw none.
  check("...while an unbought pick contributes no boxes at all",
    (open.pack?.placements ?? []).every((p) => p.group !== open.buys[0].group));

  // ── a pick at a place the board already visits is ONE landing ────────────
  // 🔑 This is what "opportunistic" means — buy where you are already going. It falls out of the
  // same name-merge that fixed two markers keying to one spaceport, which is why it needed no
  // proximity rule and no second id space.
  {
    // POSITIVE FIRST: the board really does visit a place called Baijini Point, by the game's own
    // Deliver line. Without this the merge below is "two things that both do not exist agree".
    const boardPlace = Object.entries(bare.locationNames).find(([, n]) => n === "Baijini Point");
    check("the board really visits a place the game NAMED",
      !!boardPlace, boardPlace ? boardPlace.join(" = ") : Object.values(bare.locationNames).join(", "));

    const merged = buildHaulingPlan(board(), data, {
      ship: "CRUS_Starlifter_C2",
      buys: [buy({ to: { terminal: "Baijini Point", body: "ArcCorp", system: "Stanton" } })] as never,
    });
    check("🔴 selling where the board already goes resolves to the board's OWN stop",
      merged.buys[0].to.locationId === boardPlace?.[0],
      `${merged.buys[0].to.locationId} vs ${boardPlace?.[0]}`);
    /* The consequence, and the claim is deliberately narrower than "it costs nothing": ONE end
       merged, so the run costs ONE new landing — the shop — where selling away costs two.
       ⚠️ The first version of this assertion said "no extra landing" and was WRONG, which the
       measurement caught: bare 3, merged 4, away 5. The shop is a place the board does not go, and
       no amount of name-merging changes that. A pick is opportunistic at the end where it overlaps
       and full price at the end where it does not. Both sides are measured so "fewer landings"
       cannot be satisfied by a route that simply lost a stop. */
    const landings = (p: typeof merged) => p.trips[0].stops.filter((s) => !s.sameSpot).length;
    check("...so the run costs ONE new landing, where selling away costs two",
      landings(merged) === landings(bare) + 1 && landings(open) === landings(bare) + 2,
      `bare ${landings(bare)} · merged ${landings(merged)} · away ${landings(open)}`);
    // ⚠️ And the merge must not eat the marker. A buy id carries no coordinates, so if it won the
    // canonical slot the origin snap — which matches the player's read position against marker XYZ
    // — would silently stop resolving at that place.
    check("...and the MARKER id wins the merge, so the place keeps its coordinates",
      (merged.buys[0].to.locationId ?? "").startsWith("@"), merged.buys[0].to.locationId ?? "null");
  }

  // ── a pick that cannot be routed is REPORTED, never dropped ──────────────
  const broken = buildHaulingPlan(board(), data, {
    ship: "CRUS_Starlifter_C2",
    buys: [buy({ id: "b2", to: { terminal: "", body: null, system: null } })] as never,
  });
  check("a pick missing an end is listed with a reason, not silently discarded",
    broken.buys.length === 1 && broken.buys[0].routed === false && !!broken.buys[0].reason,
    broken.buys[0]?.reason ?? "(no reason)");
  check("...and its stops are nowhere in the route",
    broken.trips[0].stops.length === bare.trips[0].stops.length,
    `${broken.trips[0].stops.length} vs ${bare.trips[0].stops.length}`);

  // 🔴 CONTRACTS AND COMMODITIES ARE NEVER CO-RANKED, and the mechanism is that no buy ever gets a
  // payout. Sub ruled out a shared profit-per-hour currency outright; this is what stops one
  // appearing by accident.
  check("🔴 a buy earns the route no payout, so nothing can weigh it against a contract",
    open.rates.projected?.auec === bare.rates.projected?.auec,
    `${bare.rates.projected?.auec} vs ${open.rates.projected?.auec}`);
}

// ── 4.10.2: the Constellation Mk V Centaurus (asked for in Discord, 2026-11-07) ──
// The log names it by class (`RSI_Constellation_Mk5_Centaurus_<entityId>`, seen in Sub's own
// 4.10.2 logs), the picker by display name. Both must land on the flyable hull. 4.10.2 also ships
// a `_Display` showroom twin with the same name and grid; it must not be in the dataset at all,
// or the picker's first-of-each-name dedupe can hand back the showroom hull.
{
  const mk5 = data.ship("RSI_Constellation_Mk5_Centaurus");
  check("the Mk V Centaurus is a hull, 240 SCU", mk5?.totalScu === 240, String(mk5?.totalScu));
  const g = mk5?.grids[0];
  check("...one 6x10x4 grid whose biggest box is 4x8x2 (a 32 SCU box fits, two layers high)",
    mk5?.grids.length === 1 && g?.w === 6 && g.l === 10 && g.h === 4 &&
    g.maxBox?.x === 4 && g.maxBox.y === 8 && g.maxBox.z === 2,
    JSON.stringify(mk5?.grids));
  check("...and its display name resolves to the flyable class",
    data.ship("RSI Constellation Mk V Centaurus")?.className === "RSI_Constellation_Mk5_Centaurus",
    String(data.ship("RSI Constellation Mk V Centaurus")?.className));
  const all = Object.keys(data.ships());
  const constellations = all.filter((k) => k.startsWith("RSI_Constellation_"));
  check("the dataset carries the Constellation family (or the next check is free)",
    constellations.length >= 6, String(constellations.length));
  const display = all.filter((k) => /_display$/i.test(k));
  check("🔴 no showroom _Display hull is in the dataset", display.length === 0, display.join(","));
  const picked = buildHaulingPlan(viewOf(byId("haul-tracked")), data, { ship: "RSI Constellation Mk V Centaurus" });
  check("picking it by name plans against its 240 SCU hold",
    picked.ship?.className === "RSI_Constellation_Mk5_Centaurus" && picked.ship.totalScu === 240 && picked.ship.source === "manual",
    JSON.stringify(picked.ship && { c: picked.ship.className, s: picked.ship.totalScu, src: picked.ship.source }));
}

// ── 4.10.3: the RSI Galaxy with its cargo module (Sub, 2026-11-12) ──
// Measured from the 4.10.3-LIVE.13165946 datacore by tools/build-ships-extra.mjs, which lands in
// data/ships-extra.json and is merged OVER ships.json. Hull: two 2x4x4 rear grids. Cargo module:
// two 4x16x4 bays plus a lift whose own loadout carries a 6x12x2 grid. 🔴 5.0.0-LIVE.13468618 made
// the lift grid 6x12x3 (re-measured by the same tool), so the module is 792 SCU since 5.0, not 720.
{
  const raw = JSON.parse(readFileSync(join(DATA_DIR, "ships.json"), "utf8"));
  // Since 4.10.3 build-ships.mjs emits a Galaxy of its own, but without the module (500 SCU).
  check("ships.json alone has no 792 SCU Galaxy (or the merge checks below are free)",
    raw.ships.RSI_Galaxy?.totalScu !== 792, String(raw.ships.RSI_Galaxy?.totalScu));
  const gx = data.ship("RSI_Galaxy");
  check("the Galaxy is a hull, 792 SCU with the cargo module", gx?.totalScu === 792, String(gx?.totalScu));
  const shape = (gx?.grids ?? []).map((g) => `${g.w}x${g.l}x${g.h}:${g.maxBox?.x}x${g.maxBox?.y}x${g.maxBox?.z}`).join(",");
  check("...five grids: two module bays, the lift, two rear grids, with their box caps",
    shape === "4x16x4:2x8x2,4x16x4:2x8x2,6x12x3:2x8x2,2x4x4:2x4x2,2x4x4:2x4x2", shape);
  const lift = (gx?.grids ?? []).filter((g) => String(g.port).startsWith("hardpoint_lift"));
  const liftScu = lift.reduce((n, g) => n + g.w * g.l * g.h, 0);
  check("...216 SCU of it is on the lift, 576 inside the ship",
    lift.length === 1 && liftScu === 216 && (gx?.totalScu ?? 0) - liftScu === 576, `${liftScu}`);
  const extra = JSON.parse(readFileSync(join(DATA_DIR, "ships-extra.json"), "utf8"));
  check("...and the merge kept every ships.json hull",
    data.counts().ships === new Set([...Object.keys(raw.ships), ...Object.keys(extra.ships)]).size,
    String(data.counts().ships));
  check("its display name resolves to the class",
    data.ship("RSI Galaxy (Cargo Module)")?.className === "RSI_Galaxy",
    String(data.ship("RSI Galaxy (Cargo Module)")?.className));
  // The lift is 12 cells long, so a 32 SCU stick (2x8x2, Y only) fits once per row: 3 on the lift,
  // 8 per module bay, none in the rear grids (capped at 16 SCU). 19 x 32 + 7 x 16 fills 720; the
  // lift's third cell layer (6x12x1, 72 SCU) only takes 1-high boxes, so 36 x 2 SCU fill the rest.
  const G = (gx?.grids ?? []).map((g) => ({ name: String(g.port), w: g.w, l: g.l, h: g.h, maxBox: g.maxBox ?? undefined }));
  const box = (n: number, scu: number, dims: [number, number, number]) =>
    Array.from({ length: n }, () => ({ scu, dims, confidence: "confirmed" as const }));
  const only32 = packCargo(G, itemsFromBoxes(box(22, 32, [2, 8, 2]), "gx"));
  check("...takes at most nineteen 32 SCU boxes (three on the lift)",
    only32.placements.length === 19 && only32.placements.filter((p) => p.grid.startsWith("hardpoint_lift")).length === 3,
    `${only32.placements.length} placed`);
  const full = packCargo(G, itemsFromBoxes([...box(19, 32, [2, 8, 2]), ...box(7, 16, [2, 4, 2]), ...box(36, 2, [1, 2, 1])], "gx"));
  check("...and 19 x 32 + 7 x 16 + 36 x 2 fills all 792", full.fits && full.unplaced.length === 0, `${full.unplaced.length} left`);
  // The log names the ship by class + entity id; the tracker strips the id.
  const tracker = new HaulingTracker();
  const ev = parseMissionEvent(parseLine(
    "<2026-11-12T20:00:00.000Z> [Notice] <Vehicle Control Flow> CVehicleMovementBase::SetDriver: Local client node [1234] requesting control token for 'RSI_Galaxy_987654321' [987654321] [Team_CGP4][Vehicle]"));
  if (ev) tracker.apply(ev);
  const fromLog = buildHaulingPlan(tracker.view(), data);
  check("flying one (from the log) plans against its 792 SCU hold",
    fromLog.ship?.className === "RSI_Galaxy" && fromLog.ship.totalScu === 792,
    JSON.stringify(fromLog.ship && { c: fromLog.ship.className, s: fromLog.ship.totalScu, src: fromLog.ship.source }));
}

// ── 4.10.3: the Anvil Liberator (Sub, 2026-11-12) ──
// Three grids straight off the hull, all loadout-by-UUID, so build-ships.mjs sees none of them.
// The odd one is the hangar: 5 cells long with a 16 SCU cap, so 16s fill 64 of its 80 SCU and the
// last 1-cell strip only takes 2 SCU boxes or smaller.
{
  const raw = JSON.parse(readFileSync(join(DATA_DIR, "ships.json"), "utf8"));
  // Since 4.10.3 build-ships.mjs emits the Liberator too, under its own port names; the
  // hardpoint_* names asserted below only come from ships-extra.json, so the merge must win.
  check("ships.json alone has no hardpoint-named Liberator (or the checks below are free)",
    !(raw.ships.ANVL_Liberator?.grids ?? []).some((g: { port?: string }) => String(g.port).startsWith("hardpoint_")),
    (raw.ships.ANVL_Liberator?.grids ?? []).map((g: { port?: string }) => g.port).join(","));
  const lib = data.ship("ANVL_Liberator");
  const shape = (lib?.grids ?? []).map((g) => `${g.port}:${g.w}x${g.l}x${g.h}:${g.maxBox?.x}x${g.maxBox?.y}x${g.maxBox?.z}`).join(",");
  check("the Liberator is 400 SCU in three grids, with their box caps",
    lib?.totalScu === 400 && shape ===
      "hardpoint_cargo_garage_a:6x8x4:2x8x2,hardpoint_cargo_garage_b:4x8x4:2x8x2,hardpoint_cargo_hangar:4x5x4:2x4x2",
    `${lib?.totalScu} ${shape}`);
  check("its display name resolves to the class",
    data.ship("Anvil Liberator")?.className === "ANVL_Liberator", String(data.ship("Anvil Liberator")?.className));
  const G = (lib?.grids ?? []).map((g) => ({ name: String(g.port), w: g.w, l: g.l, h: g.h, maxBox: g.maxBox ?? undefined }));
  const box = (n: number, scu: number, dims: [number, number, number]) =>
    Array.from({ length: n }, () => ({ scu, dims, confidence: "confirmed" as const }));
  const only32 = packCargo(G, itemsFromBoxes(box(14, 32, [2, 8, 2]), "lib"));
  check("...takes at most ten 32 SCU boxes, none of them in the hangar",
    only32.placements.length === 10 && !only32.placements.some((p) => p.grid === "hardpoint_cargo_hangar"),
    `${only32.placements.length} placed`);
  const only16 = packCargo(G, itemsFromBoxes(box(30, 16, [2, 4, 2]), "lib"));
  const hangar16 = only16.placements.filter((p) => p.grid === "hardpoint_cargo_hangar").reduce((n, p) => n + p.scu, 0);
  check("...the hangar takes only 64 SCU of 16s (a 1-cell strip is left over)", hangar16 === 64, String(hangar16));
  const full = packCargo(G, itemsFromBoxes([...box(10, 32, [2, 8, 2]), ...box(4, 16, [2, 4, 2]), ...box(8, 2, [1, 2, 1])], "lib"));
  check("...and 10 x 32 + 4 x 16 + 8 x 2 fills all 400", full.fits && full.unplaced.length === 0, `${full.unplaced.length} left`);
}

// 🔑 A class name's CASE is not stable across builds: 5.0.0-PTU.13340069 emits `argo_mpuv_1t`
// where 4.10.3 said `ARGO_MPUV_1T`. The lookup must not care which build's spelling it is given.
{
  const exact = data.ship("RSI_Constellation_Mk5_Centaurus");
  check("a class looked up in another case resolves to the same hull",
    !!exact && data.ship("rsi_constellation_mk5_centaurus") === exact && data.ship("RSI_CONSTELLATION_MK5_CENTAURUS") === exact,
    String(data.ship("rsi_constellation_mk5_centaurus")?.className));
}

// The bundle really is on disk where the server will look for it.
check("the shipped orders file is the schema this module reads",
  JSON.parse(readFileSync(join(DATA_DIR, "hauling-orders.json"), "utf8")).schema === "sc-hauling-orders/1");

console.log(failures ? `\n${failures} FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
