import { raiseError } from "../raiseError.js";
import { readProcessEnv } from "../processEnv.js";
import { AmiVoiceError } from "../errorCodes.js";
import { registerKnownSecret } from "../redact.js";
import { buildStartCommand, toSegment } from "../protocol/wnnProtocol.js";
import { checkRecognitionOptions } from "../inputValidation.js";
import {
  runRealtimeSession, wrapWebSocket, DEFAULT_CONNECT_TIMEOUT_MS, type RealtimeSocket,
} from "../protocol/realtimeSession.js";
import type {
  IAmiVoiceProvider, IRealtimeSession, RealtimeSessionHandlers,
  RecognitionOptions, RecognitionSegment, DirectSessionInfo, DirectMintOptions, RecognizeFileContext,
} from "../types.js";

// Re-exported for back-compat: the realtime socket shape now lives in the
// shared session module, but consumers/tests import it from the provider.
export type { RealtimeSocket } from "../protocol/realtimeSession.js";

/** Default AmiVoice endpoints (overridable for testing / private deployments). */
const DEFAULT_REALTIME_ENDPOINT = "wss://acp-api.amivoice.com/v1/";
const DEFAULT_REALTIME_NOLOG_ENDPOINT = "wss://acp-api.amivoice.com/v1/nolog/";
const DEFAULT_ASYNC_ENDPOINT = "https://acp-api-async.amivoice.com/v2/recognitions";
const DEFAULT_ISSUE_ENDPOINT = "https://acp-api.amivoice.com/issue_service_authorization";

export interface AmiVoiceProviderOptions {
  /** APPKEY. Falls back to `AMIVOICE_APPKEY`. Server-side only (docs/adr/0002). */
  appKey?: string;
  /** Service id / password for one-time APPKEY issuance (direct mode, ADR 0006). */
  serviceId?: string;
  servicePassword?: string;
  realtimeEndpoint?: string;
  realtimeNoLogEndpoint?: string;
  asyncEndpoint?: string;
  issueEndpoint?: string;
  /** Graceful-stop fallback timeout in ms (implementation-notes Q4). Default 5000. */
  stopTimeoutMs?: number;
  /** Connect/`s`-ack deadline in ms; guards a stalled upstream. Default 10000. */
  connectTimeoutMs?: number;
  /** Async-poll interval bounds in ms. Default 1000 → 5000 (exponential). */
  pollIntervalMs?: number;
  pollMaxIntervalMs?: number;
  /**
   * Overall deadline of one file job in ms, counted from the enqueue: it ends
   * the polling of a job that never terminates AND aborts whichever request is
   * in flight when it passes. Default 1_800_000 (30 min).
   */
  pollTimeoutMs?: number;
  /**
   * Time limit in ms of ONE small HTTP request: each poll of a file job, and
   * the one-time APPKEY issuance (direct mode). Default 20_000 — below the
   * 30 s after which `@wc-bindable/remote` gives up on a call, so a stalled
   * issuance reaches the browser as this error, not as a call timeout.
   * Without it the limit was whatever the `fetch` in use applies — 300 s
   * under Node's, none under some injected ones — with `loading` true and
   * every `start()` refused meanwhile (SPEC §10.3).
   */
  requestTimeoutMs?: number;
  /**
   * Time limit in ms of the enqueue request of a file job, which carries the
   * audio (up to about 2 GiB). Default 300_000. The overall `pollTimeoutMs`
   * applies as well.
   */
  uploadTimeoutMs?: number;
  /** Injectable socket factory (default wraps platform `WebSocket`). */
  socketFactory?: (url: string) => RealtimeSocket;
  /** Injectable fetch (default platform `fetch`). */
  fetch?: typeof fetch;
}

/**
 * Default `IAmiVoiceProvider`. Holds the APPKEY and owns the AmiVoice transport.
 * MUST run server-side — the APPKEY never reaches the browser (docs/adr/0002).
 */
export class AmiVoiceProvider implements IAmiVoiceProvider {
  private readonly _appKey: string;
  private readonly _serviceId?: string;
  private readonly _servicePassword?: string;
  private readonly _realtimeEndpoint: string;
  private readonly _realtimeNoLogEndpoint: string;
  private readonly _asyncEndpoint: string;
  private readonly _issueEndpoint: string;
  private readonly _stopTimeoutMs: number;
  private readonly _connectTimeoutMs: number;
  private readonly _pollIntervalMs: number;
  private readonly _pollMaxIntervalMs: number;
  private readonly _pollTimeoutMs: number;
  private readonly _requestTimeoutMs: number;
  private readonly _uploadTimeoutMs: number;
  private readonly _socketFactory: (url: string) => RealtimeSocket;
  private readonly _fetch: typeof fetch;

