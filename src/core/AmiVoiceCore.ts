import {
  IWcBindable, IAmiVoiceProvider, IRealtimeSession, RealtimeSessionHandlers,
  RecognitionOptions, RecognitionSegment,
} from "../types.js";
import type {
  SerializedError, AmiVoiceCodec, AmiVoiceEngine,
  AmiVoiceTransport, DirectSessionInfo, DirectMintOptions, SpeakerSegment,
} from "../types.js";
import { toSerializedError, toError } from "../normaliseError.js";
import { AmiVoiceError } from "../errorCodes.js";
import { toSpeakerSegment } from "../speakerView.js";
import { normalizeSegment } from "../protocol/wnnProtocol.js";
import { toWellFormed } from "../wellFormed.js";
import { DEFAULT_CODEC } from "../audio/pcmEncoder.js";
import { checkToken, checkText, checkFlag, checkInterval } from "../inputValidation.js";

/** Default `engine` (`grammar_file_names`) — what a `null` / `undefined` / `""` write restores (SPEC §7.2). */
const DEFAULT_ENGINE: AmiVoiceEngine = "-a-general";

/**
 * Resolve an `engine` / `codec` write: `null` / `undefined` / `""` → `fallback`
 * (SPEC §7.2). The two are the positional `<audio_format> <grammar_file_names>`
 * tokens of the `s` command, where an empty string is never a valid value — a
 * stored `""` built `s  -a-general …` / `s LSB16K  authorization=…`. (`""` is
 * what `<ami-voice engine="">` forwards.) Inputs whose default already is `""`
 * need no such mapping.
 */
function orDefault<T extends string>(v: T | null | undefined, fallback: T): T {
  return v == null || v === "" ? fallback : v;
}

/**
 * Shape a provider's `prepareDirectSession` result (direct mode) into exactly
 * the `DirectSessionInfo` that `start()` returns — the `return` the remote shell
 * sends to the browser, validated by `@wc-bindable/remote` ≥ 0.10 as a strict
 * `JsonValue`. A custom provider's extra keys (an `undefined` member, a `Date`,
 * …) used to fail that check as an opaque `WC_BINDABLE_INVALID_RETURN_VALUE`;
 * they are dropped here instead, so no stray field reaches the browser either.
 * A missing / non-string / empty `endpoint` or `sCommand` cannot be repaired: it
 * is rejected with an error naming the field and its type — never its value,
 * since `sCommand` carries the one-time APPKEY. So is one holding an unpaired
 * surrogate, which remote ≥ 0.13 refuses as a `JsonValue`: replacing it
 * (`toWellFormed`) would alter the credential.
 */
function toDirectSessionInfo(raw: unknown): DirectSessionInfo {
  const typeOf = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "an array" : typeof v);
  const contract = "prepareDirectSession() must resolve { endpoint, sCommand } as non-empty strings";
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new AmiVoiceError("^", `${contract}; got ${typeOf(raw)}`);
  }
  const info = raw as Record<string, unknown>;
  const problems: string[] = [];
  for (const key of ["endpoint", "sCommand"] as const) {
    const v = info[key];
    if (typeof v !== "string") problems.push(`${key} is ${typeOf(v)}`);
    else if (v === "") problems.push(`${key} is empty`);
    else if (toWellFormed(v) !== v) problems.push(`${key} holds an unpaired surrogate`);
  }
  if (problems.length > 0) throw new AmiVoiceError("^", `${contract}; ${problems.join(", ")}`);
  return { endpoint: info.endpoint as string, sCommand: info.sCommand as string };
}

/** Observable outputs Core publishes, paired with `ami-voice:<name>-changed`. */
const CORE_PROPERTY_NAMES = [
  "recognizing",
  "connected",
  "transcript",
  "interim",
  "segments",
  // `speakers` is a derived, final-only projection of `segments` (docs/adr/0007).
  "speakers",
  "confidence",
  "loading",
] as const;

/** Client-writable inputs (wcBindable `inputs`). */
const CORE_INPUT_NAMES = [
  "engine",
  "codec",
  "profileId",
  "profileWords",
  "keepFillerToken",
  "resultUpdatedInterval",
  "segmenterProperties",
  "noLog",
] as const;

