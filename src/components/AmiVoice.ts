import { _getInternalConfig, getRemoteCoreUrl } from "../config.js";
import { IWcBindable, RecognitionSegment } from "../types.js";
import type {
  WcsAmiVoiceAnyError, AmiVoiceTransport, DirectSessionInfo, SpeakerSegment,
} from "../types.js";
import { AmiVoiceCore } from "../core/AmiVoiceCore.js";
import { AmiVoiceProvider } from "../providers/AmiVoiceProvider.js";
import { normaliseError } from "../normaliseError.js";
import {
  createRemoteCoreProxy,
  WebSocketClientTransport,
  type RemoteCoreProxy,
  type ClientTransport,
} from "@wc-bindable/remote";
import { bind } from "@wc-bindable/core";
import { MicCapture } from "./micCapture.js";
import { validateRemoteCoreUrl, openAudioChannel } from "./remoteConnection.js";
import { DirectBrowserProvider } from "./realtimeSocket.js";
import { shouldSendFrame, createRateLimiter, DEFAULT_MAX_AUDIO_BUFFER } from "../audio/flowControl.js";
import { canEncodeCodec, SHELL_SUPPORTED_CODECS, DEFAULT_CODEC } from "../audio/pcmEncoder.js";
import { AmiVoiceError } from "../errorCodes.js";

/**
 * `@wc-bindable/remote` rejection codes that mean the CONTROL CHANNEL failed —
 * not that the Core refused one call: the transport closed, the producer never
 * answered the `sync` request or a call (30 s each by default), or it broke
 * the wire protocol. After any of them the proxy cannot be trusted with a live
 * session, so the Shell drops the connection and the next `start()` opens a
 * new one (SPEC §10.4). Per-call problems (`WC_BINDABLE_INVALID_JSON_VALUE`,
 * a remote `throw`, …) leave the channel in use.
 */
const CHANNEL_FAILURE_CODES: ReadonlySet<string> = new Set([
  "WC_BINDABLE_TERMINAL_FAILURE",
  "WC_BINDABLE_SYNC_TIMEOUT",
  "WC_BINDABLE_PROTOCOL_ERROR",
  "WC_BINDABLE_TIMEOUT",
]);

function isChannelFailure(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && CHANNEL_FAILURE_CODES.has(code);
}

/** Listen on a socket: `addEventListener` where there is one, else the `on…` property. */
function listen(ws: WebSocket, type: "close" | "error", handler: () => void): void {
  if (typeof ws.addEventListener === "function") ws.addEventListener(type, handler);
  else (ws as unknown as Record<string, unknown>)[`on${type}`] = handler;
}

/**
 * `<ami-voice>` — declarative speech-recognition element.
 *
 * Remote mode (default, docs/adr/0002): the Core lives server-side behind a
 * `@wc-bindable/remote` JSON control proxy; the APPKEY never reaches the
 * browser. The mic data plane runs here and streams PCM over a SEPARATE binary
 * audio channel (docs/adr/0003). Local mode runs the Core in-page (dev only).
 *
 * Commands are the element's high-level surface (`start` / `stop` / `abort` /
 * `reset`); the Core's `recognizeFile` and the internal `feedAudio` are NOT
 * forwarded as element commands.
 */
export class AmiVoice extends HTMLElement {
  static wcBindable: IWcBindable = {
    protocol: "wc-bindable",
    version: 1,
    properties: [
      ...AmiVoiceCore.wcBindable.properties,
      // Shell-projected UI state (docs/adr/0004): not Core recognition decisions.
      { name: "level", event: "ami-voice:level-changed" },
      { name: "mode", event: "ami-voice:mode-changed" },
    ],
    inputs: AmiVoiceCore.wcBindable.inputs,
    commands: [
      { name: "start", async: true },
      { name: "stop", async: true },
      { name: "abort" },
      { name: "reset" },
    ],
  };

  static get observedAttributes(): string[] {
    return ["mode", "transport", "remote-url", "engine", "codec", "profile-id", "no-log"];
  }

