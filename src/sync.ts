/**
 * Pushes the player's collected blueprints + currently-tracked mission to their
 * subliminal.gg account (the /blueprints collection tracker). Bearer-authed with a
 * device token the player mints on the site ("Connect the desktop tracker").
 *
 * Snapshot model: every push sends the FULL current set as an authoritative replace
 * (the server swaps the log-sourced collection for it), so a corrected resync fixes
 * any earlier over-count instead of only ever adding. A provider supplies the fresh
 * snapshot at flush time, so frequent state changes just markDirty() cheaply.
 *
 * Offline-safe: debounced, retries on the next tick, disables on a rejected token,
 * never throws into the caller.
 */
import { isLiveEnvTag } from "./game-env.js";

const SYNC_PATH = "/api/sc/sync";
const DEBOUNCE_MS = 1500;

/** How the app says a blueprint was acquired, as sent to subliminal.gg.
 *  ⚠️ `"fab"` is NEWER than the site — a deployed site that doesn't know it must not
 *  reject the whole snapshot. Confirm `/api/sc/sync` tolerates unknown source values
 *  before shipping an app build that emits it. */
export type SyncSource = "in-game" | "manual" | "fab" | "default";

export interface SyncSnapshot {
  /** Collected blueprints as { uuid, unlockedAt, source }. unlockedAt = ISO in-game
   *  unlock time, or null when unknown (server falls back to when it first saw it).
   *  source = how it was acquired — see SyncSource. */
  got: { uuid: string; unlockedAt: string | null; source: SyncSource }[];
  mission: { debugName: string; patch: string } | null;
  /** The game server the log belongs to (`Environment:` in the Game.log header): null or "PUB" is
   *  LIVE, anything else is a test server. 🔑 PTU MODE: a non-LIVE snapshot is NEVER sent — the
   *  website holds the LIVE collection only (Sub, 2026-12-04). Sent in the body too, so the site
   *  can refuse one even from a build that skipped this gate. */
  env: string | null;
}

export class SiteSync {
  private readonly baseUrl: string;
  private token = "";
  private enabled = false;
  private provider: (() => SyncSnapshot) | null = null;

  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushing = false;
  /** Logged once per PTU stretch, not once per change. */
  private heldForTestServer = false;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  /** Set/replace credentials. Returns whether sync is now active. */
  configure(token: string, enabled: boolean): boolean {
    this.token = (token ?? "").trim();
    // 🔑 SC_NO_SYNC is a HARD refusal, not a default — it exists for the throwaway-profile launch
    // (npm run dev:fresh) used to walk through first-run setup. Every push is an authoritative
    // full replace, so a fresh profile with a real token pasted into the wizard would upload an
    // EMPTY collection and wipe the real one server-side. Enforced here, at the one place sync can
    // be switched on, rather than at any of the call sites that reach it.
    this.enabled = enabled && process.env.SC_NO_SYNC !== "1";
    if (enabled && !this.enabled) console.log("[sync] refused: SC_NO_SYNC=1 (throwaway profile)");
    return this.active;
  }

  /** Supplies the current full snapshot at flush time (computed lazily). */
  setProvider(fn: () => SyncSnapshot): void {
    this.provider = fn;
  }

  get active(): boolean {
    return this.enabled && this.token.length > 0 && !!this.provider;
  }

  /** Mark state as changed; a debounced flush will push the latest snapshot. */
  markDirty(): void {
    if (!this.active) return;
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, DEBOUNCE_MS);
  }

  private async flush(): Promise<void> {
    if (!this.active || this.flushing || !this.dirty) return;
    this.flushing = true;
    this.dirty = false;
    const snap = this.provider!();
    // 🔑 PTU MODE. Every push is an authoritative REPLACE, so a test-server snapshot would not only
    // add PTU unlocks to the website — it would swap the player's whole LIVE collection for it.
    // Dropped here, at the one place a push is built, rather than at any of the call sites. The
    // tracker emits "change" when the log flips back to LIVE, which marks this dirty again.
    if (!isLiveEnvTag(snap.env)) {
      if (!this.heldForTestServer) console.log(`[sync] held: the game is on ${snap.env}, not LIVE — nothing is sent to subliminal.gg`);
      this.heldForTestServer = true;
      this.flushing = false;
      return;
    }
    this.heldForTestServer = false;
    try {
      const res = await fetch(`${this.baseUrl}${SYNC_PATH}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify({
          got: snap.got,
          replace: true, // authoritative full-state — server swaps the log collection
          currentMission: snap.mission?.debugName ?? "",
          patch: snap.mission?.patch ?? "",
          env: snap.env ?? "PUB",
        }),
      });
      if (res.status === 401) {
        console.error("[sync] subliminal.gg rejected the token (401) — re-paste it in config.");
        this.enabled = false;
      } else if (!res.ok) {
        console.error(`[sync] subliminal.gg returned ${res.status}`);
        this.dirty = true; // retry
      }
    } catch {
      this.dirty = true; // offline — retry on next schedule
    } finally {
      this.flushing = false;
      if (this.active && this.dirty) {
        this.timer = setTimeout(() => {
          this.timer = null;
          void this.flush();
        }, DEBOUNCE_MS);
      }
    }
  }
}