/**
 * Core commands. `start` is a long-running streaming command; `stop` (graceful,
 * flush + final) and `abort` (immediate) are load-bearing because cancellation
 * over `@wc-bindable/remote` is producer-side (docs/adr/0003 §5, docs/adr/0004).
 * `recognizeFile` is the Case-B1 file path. NOTE: audio frames do NOT arrive as
 * a wcBindable command — they ride the separate binary channel into `feedAudio`.
 */
const CORE_COMMANDS = [
  { name: "start", async: true },
  { name: "stop", async: true },
  { name: "abort" },
  { name: "reset" },
  { name: "recognizeFile", async: true },
] as const satisfies ReadonlyArray<{ readonly name: string; readonly async?: boolean }>;

function buildCoreWcBindable(): IWcBindable {
  return {
    protocol: "wc-bindable",
    version: 1,
    properties: [
      ...CORE_PROPERTY_NAMES.map((name) => ({ name, event: `ami-voice:${name}-changed` })),
      // `error` uses the unsuffixed event name (it is a signal, not a state
      // transition) — matches the family convention.
      { name: "error", event: "ami-voice:error" },
    ],
    inputs: CORE_INPUT_NAMES.map((name) => ({ name })),
    commands: CORE_COMMANDS.map((c) => ({ ...c })),
  };
}

/**
 * Headless AmiVoice recognition Core.
 *
 * Lives server-side. Holds the APPKEY-bearing provider, owns the recognition
 * session and every decision (engine/codec/profile policy, connection
 * lifecycle, result normalization), and publishes observable state. In realtime
 * mode the audio bytes arrive over the separate binary channel and are pushed
 * in via `feedAudio()`; they never cross the wcBindable surface.
 */
export class AmiVoiceCore extends EventTarget {
  static wcBindable: IWcBindable = buildCoreWcBindable();

  private readonly _target: EventTarget;
  private readonly _provider: IAmiVoiceProvider;
  /**
   * Optional session-id minter (relay mode, ADR 0006). When present, `start()`
   * returns the minted id so the browser can correlate its binary audio channel;
   * the server helper supplies this. Absent in local mode (no audio channel).
   */
  private readonly _mintSessionId?: () => string;
  /**
   * Transport this Core serves (docs/adr/0006). `"relay"` (default): the Core
   * opens the AmiVoice WSS and owns `s`/event handling. `"direct"`: the Core is
   * the server-side MINT AUTHORITY — `start()` returns approved-`s` + a one-time
   * APPKEY for the browser to open the WSS itself, and the Core opens no upstream.
   */
  private readonly _transport: AmiVoiceTransport;
  /** Per-session mint options (direct mode); the server helper supplies the peer `ipa`. */
  private readonly _mintOptions?: () => DirectMintOptions;
  /**
   * Relay: resolves once the session's audio channel has delivered everything
   * it will (it closed), or the helper gave up waiting. `stop()` awaits it
   * before the `e` flush — see `stop()` (SPEC §18). Never rejects.
   */
  private readonly _audioDrained?: () => Promise<void>;
  private _session: IRealtimeSession | null = null;
  /**
   * True while `start()` awaits its handshake (or its mint). `stop()` cancels
   * a handshake in progress; `_loading` alone cannot tell it from a file job,
   * which `stop()` must leave alone (SPEC §19).
   */
  private _starting = false;
  /**
   * The file job in flight (`recognizeFile`), or `null`. `abort()` / `reset()`
   * cancel it through this controller, so its HTTP request and its polling
   * stop instead of running on with `loading` true (SPEC §19).
   */
  private _fileJob: AbortController | null = null;
  /**
   * The graceful stop in flight, with the generation of the session it ends.
   * A second `stop()` of the same session joins it: the audio channel's close
   * and the `stop` command it comes with both end the session (SPEC §10), and
   * the session is flushed once.
   */
  private _stopping: { generation: number; done: Promise<void> } | null = null;
  /**
   * Bumped by every teardown (`abort`/`reset`/`_teardownSession`). `start()`
   * captures it before `await openRealtimeSession` and re-checks it after: if a
   * teardown intervened during the handshake, the just-opened session is released
   * instead of being resurrected with `recognizing/connected=true`. Mirrors the
   * generation pattern `MicCapture` uses for the same disconnect-during-start race.
   * The same value also identifies the live session: its callbacks (`_handlers`)
   * and a pending graceful `stop()` act only while it is unchanged.
   */
  private _sessionGeneration = 0;