  private _core: AmiVoiceCore | null = null;
  private _proxy: RemoteCoreProxy | null = null;
  private _unbind: (() => void) | null = null;
  private _ws: WebSocket | null = null;
  private _audioWs: WebSocket | null = null;
  private _mic: MicCapture | null = null;
  private _values: Record<string, unknown> = {};
  private _inputCache: Record<string, unknown> = {};
  /** True between `connectedCallback` and `disconnectedCallback` (SPEC §10.2). */
  private _isConnected = false;
  /**
   * True while the `error` on display is one this Shell raised itself (codec
   * rejection, mic failure, a failed control call, a lost channel). In relay
   * mode a `null` from the server Core then does not replace it: the initial
   * `sync` snapshot carries `error: null`, and used to wipe an error raised
   * before it landed. `start()` and `reset()` drop the flag, so the `null`
   * the Core publishes for them clears it (SPEC §17).
   */
  private _shellError = false;
  /**
   * Input writes the server has not acknowledged yet, by input (the latest
   * write of each). `start()` waits for them: an input MUST be applied before
   * a start that depends on it (SPEC §7.2). Entries never reject.
   */
  private readonly _inputWrites = new Map<string, Promise<void>>();
  /**
   * Inputs whose latest write the Core REFUSED (`invalid-param`, a non-JSON
   * value), with the refusal. The Core kept its previous value, so a session
   * started now would silently use that instead — `start()` refuses until the
   * input is written again (SPEC §7.2).
   */
  private readonly _inputFailures = new Map<string, WcsAmiVoiceAnyError>();
  /** Direct: the mint (`invoke("start")` on the control channel) is in flight. */
  private _minting = false;
  private _level = 0;
  private _mode: "local" | "remote" = "remote";
  /**
   * Realtime transport (docs/adr/0006). Deployment config, NEVER bindable. Only
   * meaningful when `_mode === "remote"` (direct needs a server to mint).
   */
  private _transport: AmiVoiceTransport = "relay";
  private _remoteUrl = "";
  /** Throttle `level` emission (~10/s) — it fires per worklet frame (Q5). */
  private readonly _levelGate = createRateLimiter(100);
  /** Drop audio frames when the audio WS buffer exceeds this cap (Q10). */
  private _maxAudioBuffer = DEFAULT_MAX_AUDIO_BUFFER;
  /**
   * True once the Shell has started its browser-only data plane (mic + audio
   * channel) for an active session. Lets the `recognizing→false` listener tell a
   * still-running mic (an unsolicited upstream drop) from an already-idle one.
   */
  private _dataPlaneLive = false;
  /**
   * Bumped by every `start()` claim and every data-plane teardown
   * (`_stopDataPlane`: stop/abort/reset, disconnect, session end, rollback).
   * `start()` captures it and re-checks it after each await: a mismatch means
   * that start was cancelled or superseded by a newer one, so it must neither
   * arm the mic nor roll back (which would hit the newer session). Same idiom as
   * `AmiVoiceCore._sessionGeneration` / `MicCapture._generation`.
   */
  private _startGeneration = 0;
  /**
   * Generation of the `start()` the Core has not answered yet (`null`: none) —
   * from its claim, through the wait for `_inFlight`, until `invoke("start")` /
   * the in-page `core.start()` resolves. Until then a `recognizing=false` may
   * describe an EARLIER session — the initial `sync` snapshot, the end of the
   * session a preceding `stop()` / `abort()` / `reset()` ended — so it must not
   * tear the pending start down. The answer decides instead (SPEC §10.2);
   * nothing of the data plane runs before it.
   */
  private _pendingStart: number | null = null;
  /**
   * Lifecycle calls this Shell sent that the Core may still be working through:
   * every `stop` (a graceful stop keeps the Core `recognizing` until the trailing
   * final result / `e` ack — SPEC §18) and every `start` (the Core stays
   * `loading` until the handshake settles, even after a stop/abort/reset
   * cancelled it). The Core refuses a `start` while `recognizing` / `loading`
   * (SPEC §17), so `start()` waits for these before sending its own — `el.stop();
   * el.start()` must start a new session, not bounce off the one being stopped
   * (SPEC §10.2). Each entry never rejects and removes itself once settled;
   * cleared on disconnect (a re-connected element talks to a fresh Core).
   */
  private readonly _inFlight = new Set<Promise<void>>();
  /** Bound `recognizing-changed` listener that tears the mic down on session end. */
  private readonly _onRecognizingChanged = (e: Event): void => {
    if ((e as CustomEvent).detail !== false || !this._dataPlaneLive) return;
    if (this._pendingStart === this._startGeneration) return; // possibly stale — see above
    this._stopDataPlane();
  };
  /**
   * Mirror every `ami-voice:error` (Shell-set via `_setError`, the relay bind
   * callback, OR the in-page Core via target injection in local/direct) into
   * `_values.error`, so the single `error` getter has one authoritative source
   * that always agrees with the last dispatched event — no split between
   * `_core.error` and `_values.error`.
   */
  private readonly _onError = (e: Event): void => {
    this._values.error = ((e as CustomEvent).detail as WcsAmiVoiceAnyError) ?? null;
  };

  /**
   * Resolved internal transport (NOT the public `mode`): `"local"` (in-page Core,
   * dev), `"relay"` (server Core + binary audio channel), or `"direct"` (in-page
   * Core, server mints per-session). Recognition state lives in `_core` for
   * local/direct and in `_values` for relay.
   */
  private _internalMode(): "local" | "relay" | "direct" {
    return this._mode === "local" ? "local" : this._transport;
  }

  constructor() {
    super();
  }

  // ── lifecycle ────────────────────────────────────────────────────────────────
  connectedCallback(): void {
    this._isConnected = true;
    this._resolveMode();
    this._ensureConnected();
    // When recognition stops for ANY reason — a deliberate stop()/abort() or an
    // upstream drop the Core surfaces as `recognizing=false` (SPEC §10.1) — the
    // Shell's mic + audio channel MUST stop too (CLAUDE.md "Clean teardown").
    // This single listener covers all modes: relay fires it via the bind()
    // callback, local/direct via the in-page Core's target injection (`this`).
    this.addEventListener("ami-voice:recognizing-changed", this._onRecognizingChanged);
    this.addEventListener("ami-voice:error", this._onError);
    this._emit("mode", this._mode);
  }

  disconnectedCallback(): void {
    this._isConnected = false;
    this._teardown();
  }