  constructor(options: AmiVoiceProviderOptions = {}) {
    this._appKey = options.appKey ?? readProcessEnv("AMIVOICE_APPKEY") ?? "";
    this._serviceId = options.serviceId ?? readProcessEnv("AMIVOICE_SERVICE_ID");
    this._servicePassword = options.servicePassword ?? readProcessEnv("AMIVOICE_SERVICE_PASSWORD");
    this._realtimeEndpoint = options.realtimeEndpoint ?? DEFAULT_REALTIME_ENDPOINT;
    this._realtimeNoLogEndpoint = options.realtimeNoLogEndpoint ?? DEFAULT_REALTIME_NOLOG_ENDPOINT;
    this._asyncEndpoint = options.asyncEndpoint ?? DEFAULT_ASYNC_ENDPOINT;
    this._issueEndpoint = options.issueEndpoint ?? DEFAULT_ISSUE_ENDPOINT;
    this._stopTimeoutMs = options.stopTimeoutMs ?? 5000;
    this._connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this._pollIntervalMs = options.pollIntervalMs ?? 1000;
    this._pollMaxIntervalMs = options.pollMaxIntervalMs ?? 5000;
    this._pollTimeoutMs = options.pollTimeoutMs ?? 1_800_000;
    this._requestTimeoutMs = options.requestTimeoutMs ?? 20_000;
    this._uploadTimeoutMs = options.uploadTimeoutMs ?? 300_000;
    this._socketFactory = options.socketFactory ?? wrapWebSocket;
    this._fetch = options.fetch ?? ((globalThis as { fetch?: typeof fetch }).fetch as typeof fetch);
    // The APPKEY rides the `s` command (`authorization=`), the async poll's
    // `Authorization: Bearer` header and the HTTP forms (`u=`); the service
    // password rides the issuance form (`spw=`). A failure can quote any of them
    // — an upstream echo, a fetch error holding its request, a job's JSON reply.
    // Registered by value, every redaction choke-point (toError / originalError,
    // the wire projection, the server log) removes them in any of those forms.
    registerKnownSecret(this._appKey);
    registerKnownSecret(this._servicePassword);
  }

  /** Realtime endpoint for a session (logging vs no-logging). */
  endpointFor(options: RecognitionOptions): string {
    return options.noLog ? this._realtimeNoLogEndpoint : this._realtimeEndpoint;
  }

  private _requireAppKey(): void {
    if (!this._appKey) {
      raiseError("AMIVOICE_APPKEY is not set; the AmiVoice provider needs the server-side APPKEY");
    }
  }

  async openRealtimeSession(
    options: RecognitionOptions,
    handlers: RealtimeSessionHandlers,
  ): Promise<IRealtimeSession> {
    this._requireAppKey();
    const socket = this._socketFactory(this.endpointFor(options));
    const startCommand = buildStartCommand(options, this._appKey);
    return runRealtimeSession(socket, startCommand, handlers, this._stopTimeoutMs, this._connectTimeoutMs);
  }

  /**
   * Direct mode (docs/adr/0006): mint a one-time APPKEY (optionally IP-restricted)
   * and build the approved `s` command so a browser can open the AmiVoice WSS
   * itself. The permanent APPKEY stays here — only the short-lived token (baked
   * into `sCommand` as `authorization=`) is returned. Reuses the SAME
   * `buildStartCommand` / `endpointFor` the relay path uses (no parallel paths).
   */
  async prepareDirectSession(
    options: RecognitionOptions,
    mintOptions: DirectMintOptions = {},
  ): Promise<DirectSessionInfo> {
    const oneTimeKey = await this.issueOneTimeAppKey(mintOptions);
    return {
      endpoint: this.endpointFor(options),
      sCommand: buildStartCommand(options, oneTimeKey),
    };
  }