  // inputs
  private _engine: AmiVoiceEngine = DEFAULT_ENGINE;
  private _codec: AmiVoiceCodec = DEFAULT_CODEC;
  private _profileId = "";
  private _profileWords = "";
  private _keepFillerToken = false;
  private _resultUpdatedInterval = 0;
  private _segmenterProperties = "";
  private _noLog = false;

  // outputs
  private _recognizing = false;
  private _connected = false;
  private _transcript = "";
  private _interim = "";
  private _segments: RecognitionSegment[] = [];
  private _speakers: SpeakerSegment[] = [];
  private _confidence = 0;
  private _loading = false;
  /**
   * Always a JSON-safe plain object (or `null`), never an `Error` instance: it
   * is read by the remote `sync` and carried by the `update`, both of which
   * remote ≥ 0.10 validates as a strict `JsonValue` (SPEC §17). See
   * `toSerializedError`.
   */
  private _error: SerializedError | null = null;
  /**
   * The exception behind `_error`, shaped by `toError` (an `Error` instance,
   * APPKEY redacted from `message`, `stack`, the `cause` chain and extra
   * fields). Server-side only; see `originalError`.
   */
  private _errorSource: Error | null = null;

  /**
   * @param provider APPKEY-bearing AmiVoice access.
   * @param target   Target-injection sink. When the Shell passes `this`, Core
   *                 events fire directly from the DOM element; otherwise events
   *                 fire from the Core itself.
   */
  constructor(
    provider: IAmiVoiceProvider,
    target?: EventTarget,
    options?: {
      mintSessionId?: () => string;
      transport?: AmiVoiceTransport;
      mintOptions?: () => DirectMintOptions;
      audioDrained?: () => Promise<void>;
    },
  ) {
    super();
    this._provider = provider;
    this._target = target ?? this;
    this._mintSessionId = options?.mintSessionId;
    this._transport = options?.transport ?? "relay";
    this._mintOptions = options?.mintOptions;
    this._audioDrained = options?.audioDrained;
  }

  private _emit(prop: string, value: unknown): void {
    const event = prop === "error" ? "ami-voice:error" : `ami-voice:${prop}-changed`;
    this._target.dispatchEvent(new CustomEvent(event, { detail: value }));
  }

  // ── inputs ──────────────────────────────────────────────────────────────────
  // `null` / `undefined` RESETS an input to its default (SPEC §7.2; wc-bindable
  // SPEC-extensions § Producer guidance P1/P2). `undefined` cannot cross the
  // remote wire (it is not a JsonValue), so a remote client — e.g. the Shell
  // forwarding React 19's `undefined` on a removed prop — sends `null`. Without
  // the reset, `engine`/`codec` would be stored as-is and `buildStartCommand`
  // would emit `s null null …` / `s LSB16K undefined …`. `engine` / `codec`
  // also reset on `""` (see `orDefault`); the other inputs store it as given.
  //
  // Every other value is CHECKED before it is stored (SPEC §7.2,
  // `inputValidation.ts`): its type, and the characters the `s` command cannot
  // carry. The inputs are client-writable, and a value such as
  // `profileId = 'x" segmenterProperties="useDiarizer=1'` or
  // `engine = "-a-general noInputTimeout=1"` used to add parameters of its own
  // to `s`; `noLog = "false"` (a string) selected the no-log endpoint. A setter
  // throws an `AmiVoiceError` (`invalid-param`) and keeps the previous value;
  // over the control channel that is the `setWithAck` rejection.
  get engine(): AmiVoiceEngine { return this._engine; }
  set engine(v: AmiVoiceEngine | null | undefined) { this._engine = checkToken("engine", orDefault(v, DEFAULT_ENGINE)); }
  get codec(): AmiVoiceCodec { return this._codec; }
  set codec(v: AmiVoiceCodec | null | undefined) { this._codec = checkToken("codec", orDefault(v, DEFAULT_CODEC)); }
  get profileId(): string { return this._profileId; }
  set profileId(v: string | null | undefined) { this._profileId = v == null ? "" : checkText("profileId", v); }
  get profileWords(): string { return this._profileWords; }
  set profileWords(v: string | null | undefined) { this._profileWords = v == null ? "" : checkText("profileWords", v); }
  get keepFillerToken(): boolean { return this._keepFillerToken; }
  set keepFillerToken(v: boolean | null | undefined) { this._keepFillerToken = v == null ? false : checkFlag("keepFillerToken", v); }
  get resultUpdatedInterval(): number { return this._resultUpdatedInterval; }
  set resultUpdatedInterval(v: number | null | undefined) { this._resultUpdatedInterval = v == null ? 0 : checkInterval("resultUpdatedInterval", v); }
  get segmenterProperties(): string { return this._segmenterProperties; }
  set segmenterProperties(v: string | null | undefined) { this._segmenterProperties = v == null ? "" : checkText("segmenterProperties", v); }
  get noLog(): boolean { return this._noLog; }
  set noLog(v: boolean | null | undefined) { this._noLog = v == null ? false : checkFlag("noLog", v); }