  attributeChangedCallback(name: string, _old: string | null, value: string | null): void {
    switch (name) {
      case "mode": this._mode = value === "local" ? "local" : "remote"; break;
      case "transport": this._transport = value === "direct" ? "direct" : "relay"; break;
      case "remote-url": this._remoteUrl = value ?? ""; break;
      case "engine": if (value != null) this._writeInput("engine", value); break;
      case "codec": if (value != null) this._writeInput("codec", value); break;
      case "profile-id": if (value != null) this._writeInput("profileId", value); break;
      case "no-log": this._writeInput("noLog", value != null); break;
    }
  }

  // ── observable outputs (read by bind() initial sync) ─────────────────────────
  // Recognition state lives in the in-page Core for local AND direct (docs/adr/
  // 0006), and in `_values` (bound from the remote proxy) for relay.
  get recognizing(): boolean { return this._core ? this._core.recognizing : Boolean(this._values.recognizing); }
  get connected(): boolean { return this._core ? this._core.connected : Boolean(this._values.connected); }
  get transcript(): string { return this._core ? this._core.transcript : String(this._values.transcript ?? ""); }
  get interim(): string { return this._core ? this._core.interim : String(this._values.interim ?? ""); }
  get segments(): RecognitionSegment[] {
    const v = this._core ? this._core.segments : this._values.segments;
    return Array.isArray(v) ? (v as RecognitionSegment[]) : [];
  }
  get speakers(): SpeakerSegment[] {
    const v = this._core ? this._core.speakers : this._values.speakers;
    return Array.isArray(v) ? (v as SpeakerSegment[]) : [];
  }
  get confidence(): number { return this._core ? this._core.confidence : Number(this._values.confidence ?? 0); }
  get loading(): boolean { return this._core ? this._core.loading : Boolean(this._values.loading); }
  get error(): WcsAmiVoiceAnyError {
    // `_values.error` is mirrored from every `ami-voice:error` (Shell-set AND
    // in-page Core via `_onError`), so it always agrees with the last dispatched
    // event. Fall back to the Core only for any error that predates the listener.
    const v = this._values.error ?? (this._core ? this._core.error : null);
    return (v as WcsAmiVoiceAnyError) ?? null;
  }
  get level(): number { return this._level; }
  // `mode` is the public local/remote projection; `transport` (relay/direct) is
  // deployment config and deliberately NOT exposed on the bindable surface.
  get mode(): "local" | "remote" { return this._mode; }

  // ── inputs (forwarded to the active bind target) ─────────────────────────────
  // Setters accept `null` / `undefined` (React 19 assigns `undefined` when a
  // prop is removed): both reset the input to its Core default — see
  // `_writeInput` and SPEC §7.2.
  get engine(): string { return String(this._inputCache.engine ?? ""); }
  set engine(v: string | null | undefined) { this._writeInput("engine", v); }
  get codec(): string { return String(this._inputCache.codec ?? ""); }
  set codec(v: string | null | undefined) { this._writeInput("codec", v); }
  get profileId(): string { return String(this._inputCache.profileId ?? ""); }
  set profileId(v: string | null | undefined) { this._writeInput("profileId", v); }
  get profileWords(): string { return String(this._inputCache.profileWords ?? ""); }
  set profileWords(v: string | null | undefined) { this._writeInput("profileWords", v); }
  get keepFillerToken(): boolean { return Boolean(this._inputCache.keepFillerToken); }
  set keepFillerToken(v: boolean | null | undefined) { this._writeInput("keepFillerToken", v); }
  get resultUpdatedInterval(): number { return Number(this._inputCache.resultUpdatedInterval ?? 0); }
  set resultUpdatedInterval(v: number | null | undefined) { this._writeInput("resultUpdatedInterval", v); }
  get segmenterProperties(): string { return String(this._inputCache.segmenterProperties ?? ""); }
  set segmenterProperties(v: string | null | undefined) { this._writeInput("segmenterProperties", v); }
  get noLog(): boolean { return Boolean(this._inputCache.noLog); }
  set noLog(v: boolean | null | undefined) { this._writeInput("noLog", v); }