  /**
   * Build the HTTP `d` config string for file recognition.
   *
   * AmiVoice: the bare engine name alone (`d=-a-general`), or
   * `<key>=<value>` pairs separated by a space with the engine under the key
   * `grammarFileNames`, each value URL-encoded (a space as `%20`). Encoding the
   * values also keeps one from adding a pair of its own: `profileId` holding
   * `" loggingOptOut=False"` used to put that pair in front of the real one.
   */
  private _buildDParam(options: RecognitionOptions): string {
    checkRecognitionOptions(options);
    const pairs: string[] = [];
    if (options.profileId) pairs.push(`profileId=${encodeURIComponent(options.profileId)}`);
    if (options.noLog) pairs.push("loggingOptOut=True");
    if (pairs.length === 0) return options.engine;
    return [`grammarFileNames=${encodeURIComponent(options.engine)}`, ...pairs].join(" ");
  }

  /**
   * One HTTP request with a time limit (`timeoutMs`), and cancelled with
   * `signal` (the Core's `abort()` / `reset()`, or the job's overall deadline).
   * The limit covers the whole exchange — the reply's body is read inside
   * `read` — so a server that sends headers and then stalls is bounded too.
   * A limit that passes rejects with an `upstream` error naming the request
   * (like the realtime connect deadline); a cancellation rejects with the
   * signal's own reason.
   */
  private async _request<T>(
    label: string,
    url: string,
    init: RequestInit,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    read: (res: Response) => Promise<T>,
  ): Promise<T> {
    // Already cancelled: no request is made (an injected `fetch` need not
    // look at a signal that was aborted before the call).
    if (signal?.aborted) throw signalReason(signal);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    const onAbort = (): void => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const res = await this._fetch(url, { ...init, signal: controller.signal });
      return await read(res);
    } catch (err) {
      if (timedOut) throw new AmiVoiceError("!", `${label} did not complete within ${timeoutMs}ms`);
      if (signal?.aborted) throw signalReason(signal);
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async recognizeFile(
    audio: Blob | Uint8Array,
    options: RecognitionOptions,
    context: RecognizeFileContext = {},
  ): Promise<RecognitionSegment[]> {
    this._requireAppKey();
    const body = new FormData();
    body.append("u", this._appKey);
    body.append("d", this._buildDParam(options));
    const blob = audio instanceof Uint8Array ? new Blob([audio as BlobPart]) : audio;
    body.append("a", blob);

    // One signal for the whole job: the caller's cancellation, or the overall
    // deadline (SPEC §19: "bounded by a deadline" — it used to be looked at
    // only between polls, so a request that never answered was not bounded).
    const overall = new AbortController();
    const deadline = Date.now() + this._pollTimeoutMs;
    const deadlineError = (): AmiVoiceError =>
      new AmiVoiceError("?", `async recognition did not complete within ${this._pollTimeoutMs}ms`);
    const deadlineTimer = setTimeout(() => overall.abort(deadlineError()), this._pollTimeoutMs);
    const onCallerAbort = (): void => overall.abort(signalReason(context.signal!));
    if (context.signal?.aborted) onCallerAbort();
    else context.signal?.addEventListener("abort", onCallerAbort, { once: true });
    try {
      const job = await this._request(
        "async enqueue", this._asyncEndpoint, { method: "POST", body }, this._uploadTimeoutMs, overall.signal,
        async (res) => {
          if (!res.ok) throw new AmiVoiceError("?", `async enqueue failed (HTTP ${res.status})`);
          return parseJsonBody<{ sessionid?: string; code?: string; message?: string }>(res, "async enqueue");
        },
      );
      if (!job.sessionid) throw new AmiVoiceError(job.code ?? "?", job.message ?? "async enqueue returned no sessionid");
      return await this._pollAsyncJob(job.sessionid, deadline, deadlineError, overall.signal);
    } finally {
      clearTimeout(deadlineTimer);
      context.signal?.removeEventListener("abort", onCallerAbort);
    }
  }

  private async _pollAsyncJob(
    sessionid: string,
    deadline: number,
    deadlineError: () => AmiVoiceError,
    signal: AbortSignal,
  ): Promise<RecognitionSegment[]> {
    const url = `${this._asyncEndpoint}/${encodeURIComponent(sessionid)}`;
    let interval = this._pollIntervalMs;
    for (;;) {
      const job = await this._request(
        "async poll", url, { headers: { Authorization: `Bearer ${this._appKey}` } }, this._requestTimeoutMs, signal,
        async (res) => {
          if (!res.ok) throw new AmiVoiceError("?", `async poll failed (HTTP ${res.status})`);
          return parseJsonBody<{
            status?: string;
            code?: string;
            error_message?: string;
            utteranceid?: unknown;
            segments?: Array<{ results?: unknown }>;
          }>(res, "async poll");
        },
      );
      if (job.status === "completed") return normalizeAsyncSegments(job.segments, job.utteranceid);
      if (job.status === "error") throw new AmiVoiceError(job.code ?? "?", job.error_message ?? "async recognition failed");
      // Bound the loop: a job stuck in queued/started/processing must not poll
      // forever.
      if (Date.now() >= deadline) throw deadlineError();
      await delay(interval, signal);
      interval = Math.min(interval * 2, this._pollMaxIntervalMs);
    }
  }

  /**
   * Issue a one-time APPKEY (ADR 0006 / direct mode). Returns a short-lived,
   * optionally IP-restricted service-authorization string. The permanent APPKEY
   * never leaves the server; only this token is handed to a client.
   */
  async issueOneTimeAppKey(opts: DirectMintOptions = {}): Promise<string> {
    const form = new URLSearchParams();
    if (this._serviceId && this._servicePassword) {
      form.set("sid", this._serviceId);
      form.set("spw", this._servicePassword);
    } else {
      this._requireAppKey();
      form.set("u", this._appKey);
    }
    if (opts.ipa) form.set("ipa", opts.ipa);
    form.set("epi", String(opts.epi ?? 30));

    const token = await this._request(
      "one-time APPKEY issuance", this._issueEndpoint, { method: "POST", body: form }, this._requestTimeoutMs, undefined,
      async (res) => {
        if (!res.ok) throw new AmiVoiceError("-", `one-time APPKEY issuance failed (HTTP ${res.status})`);
        return (await res.text()).trim();
      },
    );
    // A 200 with a non-token body (an error/diagnostic page, an empty body, or an
    // echoed command) must NOT be shipped to the browser as a "token" — it would
    // bake garbage into `authorization=` and surface as a confusing client-side
    // `s`-ack failure. An opaque token has no whitespace and is not a command.
    if (!token || /\s/.test(token) || /^(?:authorization=|s\s)/i.test(token)) {
      throw new AmiVoiceError("-", "one-time APPKEY issuance returned an unexpected (non-token) body");
    }
    return token;
  }
}

/** What a signal was aborted with, as something to throw. */
function signalReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("aborted");
}