  // ── outputs (read-only) ──────────────────────────────────────────────────────
  get recognizing(): boolean { return this._recognizing; }
  get connected(): boolean { return this._connected; }
  get transcript(): string { return this._transcript; }
  get interim(): string { return this._interim; }
  get segments(): RecognitionSegment[] { return this._segments; }
  get speakers(): SpeakerSegment[] { return this._speakers; }
  get confidence(): number { return this._confidence; }
  get loading(): boolean { return this._loading; }
  get error(): SerializedError | null { return this._error; }

  /**
   * The exception behind `error`, for server-side logging and monitoring
   * (an error tracker's `captureException`, …). `error` is only the plain
   * `{ name, message, code?, resultCode?, retryable? }` that crosses the wire;
   * this is the `Error` it was projected from, as the Core caught it from the
   * provider / the session — class, `stack`, `cause` and extra fields kept.
   *
   * It is the caught value passed through `toError`: an `Error` is the same
   * instance; a frozen `Error`, a plain `{ message, … }` object or a bare
   * string becomes a new `Error` with the same `name` / `message` / `code` /
   * `resultCode` / `retryable` (a value too hostile to read becomes
   * `Error("unserializable error value")`). The APPKEY is redacted exactly as
   * `toError` does it (SPEC §14): in `message`, `stack`, every `cause` in the
   * chain and the extra fields, in place. An `Error` holding it where it
   * cannot be overwritten (a frozen `cause`, a read-only field) is rebuilt
   * like a frozen one instead, so this never carries the APPKEY in a form
   * `redactSecrets` recognizes (its registered value, `authorization=`,
   * `Bearer`, `u=`, …) unredacted.
   *
   * It changes together with `error`: set before the Core dispatches
   * `ami-voice:error`, so a listener on the Core (or on its `target`) can read
   * it, and `null` exactly when `error` is `null`:
   *
   * ```ts
   * core.addEventListener("ami-voice:error", () => {
   *   try {
   *     if (core.originalError) tracker.captureException(core.originalError);
   *   } catch {
   *     // a tracker that fails must not take the server down
   *   }
   * });
   * ```
   *
   * Catch inside the listener: on Node, `EventTarget` reports a listener's
   * throw (or an async listener's rejection) as the process's
   * `uncaughtException`, past the Core, which cannot contain it (SPEC §14).
   *
   * Only failures the Core publishes on `error` appear here. A command that
   * rejects instead — a direct-mode mint failure (SPEC §11.4), anything the
   * remote shell answers with a `throw` — leaves it untouched; the server
   * helper's `logger` records those.
   *
   * Deliberately NOT declared in `wcBindable`: `RemoteShellProxy` reads,
   * forwards and accepts only declared names, so this value never reaches a
   * `sync`, an `update` or a command, and the browser keeps receiving the
   * plain `error` (SPEC §17: no server stack or cause on the wire). Returned
   * as-is, not copied.
   */
  get originalError(): Error | null { return this._errorSource; }

