#!/usr/bin/env node
// Build data/guild-contracts.json for the Guild Contracts widget from one patch's datasets.
//
//   node tools/build-guild-contracts.mjs <datasets dir> [out file]
//
// <datasets dir> holds blueprints.<cl>.json, mission-extra.<cl>.json and rep-scopes.<cl>.json
// (an SC-Data-Mirror `datasets/` folder or a /sc-data build folder). The app bundles only the
// small result, never mission-extra (6.7 MB).
//
// 🔑 A guild is not a field anywhere in the game data. It is the folder the contract generator
// sits in: contracts/contractgenerator/<guild>_guild/<org>/..._careerboard.xml. The HALL is the
// org folder, named by its busiest giver (the giver is null on all of Adagio and some of FTL).
// 🔑 Career Board contracts carry no reputationGained, so nothing here claims rep per contract.
// The same rules as subliminal.gg's lib/sc-blueprints/guilds.ts, so the app and /guilds agree.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dir, out = "data/guild-contracts.json"] = process.argv.slice(2);
if (!dir) { console.error("usage: build-guild-contracts.mjs <datasets dir> [out]"); process.exit(2); }

const pick = (name) => {
  const f = readdirSync(dir).filter((n) => new RegExp(`^${name}\\.\\d+\\.json$`).test(n)).sort().pop();
  if (!f) throw new Error(`no ${name}.<cl>.json in ${dir}`);
  return JSON.parse(readFileSync(join(dir, f), "utf8"));
};
const bp = pick("blueprints");
const extra = pick("mission-extra");
const reps = pick("rep-scopes");

const GUILDS = [
  ["mercenary_guild", "mercenary", "Mercenary"],
  ["interstellartransport_guild", "transport", "Transport"],
  ["unitedresourceworkers_guild", "resource", "Resource Workers"],
  ["academyofsciences_guild", "science", "Science"],
];
const titleCase = (s) => s.replace(/\b[a-z]/g, (c) => c.toUpperCase());

// Rep scopes each giver's OTHER missions pay into: the tie-break when several ladders fit.
const scopeUse = new Map();
for (const m of Object.values(bp.missions)) {
  if (!m.giver) continue;
  const u = scopeUse.get(m.giver) ?? new Map();
  scopeUse.set(m.giver, u);
  for (const r of m.reputationGained ?? []) if (r.scope) u.set(r.scope, (u.get(r.scope) ?? 0) + 1);
}

const halls = new Map(); // `${folder}/${org}` -> { folder, org, givers: Map, contracts: [] }
for (const [key, m] of Object.entries(bp.missions)) {
  if (!m.generatorClass?.endsWith("_CareerBoard")) continue;
  const x = extra.missions[key];
  if (!x?.file || x.notForRelease) continue;
  const parts = x.file.split("/");
  const folder = parts.find((p) => p.endsWith("_guild"));
  if (!folder) continue;
  const org = parts[parts.indexOf(folder) + 1] ?? "unknown";
  const id = `${folder}/${org}`;
  const h = halls.get(id) ?? { folder, org, givers: new Map(), contracts: [] };
  halls.set(id, h);
  if (m.giver) h.givers.set(m.giver, (h.givers.get(m.giver) ?? 0) + 1);
  const items = new Set();
  for (const pool of Object.values(m.pools ?? {})) for (const e of pool) items.add(e.item);
  h.contracts.push({
    key,
    title: m.title || key,
    needs: x.standing?.min ?? null,
    payout: m.payout?.max ?? m.payout?.min ?? null,
    estimated: !!m.payoutCalculated,
    blueprints: items.size,
    retakeMin: x.repeat?.personalCooldownMin ?? null,
    where: m.where ?? [],
    gen: m.generatorClass,
  });
}

function ladderFor(contracts, used) {
  let fits = Object.entries(reps.scopes ?? {}).filter(([, s]) =>
    contracts.every((c) => !c.needs || s.ranks?.some((r) => r.name === c.needs)));
  if (fits.length > 1 && used) {
    const top = Math.max(...fits.map(([k]) => used.get(k) ?? 0));
    if (top > 0) fits = fits.filter(([k]) => (used.get(k) ?? 0) === top);
  }
  if (fits.length === 1) return { scope: fits[0][0], ladder: fits[0][1].ranks.map((r) => ({ name: r.name, minRep: r.minRep })) };
  const names = [];
  for (const c of contracts) if (c.needs && !names.includes(c.needs)) names.push(c.needs);
  return { scope: null, ladder: names.map((name) => ({ name, minRep: null })) };
}

const guilds = [];
const contracts = {};
const generators = {};
for (const [folder, slug, name] of GUILDS) {
  const list = [...halls.values()].filter((h) => h.folder === folder);
  if (!list.length) continue;
  const hallOut = [];
  for (const h of list) {
    const hallName = [...h.givers].sort((a, b) => b[1] - a[1])[0]?.[0] ?? titleCase(h.org);
    h.contracts.sort((a, b) => (a.payout ?? 0) - (b.payout ?? 0) || a.title.localeCompare(b.title));
    const { scope, ladder } = ladderFor(h.contracts, scopeUse.get(hallName));
    // Contracts in ladder order of the rank they need, then by payout.
    const rankOf = (c) => (c.needs ? ladder.findIndex((r) => r.name === c.needs) : -1);
    h.contracts.sort((a, b) => rankOf(a) - rankOf(b) || (a.payout ?? 0) - (b.payout ?? 0));
    for (const c of h.contracts) {
      contracts[c.key] = {
        guild: slug, hall: hallName, title: c.title, rank: rankOf(c) >= 0 ? rankOf(c) : null,
        payout: c.payout, estimated: c.estimated, blueprints: c.blueprints, retakeMin: c.retakeMin, where: c.where,
      };
      generators[c.gen] = slug;
    }
    hallOut.push({ name: hallName, ladderScope: scope, ladder, contracts: h.contracts.map((c) => c.key) });
  }
  hallOut.sort((a, b) => a.name.localeCompare(b.name));
  guilds.push({ slug, name, halls: hallOut });
}

const result = {
  schema: "guild-contracts/1",
  version: bp.version ?? null,
  changelist: bp.changelist ?? null,
  guilds,
  // generatorClass -> guild slug, so a Career Board contract this file does not list (a newer
  // patch) can still be placed in its guild instead of vanishing.
  generators,
  contracts,
};
writeFileSync(out, JSON.stringify(result) + "\n");
console.log(`${out}: ${Object.keys(contracts).length} contracts, ${guilds.map((g) => `${g.name} ${g.halls.length} halls`).join(", ")} (${result.version})`);
