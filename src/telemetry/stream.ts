// The connection to Star Citizen's 5.0 telemetry feed: one gRPC server stream on 127.0.0.1:2942.
//
// Rules this module keeps (dev-sc-overlay references/game-telemetry.md):
//   • READ-ONLY. It opens the one server-streaming call and nothing else. It never lists or triggers
//     game actions.
//   • LOOPBACK ONLY, and nothing here re-serves the raw frames.
//   • THE PASSPHRASE IS THE PLAYER'S SECRET. It goes into the `authorization` header and nowhere
//     else: not into a log line, an error message, a status object or a diagnostics report.
//   • ONE TRY ON A WRONG PASSPHRASE. UNAUTHENTICATED stops all dialing until the passphrase changes,
//     because a burst of wrong passphrases makes the game refuse EVERY client (StarDeck, SC FFB) for
//     up to a second. The game also answers UNAUTHENTICATED when the player regenerates it, which
//     needs the same fix: type in the new one.
//
// gRPC is spoken directly over node:http2: one POST, a 5-byte length prefix per message.
import http2 from "node:http2";

const METHOD = "/sc.game.telemetry.v1.GameTelemetryService/TelemetryStream";

/** Where the connection stands, in words the Settings page can show as they are. */
export type LinkState =
  | "off"              // no passphrase set: telemetry is not used
  | "waiting"          // the game is not running, or its telemetry port is closed
  | "connecting"
  | "connected"        // frames are arriving
  | "no-passphrase-in-game" // the game has none yet (UNAVAILABLE): Game Telemetry is off or never set up
  | "wrong-passphrase" // UNAUTHENTICATED: stopped until the passphrase is changed
  | "busy";            // RESOURCE_EXHAUSTED: the game is refusing everyone for a moment

export interface LinkStatus {
  state: LinkState;
  frames: number;
  lastFrameAt: number;      // ms epoch, 0 = none yet
  since: number;            // ms epoch the state began
  detail: string | null;    // short, passphrase-free description of the last problem
}

// gRPC status codes this module treats specially.
const UNAUTHENTICATED = "16", RESOURCE_EXHAUSTED = "8", UNAVAILABLE = "14";

/** Retry delays. The port-closed retry is cheap (a refused TCP connect, no call is made). */
export const RETRY_MS = { waiting: 5_000, busy: 10_000, unavailable: 10_000, dropped: 3_000 } as const;

export interface StreamOptions {
  port?: number;
  host?: string;
  onFrame: (msg: Buffer, now: number) => void;
  onState?: (s: LinkStatus) => void;
  log?: (s: string) => void;
  now?: () => number;
  /** Tests shorten the retry delays. */
  retryMs?: Partial<Record<keyof typeof RETRY_MS, number>>;
}

export class TelemetryLink {
  readonly status: LinkStatus;
  private passphrase = "";
  private session: http2.ClientHttp2Session | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private generation = 0; // bumps on every (re)configure, so callbacks from an old attempt are ignored

  constructor(private readonly opt: StreamOptions) {
    this.status = { state: "off", frames: 0, lastFrameAt: 0, since: this.now(), detail: null };
  }

  private now(): number { return this.opt.now ? this.opt.now() : Date.now(); }
  private wait(k: keyof typeof RETRY_MS): number { return this.opt.retryMs?.[k] ?? RETRY_MS[k]; }
  private log(s: string): void { (this.opt.log ?? console.log)(s); }

  /** Set (or clear) the passphrase. A new value always gets a fresh try, even after a refusal. */
  setPassphrase(p: string): void {
    const next = (p ?? "").trim();
    if (next === this.passphrase && this.status.state !== "wrong-passphrase") return;
    this.passphrase = next;
    this.restart();
  }

  stop(): void { this.passphrase = ""; this.restart(); }

  private setState(state: LinkState, detail: string | null = null): void {
    if (this.status.state !== state) {
      this.status.since = this.now();
      if (state !== "connecting") this.log(`[telemetry] ${state}${detail ? ` (${detail})` : ""}`);
    }
    this.status.state = state;
    this.status.detail = detail;
    this.opt.onState?.(this.status);
  }