  private _setRecognizing(v: boolean): void { if (this._recognizing !== v) { this._recognizing = v; this._emit("recognizing", v); } }
  private _setConnected(v: boolean): void { if (this._connected !== v) { this._connected = v; this._emit("connected", v); } }
  private _setTranscript(v: string): void { if (this._transcript !== v) { this._transcript = v; this._emit("transcript", v); } }
  private _setInterim(v: string): void { if (this._interim !== v) { this._interim = v; this._emit("interim", v); } }
  private _setSegments(v: RecognitionSegment[]): void { this._segments = v; this._emit("segments", v); }
  private _setSpeakers(v: SpeakerSegment[]): void { this._speakers = v; this._emit("speakers", v); }
  private _setConfidence(v: number): void { if (this._confidence !== v) { this._confidence = v; this._emit("confidence", v); } }
  private _setLoading(v: boolean): void { if (this._loading !== v) { this._loading = v; this._emit("loading", v); } }
  /**
   * Publish a failure (or `null` to clear). Every thrown value is shaped HERE:
   * first into the server-side `Error` (`toError`, kept as `originalError`),
   * then into its wire projection (`toSerializedError`), so the getter and the
   * emitted detail are the same JSON-safe, redacted object — the one
   * choke-point for what crosses the wire. Both are assigned before the
   * dispatch, so an `ami-voice:error` listener reads the pair that belongs to
   * its event.
   */
  private _setError(err: unknown): void {
    let source: Error | null = null;
    if (err != null) {
      try {
        source = toError(err);
      } catch {
        // A hostile value (throwing getter / `toString`) must not turn the
        // Core's "publish to `error`, never reject" path (SPEC §17) into a
        // throw — nor reach a server log unredacted. Same text as
        // `toSerializedError`'s fallback.
        source = new Error("unserializable error value");
      }
    }
    this._errorSource = source;
    const v = toSerializedError(source);
    this._error = v;
    this._emit("error", v);
  }

  private _currentOptions(): RecognitionOptions {
    return {
      engine: this._engine,
      codec: this._codec,
      profileId: this._profileId || undefined,
      profileWords: this._profileWords || undefined,
      keepFillerToken: this._keepFillerToken || undefined,
      resultUpdatedInterval: this._resultUpdatedInterval || undefined,
      segmenterProperties: this._segmenterProperties || undefined,
      noLog: this._noLog || undefined,
    };
  }

  /**
   * Callbacks for ONE session, opened while `_sessionGeneration === generation`.
   * Once that session is torn down (stop / abort / reset / its own close) the
   * generation moves on and these callbacks go inert: a session the Core has
   * already left MUST NOT touch the state of the next one (SPEC §10). The
   * platform WebSocket fires `onclose` asynchronously after `abort()` or a
   * graceful stop's `close()`, so without this gate that late close ran
   * `_teardownSession()` against a NEWER session — aborting its handshake
   * (`abort(); start()` resolved `null`) or, once it was live, nulling `_session`
   * and flipping `recognizing=false` while its upstream socket stayed open
   * (orphaned). Results/errors arriving after `abort()` are likewise dropped
   * (SPEC §18: no trailing result).
   */
  private _handlers(generation: number): RealtimeSessionHandlers {
    const current = (): boolean => generation === this._sessionGeneration;
    return {
      onSegmentStart: () => { /* S — reserved for VAD-driven UI hooks */ },
      onSegmentEnd: () => { /* E — reserved for VAD-driven UI hooks */ },
      onRecognitionStart: () => { /* C */ },
      // A custom provider's interim may lack `text`; keep `interim` a string,
      // and a well-formed one: remote ≥ 0.13 drops an update holding an
      // unpaired surrogate (`toWellFormed`).
      onInterim: (r) => { if (current()) this._setInterim(typeof r?.text === "string" ? toWellFormed(r.text) : ""); },
      onFinal: (r) => { if (current()) this._appendFinal(r); },
      onError: (e) => { if (current()) this._setError(e); },
      onClose: () => { if (current()) this._teardownSession(); },
    };
  }

  /**
   * Append one finalized segment. It is re-normalized first (`normalizeSegment`)
   * because a custom provider may hand over `utteranceid: undefined`, a NaN
   * `confidence` or a string with an unpaired surrogate; one such non-JsonValue
   * entry in `segments` would make remote ≥ 0.10 (≥ 0.13 for the surrogate)
   * drop every later `segments` / `speakers` update until `reset()`.
   * Returns the normalized segment.
   */
  private _appendFinal(raw: RecognitionSegment): RecognitionSegment {
    const segment = normalizeSegment(raw);
    this._setSegments([...this._segments, segment]);
    // `speakers` is the derived, final-only speaker view (docs/adr/0007).
    this._setSpeakers([...this._speakers, toSpeakerSegment(segment)]);
    this._setTranscript(this._transcript + segment.text);
    this._setConfidence(segment.confidence);
    this._setInterim("");
    return segment;
  }

