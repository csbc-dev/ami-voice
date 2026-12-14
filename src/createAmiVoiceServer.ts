import { AmiVoiceCore } from "./core/AmiVoiceCore.js";
import { AmiVoiceProvider } from "./providers/AmiVoiceProvider.js";
import type { IAmiVoiceProvider, AmiVoiceTransport, SerializedError } from "./types.js";
import { AmiVoiceError, getErrorCode, type AmiVoiceErrorCode } from "./errorCodes.js";
import { redactSecrets, registerKnownSecret } from "./redact.js";
import { toSerializedError } from "./normaliseError.js";
import { readProcessEnv } from "./processEnv.js";
import {
  RemoteShellProxy, type ServerTransport, type ServerMessage, type RemoteSerializedError,
} from "@wc-bindable/remote";

/**
 * Server-side realtime helper (docs/adr/0003, docs/adr/0006). Owns the per-
 * connection `AmiVoiceCore` (+ APPKEY-bearing provider) behind a
 * `@wc-bindable/remote` `RemoteShellProxy`, plus the session table the relay
 * audio channel needs. Modeled on auth0's `createAuthenticatedWSS` — it does NOT
 * bundle a WebSocket library; the integrator hands it the authenticated sockets.
 *
 * Two transports (docs/adr/0006), selected by `transport` at construction:
 *  - **relay** (default): on `start()` the Core mints an opaque session token;
 *    the integrator routes the browser's binary audio WebSocket to
 *    `handleAudioConnection(socket, token)`, which validates the token and pipes
 *    frames into `core.feedAudio`. Audio traverses the server. The two channels
 *    end together (SPEC §10): a session has ONE audio socket; when it closes the
 *    session is flushed and ended, and when the session ends — or the control
 *    connection is disposed — the helper closes the audio socket.
 *  - **direct** (opt-in): on `start()` the Core mints a short-lived, optionally
 *    IP-restricted one-time APPKEY + approved `s` command and returns them as the
 *    `invoke` result; the browser opens the AmiVoice WSS itself. Audio bypasses
 *    the server; there is no audio channel. The permanent APPKEY never leaves
 *    the server in either mode.
 *
 * SECURITY (SPEC §14): the integrator MUST authenticate the peer before calling
 * either handler, MUST pass the audio token from `Sec-WebSocket-Protocol` (not
 * the query string), and SHOULD pass the peer address (direct) so the mint can
 * IP-restrict the one-time APPKEY.
 */

/**
 * One structured log record from the server helper (Phase 3.5). A discriminated
 * union so an integrator can route by `type` to their own logger. NOTE: it never
 * carries the APPKEY (server-only) nor the raw audio session token (a bearer the
 * SPEC §11.3 keeps out of logs); `error` carries only the normalized `code` +
 * redacted message (+ redacted server `stack`, see below), never wire payloads.
 *
 * `error` is logged for every error the Core publishes on `error`, AND for every
 * remote `throw` the shell answers a browser call with (e.g. a direct-mode mint
 * failure). For the latter, `stack` holds the server-side stack trace and
 * `cause` the (JSON-serialized, redacted) cause chain that the helper withheld
 * from the browser (SPEC §17). For the former, the record is only the
 * published `code` + `message`; the exception itself (class, `stack`, `cause`)
 * is `AmiVoiceCore.originalError`, read from an `ami-voice:error` listener on
 * `AmiVoiceControlSession.core` (SPEC §14).
 *
 * It is also logged for a throw the helper catches in its own socket callbacks
 * rather than let it reach the server process (SPEC §17, §18): a custom
 * provider's session whose `abort()` throws when `dispose()` runs, a control
 * transport whose `dispose()` throws (when `dispose()` runs, or when the shell
 * disposes itself on the transport's close), and anything escaping
 * `core.feedAudio` in the audio listener (once per audio connection; by design
 * nothing does). That record carries the redacted `message`, the `code` and,
 * for an `Error`, the redacted `stack`.
 */