  // ── commands (the element surface) ───────────────────────────────────────────
  // An in-page Core (`_core`) drives local AND direct (direct mints via the
  // control proxy inside its provider, then opens the AmiVoice WSS itself);
  // relay drives the server-side Core over the proxy + binary audio channel.
  async start(): Promise<void> {
    // Re-entrancy guard: a rapid/accidental second start() (double-click, a
    // framework re-render) must not open a second mic + audio channel and orphan
    // the first. The server-side Core also guards its own start, but that does
    // not protect the Shell's data plane.
    if (this._dataPlaneLive) return;
    let generation: number | null = null;
    let proxy: RemoteCoreProxy | null = null;
    try {
      // The Shell physically encodes the audio, so it MUST refuse a codec it
      // cannot produce rather than silently stream LSB16K under another label
      // (SPEC §13, docs/adr/0005). Guard BEFORE opening any session/mic.
      const codec = this._resolveCodec();
      if (!canEncodeCodec(codec)) {
        this._setError(normaliseError(new AmiVoiceError(
          "+",
          `codec "${codec}" is not encodable by the browser data plane; v1 supports ${SHELL_SUPPORTED_CODECS.join(", ")}`,
        )));
        return;
      }
      // Only a connected element starts (SPEC §10.2). Its teardown runs from
      // `disconnectedCallback`, and the listener that stops the mic when the
      // session ends is added on connect: a never-connected element recorded,
      // but kept its mic and audio channel after an upstream drop.
      if (!this._isConnected) {
        this._setError(normaliseError(
          new AmiVoiceError("c", "start() ignored: the element is not connected to a document"),
        ));
        return;
      }
      // Claim the data plane synchronously (before any await) so a concurrent
      // second start() hits the re-entrancy guard above. The catch's
      // `_rollbackStart()` clears it on failure.
      this._dataPlaneLive = true;
      generation = ++this._startGeneration;
      // This start supersedes an error the Shell raised earlier: the Core
      // publishes `error = null` when it accepts the start, and that now clears
      // it (SPEC §17).
      this._shellError = false;
      this._ensureConnected();
      proxy = this._proxy;
      let session: unknown;
      this._pendingStart = generation;
      try {
        // `stop(); start()` / `abort(); start()` while a previous session is still
        // settling: wait until the Core has finished what THIS Shell already asked
        // of it, or the Core (still `recognizing` / `loading`) would refuse the
        // start as "already active" (SPEC §10.2). Nothing pending → no await, so a
        // plain start() still sends synchronously.
        if (this._inFlight.size > 0) {
          await Promise.all(this._inFlight);
          // Cancelled (stop/abort/reset/disconnect) while waiting: nothing was
          // sent, so there is nothing to tear down.
          if (generation !== this._startGeneration) return;
        }
        // Inputs first (SPEC §7.2): wait for the writes still unacknowledged,
        // and refuse when the Core rejected one. It kept its previous value, so
        // the session would run on that — `noLog = "true"` (a string) refused,
        // then recorded WITH logging — while the Core's `start` cleared the
        // rejection from `error`.
        if (this._inputWrites.size > 0) {
          await Promise.all(this._inputWrites.values());
          if (generation !== this._startGeneration) return;
        }
        const refused = this._inputFailures.entries().next().value as [string, WcsAmiVoiceAnyError] | undefined;
        if (refused) {
          this._stopDataPlane();
          this._setError(normaliseError(new AmiVoiceError(
            "^", `start() refused: the input "${refused[0]}" was not applied (${refused[1]?.message ?? "rejected"})`,
          )));
          return;
        }
        session = this._core
          ? await this._track(this._core.start())
          : await this._track(proxy!.invoke("start"));
      } finally {
        if (this._pendingStart === generation) this._pendingStart = null;
      }
      // Cancelled while the Core was answering. Relay: the stop/abort/reset was
      // sent AFTER the start on the ordered channel (and a disconnect closes the
      // channel, which the server answers with a dispose → abort), so the server
      // tears this session down itself — no mic, and no abort of ours (it could
      // hit a newer start). In-page Core: the cancelling call reached it directly.
      if (generation !== this._startGeneration) return;
      if (this._core) {
        // The in-page Core is the authority and is never stale: a failed start
        // (provider error, direct-mode mint refusal) was published to `error` and
        // left `recognizing=false` (no change event, since it never went true),
        // and a session that opened and dropped during the await is
        // `recognizing=false` too. Never arm a mic for a session that is not
        // live (and keep the Core's cause in `error`).
        if (!this._core.recognizing) {
          this._stopDataPlane();
          return;
        }
        await this._startMic((bytes) => this._core?.feedAudio(bytes));
      } else {
        await this._startRelay(session);
      }
    } catch (err) {
      // A start that was cancelled (stop/abort/reset/disconnect) or superseded
      // while it awaited is moot: the cancel already tore its session down, and
      // rolling back now would hit the NEWER start's session. Its failure (e.g.
      // the proxy's DISPOSED rejection after a disconnect) is not surfaced.
      if (generation !== null && generation !== this._startGeneration) return;
      // The control channel failed the call (closed, no answer in time): the
      // connection is dropped, which ends whatever the server opened, and the
      // next start() connects anew (SPEC §10.4).
      if (!this._core && proxy && isChannelFailure(err)) {
        this._controlLost(proxy);
        return;
      }
      // A failure AFTER the upstream session opened — typically a getUserMedia
      // denial or an audio-channel open error — must not strand the session as
      // `recognizing=true` with no audio flowing. Roll the data plane and the
      // session back (best-effort) before surfacing the original error.
      this._rollbackStart();
      this._setError(normaliseError(err));
    }
  }

  /**
   * Relay half of `start()`, at `invoke("start")`'s reply (SPEC §10.2).
   * `start()` may run before the control channel's initial `sync` (the README
   * quick start does), and right after a `stop()` / `abort()` / `reset()` of a
   * previous session. Either way, control-channel state that arrives before this
   * start's reply may predate the server's processing of it, so the
   * `recognizing=false` listener holds off (`_pendingStart`) and the reply
   * decides. The channel is ordered and the Core sets `recognizing=true` before
   * returning the session id, so at the reply `_values.recognizing` is the
   * server's state AFTER this start.
   */
  private async _startRelay(session: unknown): Promise<void> {
    if (session && this._values.recognizing !== true) {
      // A session id, but the session already ended before the reply arrived
      // (e.g. an upstream drop). Never arm a mic for it; the abort is a
      // best-effort guarantee that no server session outlives this start.
      this._stopDataPlane();
      void this._proxy?.invoke("abort").catch(() => { /* best-effort */ });
      return;
    }
    await this._startMicRemote(session);
  }