  private _teardownSession(): void {
    // Invalidate any in-flight `start()` handshake so a session resolving AFTER
    // this teardown is released rather than resurrected (abort/disconnect race).
    this._sessionGeneration++;
    this._session = null;
    // The hypothesis in progress belongs to the session that just ended —
    // stopped, aborted, dropped or failed. Left in place it stayed visible
    // after `abort()` and an upstream drop, and through the next `start()`
    // until that session's first result (SPEC §10, §10.1).
    this._setInterim("");
    this._setRecognizing(false);
    this._setConnected(false);
  }

  // ── commands ──────────────────────────────────────────────────────────────────

  /**
   * Open a realtime session.
   *
   * Relay/local: opens the AmiVoice WSS; failures publish to `error` rather than
   * reject. Returns the minted session id (relay) for the browser to bind its
   * audio channel to, or `null` (local / on failure / already active). On a
   * failure the `error` update is emitted BEFORE this resolves, so on the
   * ordered control channel the browser already holds the real cause (and
   * `recognizing=false`, `loading=false`) when it sees the `null`.
   *
   * "Already active" includes a session that is still draining a graceful
   * `stop()` (`recognizing` stays true until it settles) and a cancelled
   * handshake (`loading` stays true until it settles): the Core does not queue a
   * start behind them. A caller that issued that stop / cancel waits for it
   * first — the Shell does (SPEC §10.2).
   *
   * Direct (docs/adr/0006): the Core opens NO upstream — it mints a one-time
   * APPKEY + approved `s` command and returns them as `DirectSessionInfo` for the
   * browser to open the WSS itself (exactly `{ endpoint, sCommand }` — a
   * provider's result is re-shaped by `toDirectSessionInfo`, and a malformed one
   * is a mint failure). Mint failures REJECT here (rather than
   * publishing to this server-side Core's `error`, which the browser does not
   * bind) so the failure surfaces over `invoke("start")` to the browser's
   * in-page Core, which then publishes it to the bound `error`. The rejection is
   * always an `Error` instance (`toError`): remote ≥ 0.10 turns a non-Error
   * throw into `NonErrorThrow` / `"[object Object]"`, losing the cause.
   */
  async start(): Promise<string | DirectSessionInfo | null> {
    if (this._recognizing || this._loading) return null;
    this._setError(null);
    this._setLoading(true);
    this._starting = true;
    // Capture the teardown generation BEFORE the handshake await. `abort()` /
    // `reset()` (e.g. a disconnectedCallback racing start()) bump it via
    // `_teardownSession()`; if it changed by the time the session resolves, the
    // caller asked to stop — release the freshly-opened session rather than
    // resurrect it as `recognizing=true` with an orphaned upstream socket.
    const generation = this._sessionGeneration;
    try {
      if (this._transport === "direct") {
        if (!this._provider.prepareDirectSession) {
          throw new AmiVoiceError("^", "provider does not support direct mode (no prepareDirectSession)");
        }
        return toDirectSessionInfo(
          await this._provider.prepareDirectSession(this._currentOptions(), this._mintOptions?.()),
        );
      }
      const session = await this._provider.openRealtimeSession(this._currentOptions(), this._handlers(generation));
      if (generation !== this._sessionGeneration) {
        // A teardown intervened during the handshake; drop the orphaned session.
        // Quietly: the Core has left it, so a custom session's throwing
        // `abort()` is not this start's failure to publish (SPEC §10, §18).
        try { session.abort(); } catch { /* released either way */ }
        return null;
      }
      this._session = session;
      this._setConnected(true);
      this._setRecognizing(true);
      return this._mintSessionId ? this._mintSessionId() : null;
    } catch (err) {
      if (this._transport === "direct") throw toError(err);
      this._setError(err);
      this._teardownSession();
      return null;
    } finally {
      this._starting = false;
      this._setLoading(false);
    }
  }