export type AmiVoiceServerLogEvent =
  | { type: "control-open"; transport: AmiVoiceTransport; peerAddress?: string }
  | { type: "control-close"; transport: AmiVoiceTransport; peerAddress?: string }
  | { type: "audio-open" }
  /**
   * The audio socket of a live session closed. `clean`: a normal close (code
   * 1000 / 1005, or a socket that reports no code) — the end of the audio.
   * Otherwise the session ends with a `channel-lost` error (SPEC §10).
   */
  | { type: "audio-close"; clean: boolean }
  /**
   * `unknown-session`: no live session for the token. `already-attached`: the
   * session already has its audio socket. `session-ending`: a graceful stop is
   * flushing the session.
   */
  | { type: "audio-rejected"; reason: "unknown-session" | "already-attached" | "session-ending" }
  | { type: "error"; code?: AmiVoiceErrorCode; message: string; stack?: string; cause?: string };

/**
 * Injectable structured logger (Phase 3.5). Default is a no-op. A logger that
 * throws loses that record and nothing else: the helper catches the throw and
 * carries on (SPEC §14).
 */
export type AmiVoiceServerLogger = (event: AmiVoiceServerLogEvent) => void;

export interface AmiVoiceRelayServerOptions {
  /** Provider factory (one per control connection). Defaults to `new AmiVoiceProvider()`. */
  createProvider?: () => IAmiVoiceProvider;
  /** Transport (docs/adr/0006). Default `"relay"`. */
  transport?: AmiVoiceTransport;
  /** Direct mode: one-time-APPKEY expiry in seconds when the peer IP is known. Default 30. */
  epi?: number;
  /** Direct mode: shorter expiry when the peer IP is unknown (NAT/proxy — Q12). Default 10. */
  epiWithoutIpa?: number;
  /**
   * Structured logger (Phase 3.5). Receives connection open/close, rejected audio
   * frames, emitted Core errors, the errors sent to the browser as a remote
   * `throw` (with the server stack and cause the browser does not get), and the throws
   * the helper catches in its own socket callbacks. Default: no-op.
   * Sensitive values (APPKEY, audio token, wire payloads) are never passed to it.
   * It is called from socket and event callbacks (the control socket's `close`,
   * the audio socket's `message`, the Core's event dispatch), so a throw from it
   * is caught and dropped: the record is lost, the session and the reply go on.
   */
  logger?: AmiVoiceServerLogger;
  /**
   * Relay: how long a graceful `stop` waits, in ms, for the session's audio
   * socket to close before it sends `e` (SPEC §18). The helper closes the
   * socket itself when the `stop` arrives, so this only bounds a peer that
   * does not complete the close. Default 1000.
   */
  audioDrainTimeoutMs?: number;
}

/** Per-control-connection options (direct mode uses the peer address for `ipa`). */
export interface AmiVoiceControlConnectionOptions {
  /** Peer source address; direct mode binds the one-time APPKEY's `ipa` to it. */
  peerAddress?: string;
}

export interface AmiVoiceControlSession {
  core: AmiVoiceCore;
  shell: RemoteShellProxy;
  /**
   * Tear down: drop the session token, dispose the shell, abort the Core.
   * Safe to call from the control socket's `close` listener: it never throws.
   * The shell's dispose and the Core's abort both run, whichever of them
   * throws — a transport whose `dispose()` throws, a session whose `abort()`
   * throws (a custom provider's) — and what they throw is logged.
   */
  dispose(): void;
}

/**
 * Minimal audio-socket shape — accepts both `ws` (`.on`) and browser
 * (`.onmessage` / `.onclose`). The helper listens for `message` and `close`:
 * `ws` passes `(data, isBinary)` and `(code, reason)`; a browser-style socket
 * an event with `data` / `code`.
 */
export interface AudioSocketLike {
  on?(event: string, listener: (...args: any[]) => void): void;
  onmessage?: ((event: { data: unknown }) => void) | null;
  onclose?: ((event: { code?: number }) => void) | null;
  close(): void;
}

/** One control connection's relay state: its Core and the audio side of its session. */
interface RelayConnection {
  core: AmiVoiceCore;
  /** The live session's token, or `null` between sessions. */
  token: string | null;
  /** The session's audio socket while it is attached and open. */
  audio: AudioSocketLike | null;
  /** Set while a graceful stop waits for `audio` to close; called when it does. */
  onAudioClosed: (() => void) | null;
  /** A graceful stop has begun: the session takes no new audio socket. */
  draining: boolean;
}