/** Wait `ms`, or reject at once with the signal's reason when it aborts. */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signalReason(signal)); return; }
    const onAbort = (): void => { clearTimeout(timer); reject(signalReason(signal)); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Parse an HTTP-200 JSON body, mapping a malformed/truncated body to the
 * `AmiVoiceError` taxonomy (rather than letting a raw `SyntaxError` from
 * `.json()` escape) so every async-job failure keeps a normalized `code`.
 */
async function parseJsonBody<T>(res: Response, label: string): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch {
    throw new AmiVoiceError("?", `${label} returned a non-JSON body (HTTP ${res.status})`);
  }
}

/**
 * Flatten async v2 `segments[].results[]` into normalized segments (D5). In the
 * v2 shape `utteranceid` is a TOP-LEVEL response field, not a per-`results[]`
 * field, so thread it in here — otherwise file-mode segments would always drop
 * `utteranceid` while realtime `A` segments keep it.
 */
function normalizeAsyncSegments(
  segments: Array<{ results?: unknown }> | undefined,
  utteranceid?: unknown,
): RecognitionSegment[] {
  if (!Array.isArray(segments)) return [];
  const uid = typeof utteranceid === "string" ? utteranceid : undefined;
  const out: RecognitionSegment[] = [];
  for (const seg of segments) {
    const results = (seg as { results?: unknown }).results;
    if (Array.isArray(results)) {
      for (const r of results) {
        const segment = toSegment(r as Record<string, unknown>);
        // `toSegment` reads `utteranceid` only from the top-level payload, but a
        // v2 `results[]` leaf never carries one — it is a response-level field —
        // so thread the response-level id in unconditionally (D5). Without this,
        // file-mode segments would always drop `utteranceid` while realtime `A`
        // segments keep it.
        if (uid !== undefined) segment.utteranceid = uid;
        out.push(segment);
      }
    }
  }
  return out;
}