  /**
   * Graceful stop: flush remaining audio, await the trailing final result.
   *
   * It ends a realtime session, or cancels a `start()` handshake in progress.
   * It does NOT touch a file job (`recognizeFile`): a stray `stop()` — a UI
   * toggle, the end of a recording — used to drop a job's result without an
   * error. `abort()` / `reset()` are what cancel a file job (SPEC §19).
   *
   * Relay: the audio travels on its own socket, with no ordering against the
   * control channel this command arrives on. Sending `e` at once let audio
   * that was already on its way arrive AFTER `e` (measured: 14 of 20 frames of
   * 32 KiB). So the flush first waits until the session's audio channel has
   * delivered everything (`audioDrained`, bounded by the helper — SPEC §18).
   */
  async stop(): Promise<void> {
    const session = this._session;
    if (!session) {
      // A stop() during the connect handshake (before `_session` is set) is NOT a
      // no-op: a graceful flush is meaningless for a session that has not yet
      // connected/streamed, but the request to stop must still INVALIDATE the
      // in-flight handshake. Bump the generation (via `_teardownSession`) so the
      // resolving start() takes its generation-mismatch branch and aborts the
      // just-opened session instead of resurrecting it as `recognizing=true` with
      // an orphaned upstream socket (mirrors abort()/reset() mid-handshake).
      if (this._starting) this._teardownSession();
      return;
    }
    // The graceful drain can take until the `e` ack (or the ~5 s fallback, SPEC
    // §18). If this session is torn down meanwhile — an `abort()` / `reset()`, its
    // own close — and a newer `start()` begins, this stop's settle must not tear
    // the NEWER session down nor publish an error against it.
    const generation = this._sessionGeneration;
    if (this._stopping?.generation === generation) return this._stopping.done;
    const done = this._flush(session, generation);
    this._stopping = { generation, done };
    try {
      await done;
    } finally {
      if (this._stopping?.done === done) this._stopping = null;
    }
  }

  /** The graceful stop of one session (see `stop()`). Never rejects. */
  private async _flush(session: IRealtimeSession, generation: number): Promise<void> {
    try {
      if (this._audioDrained) {
        await this._audioDrained();
        // Aborted, reset or closed while the audio drained: nothing to flush.
        if (generation !== this._sessionGeneration) return;
      }
      await session.stop();
    } catch (err) {
      if (generation === this._sessionGeneration) this._setError(err);
    } finally {
      if (generation === this._sessionGeneration) this._teardownSession();
    }
  }

  /**
   * Immediate teardown — drop the session with no trailing result.
   *
   * The teardown always runs, even when the session's own `abort()` throws:
   * the shared loop's never does (its close is quiet), but a custom
   * provider's session may. Its throw then still reaches the caller — the
   * remote `abort` command answers with it, as a `throw` the server helper
   * strips and logs (SPEC §17) — but the Core has left the session first
   * (`recognizing` / `connected` = false, its callbacks inert, the relay token
   * reaped). It is not published to `error`. The server helper's `dispose()`
   * catches it and logs it (SPEC §18).
   */
  abort(): void {
    // A file job in flight is cancelled as well: its request and its polling
    // stop (the provider's `signal`), `recognizeFile` resolves `[]` without an
    // error, and `loading` clears as soon as the provider settles (SPEC §19).
    const job = this._fileJob;
    this._fileJob = null;
    job?.abort();
    try {
      this._session?.abort();
    } finally {
      this._teardownSession();
    }
  }

  /**
   * Clear accumulated results back to idle (also aborts any live session).
   * A session `abort()` that throws does not keep the results (see `abort()`);
   * the throw is the caller's.
   */
  reset(): void {
    try {
      this.abort();
    } finally {
      this._setTranscript("");
      this._setInterim("");
      this._setSegments([]);
      this._setSpeakers([]);
      this._setConfidence(0);
      this._setError(null);
    }
  }