export interface AmiVoiceRelayServer {
  /** Wire an authenticated control transport to a fresh Core + shell. */
  handleControlConnection(
    transport: ServerTransport,
    options?: AmiVoiceControlConnectionOptions,
  ): AmiVoiceControlSession;
  /**
   * Wire an authenticated binary audio socket to its session (relay only).
   * Returns false if the token is unknown — and always false in direct mode,
   * where audio bypasses the server.
   */
  handleAudioConnection(socket: AudioSocketLike, token: string): boolean;
  /** Live session count (diagnostics / tests). Always 0 in direct mode. */
  sessionCount(): number;
}

function toUint8(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null; // a text frame as a browser-style socket delivers it (a string)
}

/**
 * Copy of a serialized remote error without `stack` and without `cause`. Only
 * `name`, `message` and `code` reach the browser: a cause chain carries the
 * server's internals (`connect ECONNREFUSED 10.0.0.5:443`, downstream error
 * payloads, a custom provider's diagnostics); `toError` redacts only the APPKEY
 * from it.
 *
 * The strings that do cross are redacted (`redactSecrets`) here as well: a
 * rejection the Core builds with `toError` already is, but a command can throw
 * past it (a custom session's `abort()`), and its `message` would otherwise be
 * sent as it is.
 */
function forTheBrowser(error: unknown): unknown {
  if (typeof error !== "object" || error === null || Array.isArray(error)) return error;
  const { stack: _stack, cause: _cause, ...rest } = error as Record<string, unknown>;
  for (const [key, value] of Object.entries(rest)) {
    if (typeof value === "string") rest[key] = redactSecrets(value);
  }
  return rest;
}

/**
 * Wrap a control transport so that no SERVER stack trace or cause reaches the
 * browser, while the server log gets both.
 *
 * Since 0.11 (wc-bindable-protocol#38) `RemoteShellProxy` leaves `stack` and
 * `cause` out of a `throw` envelope unless it is constructed with
 * `includeStack` / `includeCause`, and it logs nothing about the error it
 * answers with. Its envelope is the only place the helper sees a failed call —
 * a direct-mode mint failure, a custom session's `abort()` that throws — so
 * the helper's shell opts in to both, with this wrapper as its transport:
 * `onThrow` gets the envelope's error with them, for the server log, and the
 * integrator's transport gets a copy without them (`forTheBrowser`). The opt-in
 * and the wrapper go together: an opted-in shell on an unwrapped transport
 * would send the server's stack (file paths, module layout, dependency
 * versions) and cause chain to the browser (SPEC §17).
 *
 * Stripping here — the last hop before the wire — instead of on the thrown
 * error covers every `throw` this shell sends, whatever was thrown, by which
 * command (or input setter), with whatever `cause` chain. The `cause` chain is
 * dropped as well: the spec's Security note says producers SHOULD redact it by
 * default on an untrusted boundary. `name` / `message` / `code` cross,
 * redacted (`resultCode` / `retryable` never ride the envelope); the thrown
 * error itself is untouched, so an in-process caller of the Core — and the
 * in-page Core of local mode, which never passes through this helper — keeps
 * its full stack.
 *
 * The same wrapper keeps the shell's close handler from throwing (SPEC §18).
 * `RemoteShellProxy` disposes itself when the transport reports its close,
 * and that dispose calls the transport's own `dispose()`, from inside the
 * transport's socket `close` dispatch (`WebSocketServerTransport` listens
 * before the integrator does). A `dispose()` that throws there is the server
 * process's uncaught exception, and the socket's later `close` listeners
 * never run — the integrator's, which calls the session's `dispose()`, so the
 * Core would never be aborted. `onCloseThrow` logs it instead.
 */
function withoutThrowInternals(
  transport: ServerTransport,
  onThrow: (error: unknown) => void,
  onCloseThrow: (thrown: unknown) => void,
): ServerTransport {
  return {
    send: (message: ServerMessage) => {
      if (message.type === "throw") {
        onThrow(message.error);
        transport.send({ ...message, error: forTheBrowser(message.error) });
        return;
      }
      transport.send(message);
    },
    onMessage: (handler) => transport.onMessage(handler),
    onClose: (handler) => transport.onClose?.(() => {
      try {
        handler();
      } catch (err) {
        onCloseThrow(err);
      }
    }),
    dispose: () => transport.dispose?.(),
  };
}

