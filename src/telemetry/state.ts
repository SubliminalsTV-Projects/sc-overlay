// What the overlay takes from a telemetry frame: the few facts the log also provides (or used to),
// digested into stable shapes, with a change event per fact.
//
// 🔑 TELEMETRY WINS ONLY WHILE IT IS LIVE. `active()` is true while frames keep arriving; the moment
// they stop (game closed, telemetry switched off, passphrase regenerated) every consumer falls back
// to what the log says, mid-session, with nothing to reset. Consumers therefore ask
// `active()` at the moment they need a value rather than caching "we have telemetry".
import { EventEmitter } from "node:events";
import type { Decoded } from "./proto.js";

/** How long without a frame before telemetry stops counting as live. The feed runs at ~20 Hz. */
export const STALE_MS = 3_000;

export interface TeleShip { className: string; name: string; manufacturer: string; type: string }
export interface TeleLocation {
  /** Outermost first: system, planet, moon, then the local place. `id` is the stable record name. */
  hierarchy: { id: string; name: string }[];
  jurisdiction: { id: string; name: string } | null;
  armistice: boolean;
}
export interface TeleContract {
  revision: number;
  contractId: string;
  title: string;
  giver: string;
  objective: string | null;
  done: number;
  total: number;
  endsAt: number | null;
}
export type TeleGameState = "FRONT_END" | "LOADING" | "IN_GAME" | null;

const strip = (v: unknown, prefix: string): string => String(v ?? "").replace(prefix, "");
const obj = (v: unknown): Decoded | null => (v && typeof v === "object" && !Array.isArray(v) ? v as Decoded : null);
const name = (v: unknown) => { const o = obj(v); return o ? { id: String(o.id ?? ""), name: String(o.display_name ?? "") } : null; };

/** Events: "ship" (TeleShip|null) · "game" (state, menuOpen) · "location" (TeleLocation|null) ·
 *  "contract" (TeleContract|null) · "uec" (balance, previous) · "event" (type string) ·
 *  "active" (boolean). */
export class TelemetryState extends EventEmitter {
  lastFrameAt = 0;
  ship: TeleShip | null = null;
  gameState: TeleGameState = null;
  menuOpen = false;
  gameMode = "";
  playerName = "";
  uec: number | null = null;
  operatorMode = "";
  location: TeleLocation | null = null;
  contract: TeleContract | null = null;
  shard: string | null = null;
  private wasActive = false;

  constructor(private readonly now: () => number = Date.now) { super(); }

  /** True while frames are arriving. */
  active(now = this.now()): boolean { return this.lastFrameAt > 0 && now - this.lastFrameAt < STALE_MS; }

  /** Call on a timer (and from tests) so consumers hear the moment telemetry goes quiet. */
  tick(now = this.now()): void {
    const a = this.active(now);
    if (a !== this.wasActive) { this.wasActive = a; this.emit("active", a); }
  }

  /** Forget everything (the stream is gone and a later one may be a different session). */
  reset(): void {
    this.ship = null; this.gameState = null; this.menuOpen = false; this.gameMode = "";
    this.playerName = ""; this.uec = null; this.operatorMode = ""; this.location = null;
    this.contract = null; this.shard = null; this.lastFrameAt = 0;
    this.tick();
  }

  apply(f: Decoded, now = this.now()): void {
    this.lastFrameAt = now;
    this.tick(now);

    const game = obj(f.game);
    if (game) {
      const st = (strip(game.state, "GAME_STATE_") || null) as TeleGameState;
      const menu = game.menu_open === true;
      if (st !== this.gameState || menu !== this.menuOpen) {
        this.gameState = st; this.menuOpen = menu;
        this.emit("game", st, menu);
      }
      this.gameMode = String(game.game_mode ?? "");
      const dbg = obj(game.debug);
      this.shard = dbg ? String(dbg.shard_id ?? "") || null : null;
    }

    // The vehicle frame exists only while the player CONTROLS a vehicle (pilot or another
    // controlling seat). A passenger, or someone walking around inside their ship, has none, so its
    // absence is "not controlling", never "not aboard". Consumers decide what that means.
    const vs = obj(obj(f.vehicle)?.state);
    const ship: TeleShip | null = vs && vs.class_name
      ? { className: String(vs.class_name), name: String(vs.name ?? ""), manufacturer: String(vs.manufacturer ?? ""), type: strip(vs.type, "VEHICLE_TYPE_") }
      : null;
    if (JSON.stringify(ship) !== JSON.stringify(this.ship)) { this.ship = ship; this.emit("ship", ship); }

    const actor = obj(f.actor);
    const as = obj(actor?.state);
    if (as) {
      if (as.player_name) this.playerName = String(as.player_name);
      this.operatorMode = strip(as.operator_mode, "ACTOR_OPERATOR_MODE_");
      if (typeof as.uec_balance === "number" && as.uec_balance !== this.uec) {
        const prev = this.uec;
        this.uec = as.uec_balance;
        this.emit("uec", as.uec_balance, prev);
      }
      const loc = obj(as.location);
      const hier = Array.isArray(loc?.hierarchy) ? (loc!.hierarchy as unknown[]).map(name).filter((x): x is { id: string; name: string } => !!x) : [];
      const location: TeleLocation | null = hier.length
        ? { hierarchy: hier, jurisdiction: name(loc?.jurisdiction), armistice: loc?.armistice_zone === true }
        : null;
      if (JSON.stringify(location) !== JSON.stringify(this.location)) { this.location = location; this.emit("location", location); }

      // Details come once per revision; keep the last ones until the revision changes or tracking stops.
      const tc = obj(as.tracked_contract);
      if (!tc) {
        if (this.contract) { this.contract = null; this.emit("contract", null); }
      } else {
        const rev = Number(tc.revision ?? 0);
        const d = obj(tc.details);
        if (d) {
          const next: TeleContract = {
            revision: rev,
            contractId: String(d.contract_id ?? ""),
            title: String(d.title ?? ""),
            giver: String(d.giver_name ?? ""),
            objective: objectiveText(d.current_objective),
            done: Number(d.objectives_completed ?? 0),
            total: Number(d.objectives_total ?? 0),
            endsAt: typeof d.ends_at_unix_ms === "number" ? d.ends_at_unix_ms : null,
          };
          if (JSON.stringify(next) !== JSON.stringify(this.contract)) { this.contract = next; this.emit("contract", next); }
        } else if (this.contract && this.contract.revision !== rev) {
          // A new revision whose details have not arrived yet: keep the old ones, note the revision.
          this.contract = { ...this.contract, revision: rev };
        }
      }
    }

    const evs = obj(f.events)?.events;
    if (Array.isArray(evs)) for (const e of evs) { const t = strip(obj(e)?.type, "GAME_EVENT_TYPE_"); if (t) this.emit("event", t); }
  }
}

/** ContractObjective.text ("Deliver 3/5 boxes to Area18"), or null when no objective is visible. */
function objectiveText(v: unknown): string | null {
  const t = obj(v)?.text;
  return typeof t === "string" && t ? t : null;
}