  /**
   * Case-B1 file recognition. Appends results to `segments` / `transcript`.
   *
   * One thing at a time (SPEC §19): the Core has one result history and one
   * `loading`. While a realtime session is live (or starting), or another file
   * job runs, the call is REFUSED — `error` (`cancelled`) is published and it
   * resolves `[]` — instead of running alongside. Run alongside, a recording's
   * `stop()` dropped the job's result without an error (they shared the
   * generation counter), a job that completed during a recording cleared its
   * `interim` and landed in the middle of its transcript, and the first of two
   * jobs to finish cleared `loading` for both.
   *
   * `abort()` / `reset()` cancel the job: the provider's request is aborted
   * (`context.signal`) and this resolves `[]` with no error. `stop()` does not.
   */
  async recognizeFile(audio: Blob | Uint8Array): Promise<RecognitionSegment[]> {
    if (this._recognizing || this._loading) {
      this._setError(new AmiVoiceError(
        "c", "recognizeFile() refused: a recognition session or another file job is active",
      ));
      return [];
    }
    this._setError(null);
    this._setLoading(true);
    const job = new AbortController();
    this._fileJob = job;
    // Capture the teardown generation BEFORE the (possibly long: async-job poll)
    // await, mirroring start()'s handshake guard. If `reset()` / `abort()` runs
    // while the provider call is in flight it bumps the generation and clears the
    // accumulated state; without this check the resolving recognizeFile() would
    // re-append the just-fetched segments onto the state the consumer reset away.
    const generation = this._sessionGeneration;
    try {
      const segments = await this._provider.recognizeFile(audio, this._currentOptions(), { signal: job.signal });
      // A teardown intervened during the await; the consumer asked for a clean
      // slate — drop the stale file results rather than repopulate the cleared
      // transcript/segments/speakers/confidence.
      if (generation !== this._sessionGeneration) return [];
      // Return the normalized segments (what `segments` now holds), not the
      // provider's raw objects.
      return segments.map((seg) => this._appendFinal(seg));
    } catch (err) {
      // Cancelled by `abort()` / `reset()`: the rejection is the aborted
      // request's own, not a failure to publish (and not onto a cleared `error`).
      if (generation !== this._sessionGeneration) return [];
      this._setError(err);
      return [];
    } finally {
      if (this._fileJob === job) this._fileJob = null;
      this._setLoading(false);
    }
  }

  /**
   * The session's audio source has ended — relay: its audio channel closed
   * (SPEC §10). Not a wcBindable command, like `feedAudio`.
   *
   * No more audio will arrive, so the session is flushed and ended as by
   * `stop()`: the trailing final result is kept. With a `reason` (the channel
   * did not close cleanly) that reason is published to `error` first. A no-op
   * without a live session, so the close that follows `stop()` / `abort()` —
   * or one that arrives after the session ended — does nothing. Never throws.
   */
  endAudio(reason?: unknown): void {
    if (!this._session) return;
    if (reason != null) this._setError(reason);
    void this.stop();
  }

  /**
   * Push one already-framed audio chunk into the live session. Called by the
   * binary audio channel (docs/adr/0003) — NOT a wcBindable command, so audio
   * never crosses the JSON control wire.
   *
   * Never throws. It runs from the relay audio channel's message listener (the
   * server's `ws` dispatch: a throw there is the server PROCESS's uncaught
   * exception — Node exits) and from the mic's frame callback. The shared loop
   * contains its own socket's throw (`failSession`), but a custom provider's
   * session may throw from `feedAudio`; the Core then ends that session the
   * same way, once: the thrown value is published to `error` as is (`toError`
   * redacts it, `originalError` keeps it — SPEC §14 / §17), the session ends
   * as on an upstream close (`recognizing` / `connected` = false, finalized
   * state kept, the relay token reaped) without a second error, and the
   * session is let go of with its `abort()`, quietly. Later frames find no
   * session and are dropped; whatever the session still delivers is ignored
   * (its generation is over), and `stop()` / `abort()` afterwards are no-ops.
   * A session that already ended itself inside `feedAudio` (its own
   * `onClose`) before throwing has reported its end: the throw is dropped.
   */
  feedAudio(bytes: Uint8Array): void {
    const session = this._session;
    if (!session) return;
    const generation = this._sessionGeneration;
    try {
      session.feedAudio(bytes);
    } catch (err) {
      if (generation !== this._sessionGeneration) return;
      this._setError(err);
      this._teardownSession();
      // After the teardown, so whatever the session reports from its abort
      // (an onClose, an onError) finds its callbacks inert.
      try { session.abort(); } catch { /* the session is over either way */ }
    }
  }
}