export function createAmiVoiceRelayServer(
  options: AmiVoiceRelayServerOptions = {},
): AmiVoiceRelayServer {
  const sessions = new Map<string, RelayConnection>();
  const audioDrainTimeoutMs = options.audioDrainTimeoutMs ?? 1000;
  const createProvider = options.createProvider ?? (() => new AmiVoiceProvider());
  const transportMode: AmiVoiceTransport = options.transport ?? "relay";
  const epi = options.epi ?? 30;
  const epiWithoutIpa = options.epiWithoutIpa ?? 10;
  const logger = options.logger;
  // Every record goes through `log`, which never lets the integrator's logger
  // throw past it (SPEC §14). Records are written from the control socket's
  // `close` listener (`dispose()`), the audio socket's dispatch, the Core's
  // event dispatch (`onCoreError`: Node's `EventTarget` turns a listener's
  // throw into the process's `uncaughtException`) and the integrator's own
  // `connection` handler, where a throw would also skip what follows the
  // record: returning the session, closing a rejected audio socket. The
  // logger's throw is dropped along with the record — the logger is the only
  // sink there is.
  const log: AmiVoiceServerLogger = (event) => {
    if (!logger) return;
    try {
      logger(event);
    } catch { /* the record is lost; the helper carries on */ }
  };
  // The default provider registers its own secrets; these cover a custom one
  // that reads the same environment (redact.ts, `registerKnownSecret`).
  registerKnownSecret(readProcessEnv("AMIVOICE_APPKEY"));
  registerKnownSecret(readProcessEnv("AMIVOICE_SERVICE_PASSWORD"));

  // A value thrown inside the helper's own socket callbacks, where it must not
  // escape (the server process's uncaught exception), logged redacted instead:
  // its `message` and `code` as the Core would publish them
  // (`toSerializedError`, which also copes with a hostile value) and, for an
  // `Error`, its `stack`. Shaping it never throws past here either.
  const logThrown = (thrown: unknown): void => {
    try {
      const shaped = toSerializedError(thrown) ?? { name: "Error", message: String(thrown) };
      const record: Extract<AmiVoiceServerLogEvent, { type: "error" }> = { type: "error", message: shaped.message };
      const code = getErrorCode(shaped);
      if (code) record.code = code;
      if (thrown instanceof Error && typeof thrown.stack === "string") record.stack = redactSecrets(thrown.stack);
      log(record);
    } catch { /* nothing more to do */ }
  };

  // Detach and close a connection's audio socket: its session is over (SPEC
  // §10: the paired channel goes with the session). Detached FIRST, so the
  // close it causes — and any frame still arriving — is not taken for the next
  // session's. A stale socket used to stay usable after `stop()`; `start()`
  // and feed the NEW session, because it was bound to the Core, not the token.
  const closeAudio = (conn: RelayConnection): void => {
    const socket = conn.audio;
    conn.audio = null;
    const waiter = conn.onAudioClosed;
    conn.onAudioClosed = null;
    if (socket) {
      try {
        socket.close();
      } catch (err) {
        logThrown(err);
      }
    }
    waiter?.();
  };
  // End a connection's session on the helper's side: the token is no longer
  // routable and the audio socket is closed.
  const releaseSession = (conn: RelayConnection): void => {
    if (conn.token) sessions.delete(conn.token);
    conn.token = null;
    closeAudio(conn);
  };
  // `AmiVoiceCore.stop()` awaits this before the `e` flush (SPEC §18). Audio
  // and the `stop` command travel on different sockets, so frames sent before
  // the stop can still be on their way: wait until the audio socket has closed
  // — everything before its close has then been fed — or the bound passes. The
  // helper closes the socket itself, for a client that leaves it open. Never
  // rejects.
  const audioDrained = (conn: RelayConnection): Promise<void> => {
    conn.draining = true;
    const socket = conn.audio;
    if (!socket) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      // The bound passed with the socket still open: it is detached, so that
      // nothing it delivers later is fed after the `e`.
      const timer = setTimeout(() => {
        if (conn.audio === socket) conn.audio = null;
        finish();
      }, audioDrainTimeoutMs);
      const earlier = conn.onAudioClosed; // a second stop() joins the first wait
      conn.onAudioClosed = () => { earlier?.(); finish(); };
      try {
        socket.close();
      } catch (err) {
        logThrown(err);
        finish();
      }
    });
  };

  return {
    handleControlConnection(
      transport: ServerTransport,
      connOptions: AmiVoiceControlConnectionOptions = {},
    ): AmiVoiceControlSession {
      let core: AmiVoiceCore;
      // Relay state of this connection; `conn.core` is set right below.
      const conn = { token: null, audio: null, onAudioClosed: null, draining: false } as unknown as RelayConnection;
      if (transportMode === "direct") {
        // Direct (docs/adr/0006): no audio channel / session token. The Core mints
        // a one-time APPKEY bound to the peer IP where known; degrade to a shorter
        // expiry with no `ipa` behind NAT/proxy (Q12).
        const peer = connOptions.peerAddress;
        core = new AmiVoiceCore(createProvider(), undefined, {
          transport: "direct",
          mintOptions: () => (peer ? { ipa: peer, epi } : { epi: epiWithoutIpa }),
        });
      } else {
        core = new AmiVoiceCore(createProvider(), undefined, {
          mintSessionId: () => {
            releaseSession(conn); // a re-`start()` re-mints
            conn.draining = false;
            conn.token = crypto.randomUUID();
            sessions.set(conn.token, conn);
            return conn.token;
          },
          audioDrained: () => audioDrained(conn),
        });
      }
      conn.core = core;
      // The browser gets every `throw` without its server stack; the log keeps it
      // (redacted — an echoed `authorization=<APPKEY>` can sit in a stack's first
      // line). Logging must never stop the reply from being sent: neither the
      // logger (`log`) nor the shaping below throws past here.
      const onThrow = (error: unknown): void => {
        try {
          const { message, stack, cause } = error as RemoteSerializedError;
          const record: Extract<AmiVoiceServerLogEvent, { type: "error" }> = {
            type: "error",
            message: redactSecrets(String(message)),
          };
          const code = getErrorCode(error);
          if (code) record.code = code;
          if (typeof stack === "string") record.stack = redactSecrets(stack);
          if (cause !== undefined) record.cause = redactSecrets(JSON.stringify(cause));
          log(record);
        } catch { /* the reply still goes out */ }
      };
      // `includeStack` / `includeCause`: the shell's own transport is the
      // in-process `withoutThrowInternals` wrapper, not the wire. The shell puts
      // the thrown error's stack and cause on the envelope it hands the wrapper,
      // `onThrow` logs them, and the wrapper sends the browser a copy without
      // them. The two go together: never opt in on an unwrapped transport.
      const shell = new RemoteShellProxy(
        core,
        withoutThrowInternals(transport, onThrow, logThrown),
        { includeStack: true, includeCause: true },
      );
      // Log emitted Core errors (normalized code + message only — never payloads).
      // The detail is the Core's JSON-safe `SerializedError` — the same object the
      // shell forwards to the browser as the `error` update (SPEC §17). The
      // exception behind it stays on `core.originalError` for the integrator.
      // This runs inside the Core's dispatch: on Node a throw here would be
      // the process's `uncaughtException`, so it relies on `log` not throwing.
      const onCoreError = (e: Event): void => {
        const detail = (e as CustomEvent<SerializedError | null>).detail;
        if (detail) log({ type: "error", code: getErrorCode(detail), message: redactSecrets(detail.message) });
      };
      core.addEventListener("ami-voice:error", onCoreError);
      // Reap the relay session token when the session ends (graceful stop OR an
      // upstream drop the Core surfaces as `recognizing=false`), so `sessions`
      // does not keep a stale `token → core` entry routable to a no-op Core until
      // the control connection closes. A re-`start()` re-mints a fresh token.
      // The session's audio socket is closed with it (SPEC §10).
      const onRecognizingChanged = (e: Event): void => {
        if ((e as CustomEvent).detail === false) releaseSession(conn);
      };
      if (transportMode !== "direct") core.addEventListener("ami-voice:recognizing-changed", onRecognizingChanged);
      log({ type: "control-open", transport: transportMode, peerAddress: connOptions.peerAddress });
      return {
        core,
        shell,
        dispose: () => {
          releaseSession(conn);
          core.removeEventListener("ami-voice:error", onCoreError);
          core.removeEventListener("ami-voice:recognizing-changed", onRecognizingChanged);
          // `dispose()` runs from the control socket's `close` listener (the
          // server's `ws` dispatch), where a throw is the server process's
          // uncaught exception. Each step runs whatever the one before it
          // threw, and its own throw is only logged:
          //  - the shell's dispose calls the integrator's transport `dispose()`,
          //    which may throw. The Core's abort must still follow, or the
          //    upstream AmiVoice session outlives the connection.
          //  - the Core has torn down already when its `abort()` throws — a
          //    custom provider's session whose `abort()` throws (the shared
          //    loop's never does).
          try {
            shell.dispose();
          } catch (err) {
            logThrown(err);
          }
          try {
            core.abort();
          } catch (err) {
            logThrown(err);
          }
          log({ type: "control-close", transport: transportMode, peerAddress: connOptions.peerAddress });
        },
      };
    },

    handleAudioConnection(socket: AudioSocketLike, token: string): boolean {
      const conn = sessions.get(token);
      // A session has one audio socket. A second one on the same token used to
      // attach as well, and both streams were mixed into the session.
      const refusal = !conn ? "unknown-session" as const
        : conn.audio ? "already-attached" as const
        : conn.draining ? "session-ending" as const
        : null;
      if (!conn || refusal) {
        log({ type: "audio-rejected", reason: refusal ?? "unknown-session" });
        try {
          socket.close();
        } catch (err) {
          logThrown(err);
        }
        return false;
      }
      const core = conn.core;
      conn.audio = socket;
      // Last line of defence: this listener runs from the audio socket's
      // dispatch (`ws`), where a throw is the server process's uncaught
      // exception (Node exits). `core.feedAudio` never throws — a session's
      // failure is the Core's to publish, once (SPEC §17) — so anything caught
      // here is unexpected, and is NOT published (no second `error`): it is
      // logged once per audio connection, redacted, and the frame is dropped.
      let reported = false;
      const onData = (data: unknown, isBinary?: unknown): void => {
        // Detached: its session is over, and a newer one may be live.
        if (conn.audio !== socket) return;
        // The channel carries audio bytes only. `ws` hands a TEXT frame over as
        // a Buffer too (with `isBinary === false`), so it used to be relayed
        // upstream as if it were audio. An empty frame carries no audio.
        if (isBinary === false) return;
        try {
          const bytes = toUint8(data);
          if (bytes && bytes.byteLength > 0) core.feedAudio(bytes);
        } catch (err) {
          if (reported) return;
          reported = true;
          logThrown(err);
        }
      };
      // The audio socket closed while its session was live (SPEC §10). No more
      // audio will arrive: a graceful stop that is waiting for it goes on;
      // otherwise the session is flushed and ended (`endAudio`) — with a
      // `channel-lost` error unless the close was a normal one. The session
      // used to stay `recognizing` with its upstream open until AmiVoice's own
      // 60 s without data. Runs from the socket's dispatch: never throws.
      const onClose = (code?: unknown): void => {
        if (conn.audio !== socket) return; // closed by the helper: its session ended first
        conn.audio = null;
        const clean = typeof code !== "number" || code === 1000 || code === 1005;
        log({ type: "audio-close", clean });
        const waiter = conn.onAudioClosed;
        conn.onAudioClosed = null;
        try {
          if (waiter) waiter();
          else core.endAudio(clean ? undefined : new AmiVoiceError("", "the audio channel closed unexpectedly", "channel-lost"));
        } catch (err) {
          logThrown(err);
        }
      };
      if (typeof socket.on === "function") {
        socket.on("message", onData);
        socket.on("close", onClose);
      } else {
        socket.onmessage = (event) => onData(event.data);
        socket.onclose = (event) => onClose(event?.code);
      }
      log({ type: "audio-open" });
      return true;
    },

    sessionCount: () => sessions.size,
  };
}
