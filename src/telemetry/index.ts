// Star Citizen 5.0 game telemetry, as one service the sidecar owns.
//
//   schema.ts  reads the feed's schema out of the player's own StarCitizen.exe (cached per build)
//   proto.ts   decodes frames with it (no protobuf dependency)
//   stream.ts  the read-only gRPC connection, passphrase, and refusal handling
//   state.ts   the facts the overlay uses, with change events and `active()`
//
// 🔑 TELEMETRY IS AN UPGRADE, NEVER A REQUIREMENT. Without a passphrase nothing here runs and the
// app reads the game log exactly as it always has. With one, telemetry wins while frames arrive and
// the log takes over the moment they stop (see state.ts).
import { decode, type Schema } from "./proto.js";
import { loadSchema } from "./schema.js";
import { TelemetryLink, type LinkStatus, type StreamOptions } from "./stream.js";
import { TelemetryState } from "./state.js";

export { TelemetryState, STALE_MS } from "./state.js";
export type { TeleShip, TeleLocation, TeleContract, TeleGameState } from "./state.js";

const RESPONSE = "sc.game.telemetry.v1.TelemetryStreamResponse";

export interface TelemetryOptions {
  cacheDir: string;
  port?: number;
  log?: (s: string) => void;
  /** Tests shorten the retry delays. */
  retryMs?: StreamOptions["retryMs"];
}

/** What the Settings page shows. Carries no passphrase. */
export interface TelemetryStatus {
  enabled: boolean;
  link: LinkStatus["state"];
  detail: string | null;
  active: boolean;
  frames: number;
  lastFrameAgoMs: number | null;
  schema: { ok: boolean; build: string | null; error: string | null };
  /** What it is reading right now, so the player can see it working. */
  live: { gameState: string | null; ship: string | null; place: string | null; player: string | null } | null;
}

export class Telemetry {
  readonly state = new TelemetryState();
  private readonly link: TelemetryLink;
  private schema: Schema | null = null;
  private schemaInfo: TelemetryStatus["schema"] = { ok: false, build: null, error: null };
  private schemaFor = "";
  private passphrase = "";
  private logPath = "";
  private decodeErrors = 0;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(private readonly opt: TelemetryOptions) {
    this.link = new TelemetryLink({
      port: opt.port,
      log: opt.log,
      retryMs: opt.retryMs,
      onFrame: (msg, now) => this.onFrame(msg, now),
      // A lost stream may come back as a different session (game restarted, another character), so
      // forget what the last one said rather than diff the next balance against it.
      onState: (s) => { if (s.state !== "connected" && s.state !== "connecting") this.state.reset(); },
    });
    // Tells consumers when telemetry goes quiet, so the log can take over without waiting for a frame.
    this.timer = setInterval(() => this.state.tick(), 250);
    this.timer.unref?.();
  }

  /** Apply the current config. Cheap when nothing changed. */
  async configure(passphrase: string, logPath: string): Promise<void> {
    this.passphrase = (passphrase ?? "").trim();
    this.logPath = logPath ?? "";
    if (!this.passphrase) { this.link.stop(); return; }
    // The schema belongs to the install the log path points at, so a repointed log reloads it.
    if (!this.schema || this.schemaFor !== this.logPath) {
      const r = await loadSchema(this.logPath, this.opt.cacheDir);
      this.schemaFor = this.logPath;
      if (r.ok) {
        this.schema = r.schema;
        this.schemaInfo = { ok: true, build: r.build, error: null };
        (this.opt.log ?? console.log)(`[telemetry] schema ${r.from}${r.build ? ` (game ${r.build})` : ""}`);
      } else {
        this.schema = null;
        this.schemaInfo = { ok: false, build: null, error: r.error };
        (this.opt.log ?? console.log)(`[telemetry] no schema: ${r.error}`);
      }
    }
    if (!this.schema || !this.passphrase) { this.link.stop(); return; }
    this.link.setPassphrase(this.passphrase);
  }

  /** True while frames are arriving. Ask at the moment a value is needed; never cache it. */
  active(now = Date.now()): boolean { return this.state.active(now); }

  stop(): void { clearInterval(this.timer); this.link.stop(); }

  private onFrame(msg: Buffer, now: number): void {
    if (!this.schema) return;
    let f;
    try { f = decode(this.schema, RESPONSE, msg); }
    catch (e) {
      // One line, then quiet: a schema that no longer fits the feed would otherwise log 20 times a second.
      if (this.decodeErrors++ === 0) (this.opt.log ?? console.log)(`[telemetry] cannot decode a frame: ${(e as Error)?.message ?? e}`);
      return;
    }
    this.state.apply(f, now);
  }

  status(now = Date.now()): TelemetryStatus {
    const s = this.link.status;
    const st = this.state;
    const active = st.active(now);
    const place = st.location?.hierarchy.map((h) => h.name).filter(Boolean).join(" › ") || null;
    return {
      enabled: !!this.passphrase,
      link: s.state,
      detail: s.detail,
      active,
      frames: s.frames,
      lastFrameAgoMs: s.lastFrameAt ? now - s.lastFrameAt : null,
      schema: this.schemaInfo,
      live: active ? { gameState: st.gameState, ship: st.ship?.name || st.ship?.className || null, place, player: st.playerName || null } : null,
    };
  }
}