  /** Best-effort teardown of a partially-started session (see `start()`'s catch). */
  private _rollbackStart(): void {
    this._stopDataPlane();
    if (this._core) this._core.abort();
    else void this._proxy?.invoke("abort").catch(() => { /* rollback is best-effort */ });
  }

  /**
   * Stop the Shell-owned data plane (mic + binary audio channel) and clear the
   * live flag. Idempotent — `MicCapture.stop()` and `_closeAudio()` both no-op
   * when already torn down — so a deliberate stop()/abort() and the subsequent
   * `recognizing→false` listener cannot double-tear-down.
   */
  private _stopDataPlane(): void {
    this._dataPlaneLive = false;
    this._startGeneration++; // cancels any start() still awaiting (see _startGeneration)
    this._mic?.stop();
    this._closeAudio();
  }

  /** Active streaming codec: the cached `codec` input, defaulting to the Core default. */
  private _resolveCodec(): string {
    const c = this._inputCache.codec;
    return c ? String(c) : DEFAULT_CODEC;
  }

  /**
   * Record a lifecycle call in `_inFlight` until it settles (either way), so a
   * later `start()` waits for it. Returns the call itself — its outcome is still
   * the caller's to handle.
   */
  private _track<T>(call: Promise<T>): Promise<T> {
    const settled: Promise<void> = call.then(
      () => { this._inFlight.delete(settled); },
      () => { this._inFlight.delete(settled); },
    );
    this._inFlight.add(settled);
    return call;
  }

  async stop(): Promise<void> {
    this._stopDataPlane();
    const proxy = this._proxy;
    try {
      // Tracked: the Core stays `recognizing` until this graceful stop settles,
      // and a `start()` right behind it waits for that (SPEC §10.2).
      if (this._core) await this._track(this._core.stop());
      else if (proxy) await this._track(proxy.invoke("stop"));
    } catch (err) {
      this._callFailed(proxy, err);
    }
  }

  abort(): void {
    this._stopDataPlane();
    if (this._core) this._core.abort();
    else {
      const proxy = this._proxy;
      void proxy?.invoke("abort").catch((e) => this._callFailed(proxy, e));
    }
  }

  /**
   * A control call of this Shell rejected.
   *  - Its connection is already gone (the element disconnected, or the channel
   *    was lost and handled): moot — the teardown ended the session (SPEC §18).
   *  - The channel itself failed: drop it and end the session (SPEC §10.4).
   *  - Otherwise the Core refused the call: that is the error.
   */
  private _callFailed(proxy: RemoteCoreProxy | null, err: unknown): void {
    if (proxy && proxy !== this._proxy) return;
    if (proxy && isChannelFailure(err)) {
      this._controlLost(proxy);
      return;
    }
    this._setError(normaliseError(err));
  }

  reset(): void {
    // Tear down the Shell-owned data plane (mic + audio channel) directly, then
    // delegate the recognition reset ONCE. The Core's reset() already aborts any
    // live session internally, so we deliberately do not also round-trip a
    // separate abort (the relay path would otherwise send abort + reset for a
    // single user action).
    this._stopDataPlane();
    // reset() clears `error`, the Shell's own included: the Core publishes
    // `error = null` for it, which now applies (SPEC §17).
    this._shellError = false;
    if (this._core) this._core.reset();
    else if (this._proxy) {
      const proxy = this._proxy;
      void proxy.invoke("reset").catch((e) => this._callFailed(proxy, e));
    } else {
      // Relay with no control channel (not connected yet, or lost): there is
      // no Core to ask, so the element clears what it still shows.
      this._clearBound({ transcript: "", interim: "", segments: [], speakers: [], confidence: 0 });
      if (this._values.error != null) this._setError(null);
    }
  }

  /** Relay: set bound values locally, emitting only those that change. */
  private _clearBound(idle: Record<string, unknown>): void {
    for (const [name, value] of Object.entries(idle)) {
      const current = this._values[name];
      if (current === undefined || current === value) continue;
      if (Array.isArray(value) && Array.isArray(current) && current.length === 0) continue;
      this._values[name] = value;
      this._emit(name, value);
    }
  }

  /**
   * The control channel is gone: it closed, or it failed a call at the
   * transport level (SPEC §10.4). The Shell cannot learn anything more from
   * this connection — the server has disposed the Core and its session — so it
   * ends its own side at once: the mic and the audio channel stop, and
   *  - relay: the bound `recognizing` / `connected` / `loading` (which the
   *    server can no longer update) go `false` and `interim` empties; the
   *    finalized `transcript` / `segments` stay on display;
   *  - direct: the in-page session is aborted — the control channel is the
   *    server's only hold on it (the AmiVoice socket itself can live 24 h).
   * A session (or a start) that was cut publishes `channel-lost`; an idle
   * element just reconnects. The connection is dropped either way, so the next
   * `start()` opens a new one — no auto-reconnect (as in §10.1). It used to
   * stay `recognizing` with the mic running, and every later `start()` failed
   * until the element was re-inserted.
   */
  private _controlLost(proxy: RemoteCoreProxy): void {
    if (proxy !== this._proxy) return;
    const core = this._core;
    const minting = this._minting;
    const cut = core ? (core.recognizing || core.loading) : (this._dataPlaneLive || this.recognizing || this.loading);
    this._dropControl();
    this._stopDataPlane();
    if (core) {
      // A mint in flight fails with the channel, and the in-page Core publishes
      // that failure itself (`_connectDirect`): one failure, one error.
      if (minting) return;
      if (cut) core.abort();
    } else {
      this._clearBound({ recognizing: false, connected: false, loading: false, interim: "" });
    }
    if (cut) {
      this._setError(normaliseError(
        new AmiVoiceError("", "the control channel closed; the recognition session has ended", "channel-lost"),
      ));
    }
  }

