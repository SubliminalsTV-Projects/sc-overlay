/**
 * Guild Contracts — the 5.0 guild halls' Career Board contracts, and what the log says you did
 * with them. Sub's pick from the mockups (2026-12-20): its own widget, because guild standing is
 * a long grind like factions, not a timed event.
 *
 * What it knows comes from two places and nothing else:
 *  - data/guild-contracts.json (tools/build-guild-contracts.mjs): every Career Board contract,
 *    its guild and hall, the rank NAME it asks for, payout, blueprint count and retake wait.
 *  - game.log: a contract is ACCEPTED when its objective marker appears (generator name ends in
 *    `_CareerBoard`; the marker is the one accept signal that fires for every contract), and
 *    COMPLETED when MissionEnded says MISSION_STATE_COMPLETED for that missionId.
 *
 * 🔑 YOUR RANK IS INFERRED, AND ONLY EVER AS A FLOOR. The game never writes rep to the log and the
 * files give no rep per Career Board contract. What IS certain: finishing a contract that asks
 * for "Guild Member" means you held at least Guild Member. So each hall shows the highest rank
 * any finished contract needed, labelled "at least", and nothing above it.
 *
 * 🔑 COMPLETIONS ARE COUNTED ONCE PER missionId, persisted. The sidecar replays the current log
 * and rotated backups at every start, so without the guard every restart would count the same
 * contracts again.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { MissionEvent } from "./missions-parser.js";

export interface GuildLadderRank { name: string; minRep: number | null }
export interface GuildHallDef { name: string; ladderScope: string | null; ladder: GuildLadderRank[]; contracts: string[] }
export interface GuildDef { slug: string; name: string; halls: GuildHallDef[] }
export interface GuildContractDef {
  guild: string; hall: string; title: string;
  /** Index into the hall's ladder of the rank this contract asks for; null when the file has none. */
  rank: number | null;
  payout: number | null; estimated: boolean; blueprints: number; retakeMin: number | null; where: string[];
}
export interface GuildData {
  schema: string; version: string | null; changelist: string | null;
  guilds: GuildDef[]; generators: Record<string, string>; contracts: Record<string, GuildContractDef>;
}

export interface GuildContractView extends GuildContractDef { key: string; done: number }
export interface GuildHallView {
  name: string;
  ladder: GuildLadderRank[];
  /** Rep numbers on the ladder are real only when one ladder in the files fits the hall. */
  ladderKnown: boolean;
  completed: number;
  /** Highest rank a finished contract needed: you hold AT LEAST this. Null = nothing finished. */
  atLeast: { index: number; name: string; minRep: number | null } | null;
  next: { name: string; minRep: number | null } | null;
  contracts: GuildContractView[];
}
export interface GuildView {
  version: string | null;
  guilds: { slug: string; name: string; completed: number; halls: GuildHallView[] }[];
  /** Career Board contracts you hold right now, newest first. */
  active: (GuildContractView & { missionId: string })[];
  /** Accepted Career Board contracts this app's list doesn't have (a newer patch). */
  unknownActive: { missionId: string; key: string; guild: string | null }[];
}

const STATE_VERSION = 1;
const COUNTED_CAP = 5000;

export function isCareerBoard(generator: string | null | undefined): boolean {
  return !!generator && generator.endsWith("_CareerBoard");
}

export class GuildContracts {
  private data: GuildData | null = null;
  private completed = new Map<string, number>();
  private counted: string[] = [];
  private countedSet = new Set<string>();
  /** missionId -> contractKey, for Career Board contracts seen accepted and not yet ended. */
  private active = new Map<string, { key: string; generator: string }>();
  private statePath: string;

  constructor(opts: { dataDir: string; statePath: string }) {
    this.statePath = opts.statePath;
    this.reloadData(opts.dataDir);
    this.loadState();
  }

  reloadData(dataDir: string): void {
    try {
      const p = join(dataDir, "guild-contracts.json");
      this.data = existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as GuildData) : null;
    } catch {
      this.data = null; // a broken file is an empty widget, never a crashed sidecar
    }
  }

  apply(ev: MissionEvent): boolean {
    if (ev.kind === "marker") {
      if (!isCareerBoard(ev.generator) || this.active.has(ev.missionId)) return false;
      this.active.set(ev.missionId, { key: ev.contractKey, generator: ev.generator });
      return true;
    }
    if (ev.kind === "end") {
      const a = this.active.get(ev.missionId);
      if (!a) return false;
      this.active.delete(ev.missionId);
      if (ev.state.includes("COMPLETED") && !this.countedSet.has(ev.missionId)) {
        this.completed.set(a.key, (this.completed.get(a.key) ?? 0) + 1);
        this.countedSet.add(ev.missionId);
        this.counted.push(ev.missionId);
        if (this.counted.length > COUNTED_CAP) this.countedSet.delete(this.counted.shift()!);
        this.saveState();
      }
      return true;
    }
    return false;
  }

  view(): GuildView {
    const d = this.data;
    const contractView = (key: string): GuildContractView | null => {
      const c = d?.contracts[key];
      return c ? { ...c, key, done: this.completed.get(key) ?? 0 } : null;
    };
    const guilds = (d?.guilds ?? []).map((g) => {
      const halls = g.halls.map((h): GuildHallView => {
        const contracts = h.contracts.map(contractView).filter((c): c is GuildContractView => !!c);
        let top = -1;
        for (const c of contracts) if (c.done && c.rank != null && c.rank > top) top = c.rank;
        const at = top >= 0 ? h.ladder[top] : null;
        const nx = top >= 0 ? h.ladder[top + 1] ?? null : null;
        return {
          name: h.name,
          ladder: h.ladder,
          ladderKnown: !!h.ladderScope,
          completed: contracts.reduce((n, c) => n + c.done, 0),
          atLeast: at ? { index: top, name: at.name, minRep: at.minRep } : null,
          next: nx,
          contracts,
        };
      });
      return { slug: g.slug, name: g.name, completed: halls.reduce((n, h) => n + h.completed, 0), halls };
    });
    const active: GuildView["active"] = [];
    const unknownActive: GuildView["unknownActive"] = [];
    for (const [missionId, a] of [...this.active].reverse()) {
      const c = contractView(a.key);
      if (c) active.push({ ...c, missionId });
      else unknownActive.push({ missionId, key: a.key, guild: d?.generators[a.generator] ?? null });
    }
    return { version: d?.version ?? null, guilds, active, unknownActive };
  }

  private loadState(): void {
    try {
      const j = JSON.parse(readFileSync(this.statePath, "utf8"));
      // Additive fields only ever: read what is there and default the rest. Never wipe on a
      // version mismatch (see the skill's STATE_VERSION rule).
      for (const [k, n] of Object.entries(j?.completed ?? {})) if (typeof n === "number" && n > 0) this.completed.set(k, n);
      for (const id of Array.isArray(j?.counted) ? j.counted : []) if (typeof id === "string" && !this.countedSet.has(id)) { this.countedSet.add(id); this.counted.push(id); }
    } catch { /* no file yet */ }
  }

  private saveState(): void {
    try {
      mkdirSync(dirname(this.statePath), { recursive: true });
      writeFileSync(this.statePath, JSON.stringify({ v: STATE_VERSION, completed: Object.fromEntries(this.completed), counted: this.counted }));
    } catch { /* read-only profile: the count lives for this session */ }
  }
}