  private teardown(): void {
    this.generation++;
    if (this.retry) { clearTimeout(this.retry); this.retry = null; }
    try { this.session?.destroy(); } catch { /* already gone */ }
    this.session = null;
  }

  private restart(): void {
    this.teardown();
    if (!this.passphrase) { this.setState("off"); return; }
    this.connect();
  }

  private later(ms: number, state: LinkState, detail: string | null): void {
    const gen = ++this.generation;
    try { this.session?.destroy(); } catch { /* gone */ }
    this.session = null;
    this.setState(state, detail);
    if (this.retry) clearTimeout(this.retry);
    this.retry = setTimeout(() => { this.retry = null; if (gen === this.generation && this.passphrase) this.connect(); }, ms);
    (this.retry as { unref?: () => void }).unref?.();
  }

  private connect(): void {
    const gen = ++this.generation;
    const stale = () => gen !== this.generation;
    if (this.status.state !== "waiting") this.setState("connecting");
    let s: http2.ClientHttp2Session;
    try { s = http2.connect(`http://${this.opt.host ?? "127.0.0.1"}:${this.opt.port ?? 2942}`); }
    catch (e) { this.later(this.wait("waiting"), "waiting", (e as Error)?.message ?? "connect failed"); return; }
    this.session = s;
    s.on("error", (e: NodeJS.ErrnoException) => {
      if (stale()) return;
      // ECONNREFUSED is the normal "game closed / telemetry port shut" case: say nothing new.
      this.later(this.wait("waiting"), "waiting", e?.code === "ECONNREFUSED" ? null : (e?.code ?? "connection error"));
    });
    const req = s.request({
      ":method": "POST", ":path": METHOD,
      "content-type": "application/grpc", te: "trailers",
      authorization: `Bearer ${this.passphrase}`,
    });
    let decided = false; // a grpc-status already handled for this attempt
    const onStatus = (h: http2.IncomingHttpHeaders) => {
      const code = h["grpc-status"];
      if (code === undefined || code === "0" || stale() || decided) return;
      decided = true;
      if (code === UNAUTHENTICATED) {
        // Stop. No timer: only a new passphrase (setPassphrase) dials again.
        this.generation++;
        try { this.session?.destroy(); } catch { /* gone */ }
        this.session = null;
        this.setState("wrong-passphrase", "the game refused the passphrase");
      } else if (code === RESOURCE_EXHAUSTED) this.later(this.wait("busy"), "busy", "the game is refusing connections for a moment");
      else if (code === UNAVAILABLE) this.later(this.wait("unavailable"), "no-passphrase-in-game", "the game has no telemetry passphrase yet");
      else this.later(this.wait("dropped"), "waiting", `gRPC status ${code}`);
    };
    req.on("response", onStatus);   // a refusal arrives as trailers-only, i.e. in the response headers
    req.on("trailers", onStatus);
    req.end(Buffer.from([0, 0, 0, 0, 0])); // an empty TelemetryStreamRequest
    let buf: Buffer = Buffer.alloc(0);
    req.on("data", (chunk: Buffer) => {
      if (stale()) return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (buf.length >= 5) {
        const len = buf.readUInt32BE(1);
        if (buf.length < 5 + len) break;
        const msg = buf.subarray(5, 5 + len);
        buf = buf.subarray(5 + len);
        const now = this.now();
        this.status.frames++;
        this.status.lastFrameAt = now;
        if (this.status.state !== "connected") this.setState("connected");
        try { this.opt.onFrame(msg, now); } catch (e) { this.log(`[telemetry] frame handler threw: ${(e as Error)?.message ?? e}`); }
      }
    });
    req.on("error", (e: Error) => { if (!stale() && !decided) this.later(this.wait("dropped"), "waiting", e?.message ?? "stream error"); });
    req.on("end", () => { if (!stale() && !decided) this.later(this.wait("dropped"), "waiting", "the game closed the stream"); });
  }
}