  /**
   * The Shell's data plane failed under a live session — the audio channel
   * closed or errored (relay), or the mic stopped delivering. No more audio
   * can reach the session, so it is ended like a `stop()`: capture stops, the
   * session is flushed, the trailing final result is kept.
   *
   * `deferToCore`: the server may have seen the same failure and published it
   * (an audio channel that closed uncleanly → `channel-lost`). The control
   * channel is ordered, so at the stop's reply the bound `error` is the
   * server's last word: the Shell reports only if nothing was published — a
   * failure is never reported twice.
   */
  private _dataPlaneFailed(err: unknown, deferToCore: boolean): void {
    if (!this._dataPlaneLive) return;
    this._stopDataPlane();
    if (!deferToCore) this._setError(normaliseError(err));
    const proxy = this._proxy;
    const ended: Promise<unknown> = this._core ? this._track(this._core.stop())
      : proxy ? this._track(proxy.invoke("stop"))
      : Promise.resolve();
    void ended.then(
      () => {
        if (deferToCore && proxy === this._proxy && this.error == null) this._setError(normaliseError(err));
      },
      (e) => this._callFailed(proxy, e),
    );
  }

  // ── internals ────────────────────────────────────────────────────────────────
  private _emit(prop: string, value: unknown): void {
    const event = prop === "error" ? "ami-voice:error" : `ami-voice:${prop}-changed`;
    this.dispatchEvent(new CustomEvent(event, { detail: value }));
  }

  private _setError(err: WcsAmiVoiceAnyError): void {
    this._shellError = err != null;
    this._values.error = err;
    this._emit("error", err);
  }

  private _writeInput(name: string, value: unknown): void {
    // "No value" — `undefined` (React 19 assigns it when a prop is removed),
    // `null`, or a non-finite number such as `NaN` — is forwarded as `null`,
    // which the Core treats as reset-to-default (SPEC §7.2; wc-bindable
    // SPEC-extensions § Producer guidance P1/P2). `undefined` / `NaN` are not
    // JsonValues: remote ≥ 0.10 `setWithAck` would reject them before sending
    // (`WC_BINDABLE_INVALID_JSON_VALUE`), and the in-page Core would build an
    // `s` command containing `undefined`. The reset is dropped from the cache so
    // a later (re)connect does not replay it — a fresh Core already holds the
    // default.
    const unset = value == null || (typeof value === "number" && !Number.isFinite(value));
    const wire = unset ? null : value;
    if (unset) delete this._inputCache[name];
    else this._inputCache[name] = wire;
    // A new write supersedes an earlier refusal of this input.
    this._inputFailures.delete(name);
    // Forward to the in-page Core (local + direct: keeps it consistent) and to
    // the server (relay + direct: the server builds the approved `s`). Direct
    // does both; relay only the proxy; local only the Core. The Core checks the
    // value (SPEC §7.2); one it refuses is not sent on.
    if (this._core && !this._applyInput(this._core, name, wire)) return;
    if (this._proxy) this._sendInput(this._proxy, name, wire);
  }

  /**
   * Assign one input to an in-page Core. The Core refuses a value it cannot
   * use by throwing (SPEC §7.2): that is published to `error` like the server
   * Core's `setWithAck` rejection, and remembered so `start()` refuses.
   */
  private _applyInput(core: AmiVoiceCore, name: string, value: unknown): boolean {
    try {
      (core as unknown as Record<string, unknown>)[name] = value;
      return true;
    } catch (e) {
      const err = normaliseError(e);
      this._inputFailures.set(name, err);
      this._setError(err);
      return false;
    }
  }

  /**
   * Send one input to the server Core and track its acknowledgement:
   * `start()` waits for it, and refuses when the Core rejected it (SPEC §7.2).
   */
  private _sendInput(proxy: RemoteCoreProxy, name: string, value: unknown): void {
    const settled = (): boolean => {
      const latest = this._inputWrites.get(name) === write;
      if (latest) this._inputWrites.delete(name);
      return latest;
    };
    const write: Promise<void> = proxy.setWithAck(name, value).then(
      () => { settled(); },
      (e) => {
        const latest = settled();
        if (proxy !== this._proxy) return; // that connection is gone; a new one replays the cache
        if (isChannelFailure(e)) {
          this._controlLost(proxy);
          return;
        }
        const err = normaliseError(e);
        if (latest) this._inputFailures.set(name, err);
        this._setError(err);
      },
    );
    this._inputWrites.set(name, write);
  }

  private _resolveMode(): void {
    const cfg = _getInternalConfig();
    const attrMode = this.getAttribute("mode");
    const remoteUrlAttr = this.getAttribute("remote-url");
    if (remoteUrlAttr) this._remoteUrl = remoteUrlAttr;
    if (attrMode === "local") this._mode = "local";
    else if (attrMode === "remote") this._mode = "remote";
    else this._mode = (cfg.remote.enableRemote || this._remoteUrl || getRemoteCoreUrl()) ? "remote" : "local";
    // transport (docs/adr/0006): deployment config, attribute overrides config.
    const attrTransport = this.getAttribute("transport");
    this._transport = attrTransport === "direct" ? "direct"
      : attrTransport === "relay" ? "relay"
      : cfg.remote.transport;
  }

  private _ensureConnected(): void {
    switch (this._internalMode()) {
      case "local": this._connectLocal(); break;
      case "relay": this._connectRelay(); break;
      case "direct": this._connectDirect(); break;
    }
  }

  /**
   * Create the `@wc-bindable/remote` control proxy (shared by relay + direct).
   * Relay binds its recognition properties as the bound state; direct does NOT
   * bind (recognition state comes from the in-page Core), it only uses the proxy
   * to forward inputs and `invoke("start")` for the mint.
   */
  private _connectControlProxy(doBind: boolean): void {
    if (this._proxy) return;
    const url = validateRemoteCoreUrl(this._remoteUrl || getRemoteCoreUrl());
    const ws = new WebSocket(url);
    this._ws = ws;
    const inner: ClientTransport = new WebSocketClientTransport(ws);
    // The Shell must hear the control channel close as well (SPEC §10.4): the
    // proxy only rejects the calls that were pending. Tapped on the transport's
    // own close report, after the proxy has handled it.
    const transport: ClientTransport = {
      send: (message) => inner.send(message),
      onMessage: (handler) => inner.onMessage(handler),
      onClose: (handler) => inner.onClose?.(() => {
        handler();
        this._controlLost(proxy);
      }),
      dispose: () => inner.dispose?.(),
    };
    const proxy = createRemoteCoreProxy(AmiVoiceCore.wcBindable, transport);
    this._proxy = proxy;
    if (doBind) {
      this._unbind = bind(proxy, (name, value) => {
        if (name === "error") {
          // The Core has no error; one the Shell raised stands (the initial
          // `sync` snapshot is not a "cleared" — SPEC §17).
          if (value == null && this._shellError) return;
          this._shellError = false;
        }
        this._values[name] = value;
        this._emit(name, value);
      });
    }
    for (const [name, value] of Object.entries(this._inputCache)) {
      this._sendInput(proxy, name, value);
    }
  }

  private _connectRelay(): void {
    this._connectControlProxy(/* doBind */ true);
  }

  /**
   * Direct mode (docs/adr/0006, opt-in): the control proxy is used only to mint
   * (the server returns approved-`s` + a one-time APPKEY); the in-page Core then
   * opens the AmiVoice WSS itself via `DirectBrowserProvider` and owns the
   * recognition state. The permanent APPKEY never reaches the browser.
   */
  private _connectDirect(): void {
    this._connectControlProxy(/* doBind */ false);
    if (this._core) return;
    const provider = new DirectBrowserProvider(async () => {
      // Read at call time: a lost control channel is replaced by the next start().
      const proxy = this._proxy;
      if (!proxy) throw new AmiVoiceError("", "the control channel is not connected", "channel-lost");
      this._minting = true;
      try {
        return await proxy.invoke("start") as DirectSessionInfo;
      } catch (e) {
        if (!isChannelFailure(e)) throw e;
        // The channel failed the mint: drop it so the next start() connects
        // anew. The in-page Core publishes this failure (SPEC §10.4).
        if (proxy === this._proxy) this._dropControl();
        throw new AmiVoiceError(
          "", "the control channel closed before the server approved the session", "channel-lost",
        );
      } finally {
        this._minting = false;
      }
    });
    // Target injection (`this`): the in-page Core fires `ami-voice:*` from the element.
    this._core = new AmiVoiceCore(provider, this);
    this._applyCachedInputs(this._core);
  }

  private _connectLocal(): void {
    if (this._core) return;
    // DEV-ONLY: local mode runs the Core (and the APPKEY-bearing provider) in
    // the page. Production is remote-first (docs/adr/0002). Target injection
    // (`this`) makes Core events fire directly from the element.
    this._core = new AmiVoiceCore(new AmiVoiceProvider(), this);
    this._applyCachedInputs(this._core);
  }

  /**
   * Apply inputs written before this Core existed — initial attributes, property
   * writes on a not-yet-connected element, or the values a re-connected element
   * held — to a freshly built in-page Core (local + direct). The in-page
   * counterpart of the control proxy's replay in `_connectControlProxy`. Resets
   * were dropped from the cache (`_writeInput`), so a fresh Core keeps its
   * default for them (SPEC §7.2).
   */
  private _applyCachedInputs(core: AmiVoiceCore): void {
    for (const [name, value] of Object.entries(this._inputCache)) {
      this._applyInput(core, name, value);
    }
  }

  private async _startMicRemote(session: unknown): Promise<void> {
    const sessionId = typeof session === "string" ? session : String(session ?? "");
    // An empty id means the server-side Core opened no session. Two causes:
    //  - the start FAILED (auth, upstream, …). The Core published the real
    //    cause to `error` and settled `recognizing=false` / `loading=false`
    //    BEFORE resolving (SPEC §17), and the control channel is ordered, so
    //    the bound `_values` already hold them. Do NOT overwrite that cause.
    //  - a re-entrant start() while a session is live / still handshaking
    //    (the Core's guard returns null, `recognizing` or `loading` is true).
    //    The server deliberately no-op'd to PROTECT the live session.
    // Either way we must NOT throw: a throw would propagate to start()'s catch
    // → `_rollbackStart()` → `invoke("abort")` and tear down the very session
    // the server kept alive (latent edge b). We also do not open an audio
    // channel with an empty token (it would route nowhere).
    if (!sessionId) {
      this._dataPlaneLive = false;
      if (this._values.recognizing === true || this._values.loading === true) {
        // Genuinely already active: a benign, non-destructive notice.
        this._setError(normaliseError(
          new AmiVoiceError("c", "start() ignored: a recognition session is already active"),
        ));
      } else if (this._values.error == null) {
        // Idle server but no cause arrived (e.g. a server whose `error` could
        // not cross the wire): say the start failed rather than stay silent
        // or misreport it as "already active".
        this._setError(normaliseError(
          new AmiVoiceError("", "start() failed: the server opened no recognition session"),
        ));
      }
      // else: the server-published `error` already names the real cause.
      return;
    }
    // Close any prior audio channel before opening a new one so a re-`start()`
    // does not orphan the previous socket.
    this._closeAudio();
    // Audio rides the SEPARATE binary channel, never the JSON proxy
    // (docs/adr/0003). Default the audio URL to the control URL; deployments may
    // point it elsewhere. A failure here propagates to `start()`'s catch, which
    // rolls the just-opened upstream session back rather than leaving it stranded.
    const ws = openAudioChannel(this._remoteUrl || getRemoteCoreUrl(), sessionId);
    this._audioWs = ws;
    // The audio channel can fail on its own (SPEC §10): refused by the server,
    // or closed under the session. The element never looked: the mic kept
    // producing frames that were dropped, with `recognizing` true and no
    // error. `_closeAudio()` forgets the socket before closing it, so the
    // Shell's own close is not taken for a failure.
    const lost = (): void => {
      if (ws !== this._audioWs) return;
      this._dataPlaneFailed(
        new AmiVoiceError("", "the audio channel closed while the session was live", "channel-lost"),
        /* deferToCore */ true,
      );
    };
    listen(ws, "close", lost);
    listen(ws, "error", lost);
    await this._startMic((bytes) => this._sendAudioRemote(bytes));
  }

  private _sendAudioRemote(bytes: Uint8Array): void {
    const ws = this._audioWs;
    // Drop frames under back-pressure rather than buffer unbounded (Q10).
    if (ws && ws.readyState === WebSocket.OPEN && shouldSendFrame(ws.bufferedAmount, this._maxAudioBuffer)) {
      ws.send(bytes);
    }
  }

  private async _startMic(onFrame: (bytes: Uint8Array) => void): Promise<void> {
    if (!this._mic) this._mic = new MicCapture();
    // `_dataPlaneLive` is already claimed synchronously in `start()` (before any
    // await), so we deliberately do NOT re-assert it here: a `recognizing→false`
    // that raced the start await cleared the flag (and `MicCapture` is now
    // cancellation-aware), so re-arming a torn-down data plane would leak a live
    // mic with no session (latent edge a).
    await this._mic.start({
      onFrame,
      onLevel: (level) => { this._level = level; if (this._levelGate()) this._emit("level", level); },
      // The capture failed after it started (a frame that cannot be encoded,
      // the track ended, the context stopped): one error, and the session ends
      // — it used to stay `recognizing` with a silent mic (SPEC §13).
      onError: (err) => this._dataPlaneFailed(err, /* deferToCore */ false),
    });
  }

  private _closeAudio(): void {
    const ws = this._audioWs;
    if (ws) {
      this._audioWs = null; // before the close: `lost` must not take it for a failure
      try { ws.close(); } catch { /* ignore */ }
    }
  }

  /**
   * Let go of the control connection: unbind, dispose the proxy, close the
   * socket. Everything tied to the server Core it reached goes with it — the
   * calls in flight, the input writes and their refusals (a new connection
   * replays the input cache to a fresh Core).
   */
  private _dropControl(): void {
    this._inFlight.clear();
    this._inputWrites.clear();
    this._inputFailures.clear();
    this._unbind?.();
    this._unbind = null;
    const proxy = this._proxy;
    this._proxy = null;
    try { proxy?.dispose(); } catch { /* already gone */ }
    if (this._ws) {
      try { this._ws.close(); } catch { /* ignore */ }
      this._ws = null;
    }
  }

  private _teardown(): void {
    this.removeEventListener("ami-voice:recognizing-changed", this._onRecognizingChanged);
    this.removeEventListener("ami-voice:error", this._onError);
    this._stopDataPlane();
    this._mic = null;
    // The calls in flight belong to the Core being disposed; a re-connected
    // element's start() must not wait on them (its Core is fresh and idle).
    this._dropControl();
    this._core?.abort();
    this._core = null;
  }
}
