import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { AmiVoice } from "../src/components/AmiVoice";
import {
  createAmiVoiceRelayServer, type AmiVoiceControlSession, type AmiVoiceRelayServer,
} from "../src/createAmiVoiceServer";
import { AmiVoiceProvider } from "../src/providers/AmiVoiceProvider";
import { AmiVoiceError, getErrorCode } from "../src/errorCodes";
import type {
  IAmiVoiceProvider, DirectSessionInfo, RealtimeSessionHandlers, RecognitionOptions,
} from "../src/types";
import {
  memoryTransportPair, captureConsole, scriptedUpstream, fakeUpstream, type MemoryTransportPair,
} from "./support/memoryTransport";
import { runRealtimeSession } from "../src/protocol/realtimeSession";
import { MicCapture, type MicCaptureHandlers } from "../src/components/micCapture";
import { DirectBrowserProvider } from "../src/components/realtimeSocket";

/**
 * Element-level (`<ami-voice>`) regression suite against the REAL
 * `@wc-bindable/remote` `RemoteCoreProxy` the Shell builds. Only the
 * WebSocket hop is swapped: `WebSocketClientTransport` returns the in-memory
 * client end, whose server end feeds a real `createAmiVoiceRelayServer` shell.
 */
const h = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@wc-bindable/remote", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@wc-bindable/remote")>();
  return {
    ...actual,
    WebSocketClientTransport: class {
      constructor() { return h.client as never; }
    },
  };
});

/** The Shell still constructs `new WebSocket(url)` for the control channel; keep it inert. */
class InertWebSocket {
  static readonly OPEN = 1;
  readyState = 0;
  binaryType = "blob";
  bufferedAmount = 0;
  constructor(readonly url: string, readonly protocols?: unknown) {}
  send(): void {}
  close(): void {}
}

// `Pick` the public surface: intersecting the class itself with its (private)
// internals would collapse to `never`. Inputs are listed separately because a
// mapped type keeps only the getter type, not the widened setter (`null` /
// `undefined` accepted).
type Shell = HTMLElement & Pick<AmiVoice,
  "start" | "stop" | "abort" | "reset" | "error" | "recognizing" | "connected" | "transcript" | "loading"
> & {
  engine: string | null | undefined;
  codec: string | null | undefined;
  profileId: string | null | undefined;
  profileWords: string | null | undefined;
  keepFillerToken: boolean | null | undefined;
  resultUpdatedInterval: number | null | undefined;
  segmenterProperties: string | null | undefined;
  noLog: boolean | null | undefined;
  _dataPlaneLive: boolean;
  _core: (Record<string, unknown> & { engine: string }) | null;
  _startMicRemote: (session: unknown) => Promise<void>;
  _startMic: (onFrame: (bytes: Uint8Array) => void) => Promise<void>;
  _values: Record<string, unknown>;
};

/**
 * Wait for the control channel's initial `sync` to land (the bound `_values`
 * are populated). Most tests start from a synced element; `start()` BEFORE the
 * sync is covered on its own below (SPEC §10.2).
 */
async function synced(el: Shell): Promise<void> {
  await vi.waitFor(() => expect(el._values.loading).toBe(false));
}

beforeAll(() => {
  if (!customElements.get("ami-voice")) customElements.define("ami-voice", AmiVoice);
});
beforeEach(() => { vi.stubGlobal("WebSocket", InertWebSocket); });
afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function relayServer(provider: () => IAmiVoiceProvider, transport: "relay" | "direct" = "relay") {
  const relay = createAmiVoiceRelayServer({ createProvider: provider, transport });
  const pair = memoryTransportPair();
  const ctrl = relay.handleControlConnection(pair.server);
  return { pair, ctrl, relay };
}

function mount(pair: MemoryTransportPair, attrs: Record<string, string> = {}, before?: (el: Shell) => void): Shell {
  h.client = pair.client;
  const el = document.createElement("ami-voice") as Shell;
  el.setAttribute("mode", "remote");
  el.setAttribute("remote-url", "ws://localhost:0/ctl");
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  before?.(el);
  document.body.appendChild(el);
  return el;
}

/** Every non-null `ami-voice:error` detail the element dispatches. */
function errorsOf(el: HTMLElement): unknown[] {
  const seen: unknown[] = [];
  el.addEventListener("ami-voice:error", (e) => {
    const d = (e as CustomEvent).detail;
    if (d != null) seen.push(d);
  });
  return seen;
}

const okProvider = (): IAmiVoiceProvider => ({
  openRealtimeSession: async () => ({ feedAudio() {}, async stop() {}, abort() {} }),
  recognizeFile: async () => [],
});

const AUTH_ERROR = {
  name: "AmiVoiceError",
  message: "illegal service authorization",
  code: "auth",
  resultCode: "-",
  retryable: false,
};

describe("<ami-voice> relay: `el.error` shows the real cause (A1)", () => {
  it("a start() failure surfaces the server's cause — NOT \"already active\" — and aborts nothing", async () => {
    const con = captureConsole();
    const { pair, ctrl } = relayServer(() => ({
      openRealtimeSession: async () => { throw new AmiVoiceError("-", "illegal service authorization"); },
      recognizeFile: async () => [],
    }));
    const abort = vi.spyOn(ctrl.core, "abort");
    const el = mount(pair);
    const errors = errorsOf(el);
    await synced(el);

    // Server: start() fails → publishes `error`, resolves null. Shell: sees the
    // empty session id and must NOT replace the cause with "already active".
    await el.start();

    expect(el.error).toStrictEqual(AUTH_ERROR);
    expect(getErrorCode(el.error)).toBe("auth");
    expect(errors).toStrictEqual([AUTH_ERROR]); // the cause, and nothing overwrote it
    expect(abort).not.toHaveBeenCalled();
    expect(el._dataPlaneLive).toBe(false);
    expect(con.wireDrops()).toEqual([]);
  });

  it("sync: an element that connects after the failure sees the cause", async () => {
    const { pair, ctrl } = relayServer(() => ({
      openRealtimeSession: async () => { throw new AmiVoiceError("-", "illegal service authorization"); },
      recognizeFile: async () => [],
    }));
    await ctrl.core.start();

    const el = mount(pair);
    await vi.waitFor(() => expect(el.error).toStrictEqual(AUTH_ERROR));
  });

  it("a genuinely active session still gets the benign \"already active\" notice, without abort", async () => {
    const { pair, ctrl } = relayServer(okProvider);
    await ctrl.core.start(); // server session already live
    const abort = vi.spyOn(ctrl.core, "abort");
    const el = mount(pair);
    await vi.waitFor(() => expect(el.recognizing).toBe(true));

    await el.start();

    expect((el.error as { message: string }).message).toMatch(/already active/);
    expect(abort).not.toHaveBeenCalled();
    expect(ctrl.core.recognizing).toBe(true);
  });

  it("an idle server that returns no session id and no cause gets a generic failure, not \"already active\"", async () => {
    const { pair, ctrl } = relayServer(okProvider);
    // A server whose failure cause could not cross the wire (e.g. a pre-fix Core
    // under remote 0.10): start resolves null with recognizing/loading false.
    vi.spyOn(ctrl.core, "start").mockResolvedValue(null);
    const el = mount(pair);
    await synced(el);

    await el.start();

    expect((el.error as { message: string }).message).toMatch(/opened no recognition session/);
    expect((el.error as { message: string }).message).not.toMatch(/already active/);
  });

  it("an upstream drop mid-session: el.error=upstream, data plane torn down, transcript kept (SPEC §10.1)", async () => {
    const con = captureConsole();
    const upstream = scriptedUpstream();
    const { pair } = relayServer(() => new AmiVoiceProvider({ appKey: "K", socketFactory: upstream.socketFactory }));
    const el = mount(pair);
    el._startMicRemote = vi.fn(async () => {}); // no mic / audio channel under happy-dom
    await synced(el);

    await el.start();
    await vi.waitFor(() => expect(el.recognizing).toBe(true));
    expect(el._dataPlaneLive).toBe(true);
    upstream.final("こんにちは");
    await vi.waitFor(() => expect(el.transcript).toBe("こんにちは"));

    upstream.drop();

    await vi.waitFor(() => expect(getErrorCode(el.error)).toBe("upstream"));
    expect(el.error).toMatchObject({ name: "AmiVoiceError", message: "AmiVoice connection lost mid-session" });
    expect(el.recognizing).toBe(false);
    expect(el.connected).toBe(false);
    expect(el._dataPlaneLive).toBe(false);
    expect(el.transcript).toBe("こんにちは");
    expect(con.wireDrops()).toEqual([]);
  });
});

/**
 * A3: `undefined` (React 19 assigns it when a prop is removed) and non-finite
 * numbers are not JsonValues — remote ≥ 0.10 `setWithAck` rejects them with
 * WC_BINDABLE_INVALID_JSON_VALUE. The Shell forwards `null`, which the Core
 * treats as reset-to-default (SPEC §7.2).
 */
describe("<ami-voice> inputs: undefined / NaN reset to the default (A3)", () => {
  it("relay: writes reach the server Core; undefined/null/NaN reset it, with no error", async () => {
    const { pair, ctrl } = relayServer(okProvider);
    const el = mount(pair);
    const errors = errorsOf(el);
    await synced(el);

    el.engine = "-a-medical";
    el.codec = "MSB16K";
    el.resultUpdatedInterval = 500;
    await vi.waitFor(() => expect(ctrl.core.resultUpdatedInterval).toBe(500));
    expect(ctrl.core.engine).toBe("-a-medical");
    expect(ctrl.core.codec).toBe("MSB16K");

    el.engine = undefined;
    el.codec = null;
    el.resultUpdatedInterval = Number.NaN;
    await vi.waitFor(() => expect(ctrl.core.resultUpdatedInterval).toBe(0));
    expect(ctrl.core.engine).toBe("-a-general");
    expect(ctrl.core.codec).toBe("LSB16K");

    // Element getters read back "unset".
    expect(el.engine).toBe("");
    expect(el.resultUpdatedInterval).toBe(0);
    // Let any late setWithAck rejection land before asserting none happened.
    await new Promise((r) => setTimeout(r, 0));
    expect(errors).toEqual([]);
  });

  it("relay: an undefined write made BEFORE connect is not replayed as an invalid value", async () => {
    const { pair, ctrl } = relayServer(okProvider);
    const el = mount(pair, {}, (pre) => {
      pre.engine = "-a-medical";
      pre.engine = undefined;
      pre.profileId = "p1";
      pre.resultUpdatedInterval = Number.NaN;
    });
    const errors = errorsOf(el);

    await vi.waitFor(() => expect(ctrl.core.profileId).toBe("p1"));
    expect(ctrl.core.engine).toBe("-a-general");
    expect(ctrl.core.resultUpdatedInterval).toBe(0);
    await new Promise((r) => setTimeout(r, 0));
    expect(errors).toEqual([]);
  });

  it("direct: both the server (mint) Core and the in-page Core are reset", async () => {
    const { pair, ctrl } = relayServer(() => ({
      openRealtimeSession: async () => { throw new Error("not in direct"); },
      recognizeFile: async () => [],
      prepareDirectSession: async (): Promise<DirectSessionInfo> => ({ endpoint: "wss://x/", sCommand: "s" }),
    }), "direct");
    const el = mount(pair, { transport: "direct" });
    const errors = errorsOf(el);

    el.engine = "-a-medical";
    await vi.waitFor(() => expect(ctrl.core.engine).toBe("-a-medical"));
    expect(el._core!.engine).toBe("-a-medical");

    el.engine = undefined;
    await vi.waitFor(() => expect(ctrl.core.engine).toBe("-a-general"));
    expect(el._core!.engine).toBe("-a-general");
    await new Promise((r) => setTimeout(r, 0));
    expect(errors).toEqual([]);
  });

  it("local: the in-page Core is reset (never stores undefined / NaN)", () => {
    const el = document.createElement("ami-voice") as Shell;
    el.setAttribute("mode", "local");
    document.body.appendChild(el);
    const errors = errorsOf(el);

    el.engine = "-a-medical";
    el.resultUpdatedInterval = 300;
    el.engine = undefined;
    el.resultUpdatedInterval = Number.NaN;

    expect(el._core!.engine).toBe("-a-general");
    expect(el._core!.resultUpdatedInterval).toBe(0);
    expect(errors).toEqual([]);
  });
});

describe("<ami-voice> relay control session teardown", () => {
  it("disposing the server session after the element is gone does not throw", async () => {
    const { pair, ctrl } = relayServer(okProvider);
    const el = mount(pair);
    await synced(el);
    el.remove();
    expect(() => (ctrl as AmiVoiceControlSession).dispose()).not.toThrow();
  });
});

// ── start() lifecycle vs. stale control-channel state ─────────────────────────

/** Flush the in-memory transport (it delivers on microtasks) and any Core awaits. */
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
}

/**
 * A provider whose realtime sessions are observable. `live()` counts upstream
 * sessions the server-side Core opened and has not closed (stop/abort) — i.e.
 * what would still be running (and billing) on AmiVoice.
 */
function recordingProvider() {
  const log = {
    opened: 0,
    closed: 0,
    fed: [] as number[][],
    handlers: [] as RealtimeSessionHandlers[],
    options: [] as RecognitionOptions[],
  };
  const provider = (): IAmiVoiceProvider => ({
    openRealtimeSession: async (options, handlers) => {
      log.opened++;
      log.options.push(options);
      log.handlers.push(handlers);
      let open = true;
      const close = (): void => { if (open) { open = false; log.closed++; } };
      return {
        feedAudio: (bytes) => { if (open) log.fed.push([...bytes]); },
        stop: async () => close(),
        abort: close,
      };
    },
    recognizeFile: async () => [],
  });
  return { log, provider, live: () => log.opened - log.closed };
}

/**
 * Route the Shell's binary audio channel into the relay's REAL
 * `handleAudioConnection`: `new WebSocket(url, [token])` (the token rides the
 * subprotocol — SPEC §11.3) is accepted only for a live session token, and every
 * `send()` lands in that session's `core.feedAudio`. The control channel (no
 * subprotocol) stays inert — its traffic rides the in-memory transport.
 *
 * Like a real socket, a close from either end is reported to BOTH ends, later
 * (a microtask): the server end's `onclose` with the code (1005 for a plain
 * `close()`), the client end's `onclose`. `audioSockets` lists the client
 * ends; `fail(code)` closes one from outside, as a dropped connection does.
 */
interface AudioClientEnd { readyState: number; fail(code: number): void }
const audioSockets: AudioClientEnd[] = [];
function routeAudioTo(relay: AmiVoiceRelayServer): void {
  type ServerEnd = {
    onmessage: ((e: { data: unknown }) => void) | null;
    onclose: ((e: { code?: number }) => void) | null;
    close(): void;
  };
  audioSockets.length = 0;
  class AudioRoutingWebSocket extends InertWebSocket {
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    private _server: ServerEnd | null = null;
    constructor(url: string, protocols?: unknown) {
      super(url, protocols);
      if (!Array.isArray(protocols)) return; // the control channel
      const server: ServerEnd = { onmessage: null, onclose: null, close: () => this._closed(1005) };
      this.readyState = 1; // OPEN
      this._server = server;
      audioSockets.push(this);
      if (!relay.handleAudioConnection(server, String(protocols[0]))) this._closed(1005);
    }
    private _closed(code: number): void {
      const server = this._server;
      if (!server) return;
      this._server = null;
      this.readyState = 3;
      queueMicrotask(() => {
        server.onclose?.({ code });
        this.onclose?.();
      });
    }
    fail(code: number): void { this._closed(code); }
    override send(data?: unknown): void { this._server?.onmessage?.({ data }); }
    override close(): void { this._closed(1005); }
  }
  vi.stubGlobal("WebSocket", AudioRoutingWebSocket);
}

/** Stub the browser-only mic (no getUserMedia under happy-dom); expose its frame sink. */
function stubMic(el: Shell, impl?: () => Promise<void>): { frame(bytes: number[]): void } {
  let sink: ((bytes: Uint8Array) => void) | null = null;
  el._startMic = vi.fn(async (onFrame: (bytes: Uint8Array) => void) => {
    sink = onFrame;
    await impl?.();
  });
  return { frame: (bytes) => sink?.(new Uint8Array(bytes)) };
}

/**
 * Bug: a relay `start()` issued before the control channel's initial `sync` (the
 * README quick start does exactly that) was torn down by the sync snapshot's
 * `recognizing=false` — state from BEFORE the server processed the start — and
 * then bailed when the session id came back, leaving a server session with no
 * mic attached. The same stale-state race hit `abort(); start()` / `reset();
 * start()` (the previous session's `recognizing=false` arriving after the new
 * start was issued). The control channel is ordered, so only the state at
 * `invoke("start")`'s reply decides whether the data plane arms (SPEC §10.2).
 */
describe("<ami-voice> relay: start() vs. stale control-channel state (SPEC §10.2)", () => {
  it("start() before the initial sync opens the session AND streams the mic into it", async () => {
    const con = captureConsole();
    const rec = recordingProvider();
    const { pair, ctrl, relay } = relayServer(rec.provider);
    routeAudioTo(relay);
    const el = mount(pair);
    const mic = stubMic(el);
    expect(el._values.recognizing).toBeUndefined(); // the initial sync has not landed

    await el.start();

    expect(el._startMic).toHaveBeenCalledTimes(1);
    expect(el._dataPlaneLive).toBe(true);
    expect(ctrl.core.recognizing).toBe(true);
    expect(el.recognizing).toBe(true);
    expect(rec.live()).toBe(1);
    expect(relay.sessionCount()).toBe(1);
    // The audio channel is bound to the live session: a mic frame reaches it.
    mic.frame([1, 2, 3]);
    expect(rec.log.fed).toEqual([[1, 2, 3]]);
    expect(el.error).toBeNull();
    expect(con.wireDrops()).toEqual([]);
  });

  it("start() before the initial sync, mic denied: the session is rolled back (none left running)", async () => {
    const rec = recordingProvider();
    const { pair, ctrl, relay } = relayServer(rec.provider);
    routeAudioTo(relay);
    const el = mount(pair);
    stubMic(el, async () => { throw new Error("Permission denied"); });

    await el.start();
    await settle();

    expect(el._startMic).toHaveBeenCalledTimes(1);
    expect((el.error as Error).message).toBe("Permission denied");
    expect(ctrl.core.recognizing).toBe(false);
    expect(rec.live()).toBe(0);
    expect(relay.sessionCount()).toBe(0);
    expect(el._dataPlaneLive).toBe(false);
  });

  it("start() before the initial sync, then abort(): no session is left running and the mic never arms", async () => {
    const rec = recordingProvider();
    const { pair, ctrl, relay } = relayServer(rec.provider);
    const el = mount(pair);
    stubMic(el);

    const started = el.start();
    el.abort();
    await started;
    await settle();

    expect(el._startMic).not.toHaveBeenCalled();
    expect(el._dataPlaneLive).toBe(false);
    expect(ctrl.core.recognizing).toBe(false);
    expect(rec.live()).toBe(0);
    expect(relay.sessionCount()).toBe(0);
  });

  it("element removed during a pre-sync start(): the closed control channel leaves no session, and no error is raised", async () => {
    const rec = recordingProvider();
    const { pair, ctrl, relay } = relayServer(rec.provider);
    const el = mount(pair);
    stubMic(el);
    const errors = errorsOf(el);

    const started = el.start();
    el.remove();    // disconnectedCallback: dispose the proxy, close the control socket
    ctrl.dispose(); // …which the integrator's `close` handler turns into a dispose (SPEC §10)
    await started;
    await settle();

    expect(el._startMic).not.toHaveBeenCalled();
    expect(ctrl.core.recognizing).toBe(false);
    expect(rec.live()).toBe(0);
    expect(relay.sessionCount()).toBe(0);
    expect(errors).toEqual([]); // a cancelled start's DISPOSED rejection is not surfaced
  });

  it.each(["abort", "reset"] as const)(
    "%s() then an immediate start(): the NEW session gets the mic (the old session's end is stale)",
    async (cancel) => {
      const rec = recordingProvider();
      const { pair, ctrl, relay } = relayServer(rec.provider);
      routeAudioTo(relay);
      const el = mount(pair);
      const mic = stubMic(el);
      await synced(el);
      await el.start();
      expect(rec.live()).toBe(1);

      el[cancel]();
      await el.start();

      expect(el._startMic).toHaveBeenCalledTimes(2);
      expect(el._dataPlaneLive).toBe(true);
      expect(ctrl.core.recognizing).toBe(true);
      expect(el.recognizing).toBe(true);
      expect(rec.log.opened).toBe(2);
      expect(rec.live()).toBe(1); // the first session closed, the second is live…
      mic.frame([9]);
      expect(rec.log.fed).toEqual([[9]]); // …and it is the one the mic feeds
    },
  );

  it("a session that ends before start()'s reply arrives does not arm the mic", async () => {
    const rec = recordingProvider();
    const { pair, ctrl } = relayServer(rec.provider);
    const el = mount(pair);
    stubMic(el);
    await synced(el);
    // The upstream drops after the Core opened the session but BEFORE the
    // `return` is sent: the client sees recognizing true→false, then the id.
    const realStart = ctrl.core.start.bind(ctrl.core);
    vi.spyOn(ctrl.core, "start").mockImplementation(async () => {
      const id = await realStart();
      rec.log.handlers.at(-1)!.onClose();
      return id;
    });
    const abort = vi.spyOn(ctrl.core, "abort");

    await el.start();
    await settle();

    expect(el._startMic).not.toHaveBeenCalled();
    expect(el._dataPlaneLive).toBe(false);
    expect(ctrl.core.recognizing).toBe(false);
    expect(abort).toHaveBeenCalledTimes(1); // best-effort: an unused session id is released
  });
});

/**
 * Same decision point, in-page Core (local + direct): the Core publishes a
 * failed start to `error` and resolves without `recognizing=true` (SPEC §17) —
 * no `recognizing-changed` fires because it never went true — so the Shell must
 * read the Core's state rather than arm a microphone for a session that never
 * opened (and must keep the Core's cause in `error`).
 */
describe("<ami-voice> local / direct: a start() the in-page Core could not open never arms the mic", () => {
  it("local: provider failure → no mic, the Core's cause stays in `error`", async () => {
    vi.spyOn(AmiVoiceProvider.prototype, "openRealtimeSession")
      .mockRejectedValue(new AmiVoiceError("-", "illegal service authorization"));
    const el = document.createElement("ami-voice") as Shell;
    el.setAttribute("mode", "local");
    document.body.appendChild(el);
    stubMic(el);

    await el.start();

    expect(el._startMic).not.toHaveBeenCalled();
    expect(el._dataPlaneLive).toBe(false);
    expect(el.error).toStrictEqual(AUTH_ERROR);
  });

  it("direct: mint refused by the server → no mic, the mint cause stays in `error`", async () => {
    const { pair } = relayServer(() => ({
      openRealtimeSession: async () => { throw new Error("not in direct"); },
      recognizeFile: async () => [],
      prepareDirectSession: async () => { throw new AmiVoiceError("-", "mint refused"); },
    }), "direct");
    const el = mount(pair, { transport: "direct" });
    stubMic(el);

    await el.start();

    expect(el._startMic).not.toHaveBeenCalled();
    expect(el._dataPlaneLive).toBe(false);
    expect(el.error).toMatchObject({ name: "AmiVoiceError", message: "mint refused", code: "auth" });
  });
});

/**
 * Bug: inputs set before the element connects (initial attributes, or property
 * writes on a not-yet-attached element) were cached but never applied to the
 * in-page Core, which local mode builds on connect — relay/direct replay the
 * cache over the control channel, local did not. A reset (`null` / `undefined`
 * / `NaN`) before connect leaves the default (SPEC §7.2).
 */
describe("<ami-voice> inputs set before connect reach the in-page Core (SPEC §7.2)", () => {
  function preConnect(el: Shell): void {
    el.setAttribute("engine", "-a-medical");
    el.setAttribute("profile-id", "p1");
    el.setAttribute("no-log", "");
    el.profileWords = "AmiVoice あみぼいす";
    el.keepFillerToken = true;
    el.resultUpdatedInterval = 500;
    el.segmenterProperties = "useDiarizer=1";
    el.codec = "MSB16K";
    el.codec = undefined; // reset before connect → stays the default
  }

  it("local: attributes + properties set before connect are applied, and the s-command options carry them", async () => {
    const rec = recordingProvider();
    const open = vi.spyOn(AmiVoiceProvider.prototype, "openRealtimeSession")
      .mockImplementation(rec.provider().openRealtimeSession);
    const el = document.createElement("ami-voice") as Shell;
    el.setAttribute("mode", "local");
    preConnect(el);
    document.body.appendChild(el);

    const core = el._core!;
    expect(core.engine).toBe("-a-medical");
    expect(core.codec).toBe("LSB16K");
    expect(core.profileId).toBe("p1");
    expect(core.profileWords).toBe("AmiVoice あみぼいす");
    expect(core.keepFillerToken).toBe(true);
    expect(core.resultUpdatedInterval).toBe(500);
    expect(core.segmenterProperties).toBe("useDiarizer=1");
    expect(core.noLog).toBe(true);

    stubMic(el);
    await el.start();
    expect(open).toHaveBeenCalledTimes(1);
    expect(rec.log.options[0]).toStrictEqual({
      engine: "-a-medical",
      codec: "LSB16K",
      profileId: "p1",
      profileWords: "AmiVoice あみぼいす",
      keepFillerToken: true,
      resultUpdatedInterval: 500,
      segmenterProperties: "useDiarizer=1",
      noLog: true,
    });
  });

  it("local: a re-connected element's fresh Core gets the cached inputs again", () => {
    const el = document.createElement("ami-voice") as Shell;
    el.setAttribute("mode", "local");
    el.engine = "-a-medical";
    document.body.appendChild(el);
    el.remove();
    expect(el._core).toBeNull();

    document.body.appendChild(el);
    expect(el._core!.engine).toBe("-a-medical");
  });

  it("direct: the in-page Core gets the pre-connect inputs too (the server Core via the replay)", async () => {
    const { pair, ctrl } = relayServer(() => ({
      openRealtimeSession: async () => { throw new Error("not in direct"); },
      recognizeFile: async () => [],
      prepareDirectSession: async (): Promise<DirectSessionInfo> => ({ endpoint: "wss://x/", sCommand: "s" }),
    }), "direct");
    const el = mount(pair, { transport: "direct" }, preConnect);

    expect(el._core!.engine).toBe("-a-medical");
    expect(el._core!.codec).toBe("LSB16K");
    expect(el._core!.noLog).toBe(true);
    await vi.waitFor(() => expect(ctrl.core.segmenterProperties).toBe("useDiarizer=1"));
    expect(ctrl.core.engine).toBe("-a-medical");
    expect(ctrl.core.codec).toBe("LSB16K");
  });
});

// ── start() right behind stop() / abort() / reset() ───────────────────────────

/**
 * Bug: `el.stop(); el.start()` (a "start over" button, or toggling during a
 * recording) never started a new session. The graceful stop keeps the Core
 * `recognizing` until the trailing final result / `e` ack (SPEC §18), so the
 * Core refused the start that arrived meanwhile and the Shell reported "start()
 * ignored: a recognition session is already active" (relay) or armed the mic for
 * the session being stopped (local / direct). The Shell now waits for its own
 * in-flight stop — and for a start it cancelled — before sending the start
 * (SPEC §10.2).
 *
 * Bug (same family): a real WebSocket fires `onclose` after `abort()` / a
 * graceful stop's `close()` returned, and the Core applied that late close of the
 * PREVIOUS session to the current one — aborting the next handshake or, once the
 * next session was live, dropping it while its upstream socket stayed open. The
 * recordingProvider above never fires `onClose`, so these cases run the real
 * `runRealtimeSession` loop over `fakeUpstream` (asynchronous close, drainable
 * stop). `upstream.live()` counts upstream sockets nobody closed.
 */
describe("<ami-voice>: start() right behind stop() / abort() / reset() starts a new session (SPEC §10.2)", () => {
  const CANCELS = ["stop", "abort", "reset"] as const;

  function relayWithUpstream(opts?: { holdStop?: boolean }) {
    const upstream = fakeUpstream(opts);
    const server = relayServer(() => new AmiVoiceProvider({ appKey: "K", socketFactory: upstream.socketFactory }));
    routeAudioTo(server.relay);
    const el = mount(server.pair);
    const mic = stubMic(el);
    const errors = errorsOf(el);
    return { upstream, ...server, el, mic, errors };
  }

  /** The server Core's private session slot: `null` once it has let go of the session. */
  function coreSession(core: unknown): unknown {
    return (core as { _session: unknown })._session;
  }

  it.each(CANCELS)("relay: %s() then an immediate start() records into a NEW session; nothing is orphaned", async (cancel) => {
    const con = captureConsole();
    const { upstream, ctrl, relay, el, mic, errors } = relayWithUpstream();
    await synced(el);
    await el.start();
    expect(upstream.live()).toBe(1);

    const cancelled = el[cancel]();
    await el.start();
    await cancelled;
    await settle(); // let the first upstream's (late) close land

    expect(errors).toEqual([]); // no "already active", no "opened no recognition session"
    expect(el._startMic).toHaveBeenCalledTimes(2);
    expect(el._dataPlaneLive).toBe(true);
    expect(el.recognizing).toBe(true);
    expect(ctrl.core.recognizing).toBe(true);
    expect(coreSession(ctrl.core)).not.toBeNull();
    expect(upstream.opened()).toBe(2);
    expect(upstream.live()).toBe(1);
    expect(upstream.conns[1].open).toBe(true); // the live one is the NEW session's
    expect(relay.sessionCount()).toBe(1);
    mic.frame([7]);
    expect(upstream.conns[1].fed).toEqual([[7]]); // the mic feeds the new session
    // A graceful stop delivered the old session's trailing final result first.
    expect(el.transcript).toBe(cancel === "stop" ? "こんにちは" : "");

    await el.stop();
    await settle();
    expect(upstream.live()).toBe(0);
    expect(relay.sessionCount()).toBe(0);
    expect(con.wireDrops()).toEqual([]);
  });

  it("relay: the start is held while the previous session drains its graceful stop", async () => {
    const { upstream, ctrl, el, errors } = relayWithUpstream({ holdStop: true });
    await synced(el);
    await el.start();
    const serverStart = vi.spyOn(ctrl.core, "start");

    const stopped = el.stop();
    let startDone = false;
    const started = el.start().then(() => { startDone = true; });
    await settle();

    // Still draining (no `e` ack yet): the Core is `recognizing`, so the Shell
    // has not sent the start — it would be refused as "already active".
    expect(ctrl.core.recognizing).toBe(true);
    expect(serverStart).not.toHaveBeenCalled();
    expect(startDone).toBe(false);
    expect(errors).toEqual([]);

    upstream.releaseStops(); // trailing `A` + `e` ack
    await stopped;
    await started;
    await settle();

    expect(serverStart).toHaveBeenCalledTimes(1);
    expect(el.transcript).toBe("こんにちは"); // the old session's final result was kept
    expect(ctrl.core.recognizing).toBe(true);
    expect(el._dataPlaneLive).toBe(true);
    expect(upstream.live()).toBe(1);
    expect(errors).toEqual([]);
  });

  it("relay: rapid toggling while recording ends with exactly one live session, fed by the mic", async () => {
    const { upstream, ctrl, relay, el, mic, errors } = relayWithUpstream();
    await synced(el);
    await el.start();
    const serverStart = vi.spyOn(ctrl.core, "start");

    void el.stop();
    void el.start(); // superseded by the next stop() before it is ever sent
    void el.stop();
    await el.start();
    await settle();

    expect(errors).toEqual([]);
    expect(serverStart).toHaveBeenCalledTimes(1); // the superseded start never reached the server
    expect(ctrl.core.recognizing).toBe(true);
    expect(upstream.opened()).toBe(2);
    expect(upstream.live()).toBe(1);
    expect(relay.sessionCount()).toBe(1);
    expect(el._startMic).toHaveBeenCalledTimes(2);
    mic.frame([5]);
    expect(upstream.conns[1].fed).toEqual([[5]]);
  });

  it.each(["abort", "reset", "disconnect"] as const)(
    "relay: a start() waiting behind stop() and then cancelled by %s leaves nothing running",
    async (cancel) => {
      const { upstream, ctrl, relay, el, errors } = relayWithUpstream({ holdStop: true });
      await synced(el);
      await el.start();
      const serverStart = vi.spyOn(ctrl.core, "start");

      void el.stop();
      const started = el.start();
      if (cancel === "disconnect") {
        el.remove();    // disposes the proxy, closes the control socket…
        ctrl.dispose(); // …which the integrator's `close` handler turns into a dispose
      } else {
        el[cancel]();
      }
      await started;
      await settle();

      expect(serverStart).not.toHaveBeenCalled();
      expect(el._startMic).toHaveBeenCalledTimes(1); // the first session's only
      expect(el._dataPlaneLive).toBe(false);
      expect(ctrl.core.recognizing).toBe(false);
      expect(upstream.live()).toBe(0);
      expect(relay.sessionCount()).toBe(0);
      expect(errors).toEqual([]);
    },
  );

  it("relay: a session started by someone else on the same Core still gets \"already active\" after the wait", async () => {
    const { upstream, ctrl, el } = relayWithUpstream({ holdStop: true });
    await synced(el);
    await el.start();
    const abort = vi.spyOn(ctrl.core, "abort");
    // Another party starts a session the moment this element's stop settles —
    // before the element's own (waiting) start reaches the server.
    ctrl.core.addEventListener("ami-voice:recognizing-changed", function restart(e) {
      if ((e as CustomEvent).detail !== false) return;
      ctrl.core.removeEventListener("ami-voice:recognizing-changed", restart);
      void ctrl.core.start();
    });

    const stopped = el.stop();
    const started = el.start();
    await settle(); // the stop reached the server and is draining
    upstream.releaseStops();
    await stopped;
    await started;
    await settle();

    expect((el.error as { message: string }).message).toMatch(/already active/);
    expect(el._dataPlaneLive).toBe(false);
    expect(el._startMic).toHaveBeenCalledTimes(1);
    expect(abort).not.toHaveBeenCalled();
    expect(ctrl.core.recognizing).toBe(true); // the other session was left alone
  });

  // ── in-page Core (local / direct) ───────────────────────────────────────────

  /** Local mode: the in-page provider runs the real session loop over `upstream`. */
  function localWithUpstream(opts?: { holdStop?: boolean }) {
    const upstream = fakeUpstream(opts);
    vi.spyOn(AmiVoiceProvider.prototype, "openRealtimeSession").mockImplementation(
      (_options, handlers) => runRealtimeSession(
        upstream.socketFactory("wss://amivoice.test/v1/"), "s LSB16K -a-general authorization=K", handlers, 5000,
      ),
    );
    const el = document.createElement("ami-voice") as Shell;
    el.setAttribute("mode", "local");
    document.body.appendChild(el);
    const mic = stubMic(el);
    const errors = errorsOf(el);
    return { upstream, el, mic, errors };
  }

  /** Direct mode: the server mints; the in-page Core opens `upstream` as the browser WebSocket. */
  function directWithUpstream(opts?: { holdStop?: boolean }) {
    const upstream = fakeUpstream(opts);
    const AMIVOICE = "wss://amivoice.test/v1/";
    const Upstream = upstream.WebSocketClass;
    vi.stubGlobal("WebSocket", class {
      static readonly OPEN = 1;
      constructor(url: string, protocols?: unknown) {
        // The browser's AmiVoice WSS → the fake upstream; the control channel stays inert.
        return (url === AMIVOICE ? new Upstream(url) : new InertWebSocket(url, protocols)) as never;
      }
    });
    const server = relayServer(() => ({
      openRealtimeSession: async () => { throw new Error("not in direct"); },
      recognizeFile: async () => [],
      prepareDirectSession: async (): Promise<DirectSessionInfo> => ({
        endpoint: AMIVOICE, sCommand: "s LSB16K -a-general authorization=ONE-TIME",
      }),
    }), "direct");
    const el = mount(server.pair, { transport: "direct" });
    const mic = stubMic(el);
    const errors = errorsOf(el);
    return { upstream, el, mic, errors };
  }

  const inPage = { local: localWithUpstream, direct: directWithUpstream } as const;
  const inPageCases = (["local", "direct"] as const).flatMap((mode) => CANCELS.map((cancel) => [mode, cancel] as const));

  it.each(inPageCases)("%s: %s() then an immediate start() records into a NEW session; nothing is orphaned", async (mode, cancel) => {
    const { upstream, el, mic, errors } = inPage[mode]();
    await el.start();
    expect(el.recognizing).toBe(true);
    expect(upstream.live()).toBe(1);

    const cancelled = el[cancel]();
    await el.start();
    await cancelled;
    await settle(); // let the first upstream's (late) close land

    expect(errors).toEqual([]);
    expect(el.recognizing).toBe(true);
    expect(coreSession(el._core)).not.toBeNull();
    expect(el._dataPlaneLive).toBe(true);
    expect(el._startMic).toHaveBeenCalledTimes(2);
    expect(upstream.opened()).toBe(2);
    expect(upstream.live()).toBe(1);
    expect(upstream.conns[1].open).toBe(true);
    mic.frame([3]);
    expect(upstream.conns[0].fed).toEqual([]);
    expect(upstream.conns[1].fed).toEqual([[3]]);
    expect(el.transcript).toBe(cancel === "stop" ? "こんにちは" : "");

    await el.stop();
    await settle();
    expect(upstream.live()).toBe(0);
  });

  it.each(["local", "direct"] as const)(
    "%s: the start is held while the stop drains, and never arms the mic for the stopping session",
    async (mode) => {
      const { upstream, el, errors } = inPage[mode]({ holdStop: true });
      await el.start();
      const coreStart = vi.spyOn(el._core as unknown as { start(): Promise<unknown> }, "start");

      const stopped = el.stop();
      const started = el.start();
      await settle();

      expect(coreStart).not.toHaveBeenCalled();
      expect(el._startMic).toHaveBeenCalledTimes(1); // not re-armed for the draining session
      expect(errors).toEqual([]);

      upstream.releaseStops();
      await stopped;
      await started;
      await settle();

      expect(coreStart).toHaveBeenCalledTimes(1);
      expect(el._startMic).toHaveBeenCalledTimes(2);
      expect(el.recognizing).toBe(true);
      expect(el.transcript).toBe("こんにちは");
      expect(upstream.live()).toBe(1);
      expect(errors).toEqual([]);
    },
  );
});

// ── engine="" / codec="" ──────────────────────────────────────────────────────

/**
 * Bug: `<ami-voice engine="">` / `el.codec = ""` forwarded "" and the Core stored
 * it, so the `s` command was built with an empty positional token (`s  -a-general
 * …` / `s LSB16K  authorization=…`) — while the Shell, reading "" as "no codec",
 * streamed LSB16K. "" now resets engine / codec to the default (SPEC §7.2); each
 * case below checks the `s` command AmiVoice actually receives.
 */
describe("<ami-voice> engine=\"\" / codec=\"\" mean the default in every mode (SPEC §7.2)", () => {
  const AMIVOICE = "wss://acp-api.amivoice.com/v1/";
  afterEach(() => { vi.unstubAllEnvs(); });

  it("relay: the server Core resets them, and its `s` command is well-formed", async () => {
    const upstream = fakeUpstream();
    const { pair, ctrl, relay } = relayServer(() => new AmiVoiceProvider({ appKey: "K", socketFactory: upstream.socketFactory }));
    routeAudioTo(relay);
    const el = mount(pair, { engine: "", codec: "" });
    stubMic(el);
    const errors = errorsOf(el);
    await synced(el);
    // A property write of "" resets a value set earlier, too.
    el.codec = "MSB16K";
    await vi.waitFor(() => expect(ctrl.core.codec).toBe("MSB16K"));
    el.codec = "";
    await vi.waitFor(() => expect(ctrl.core.codec).toBe("LSB16K"));
    expect(ctrl.core.engine).toBe("-a-general");

    await el.start();

    expect(upstream.conns[0].start).toBe("s LSB16K -a-general authorization=K");
    expect(el._dataPlaneLive).toBe(true);
    expect(errors).toEqual([]);
  });

  it("direct: the server Core's mint builds a well-formed `s`, which the browser sends", async () => {
    const upstream = fakeUpstream();
    const Upstream = upstream.WebSocketClass;
    vi.stubGlobal("WebSocket", class {
      static readonly OPEN = 1;
      constructor(url: string, protocols?: unknown) {
        // The browser's AmiVoice WSS → the fake upstream; the control channel stays inert.
        return (url === AMIVOICE ? new Upstream(url) : new InertWebSocket(url, protocols)) as never;
      }
    });
    const fetch = (async () => ({ ok: true, text: async () => "ONE-TIME" })) as unknown as typeof globalThis.fetch;
    const { pair, ctrl } = relayServer(() => new AmiVoiceProvider({ appKey: "PERMANENT-APPKEY", fetch }), "direct");
    const el = mount(pair, { transport: "direct", engine: "", codec: "" });
    stubMic(el);
    const errors = errorsOf(el);

    await el.start();

    expect(ctrl.core.engine).toBe("-a-general");
    expect(ctrl.core.codec).toBe("LSB16K");
    expect(el._core!.engine).toBe("-a-general");
    expect(upstream.conns[0].url).toBe(AMIVOICE);
    expect(upstream.conns[0].start).toBe("s LSB16K -a-general authorization=ONE-TIME");
    expect(el.recognizing).toBe(true);
    expect(errors).toEqual([]);
    expect(pair.wire.join("\n")).not.toContain("PERMANENT-APPKEY");
  });

  it("local: the in-page Core resets them, and its `s` command is well-formed", async () => {
    const upstream = fakeUpstream();
    vi.stubEnv("AMIVOICE_APPKEY", "K");
    vi.stubGlobal("WebSocket", upstream.WebSocketClass);
    const el = document.createElement("ami-voice") as Shell;
    el.setAttribute("mode", "local");
    el.setAttribute("engine", "");
    el.setAttribute("codec", "");
    document.body.appendChild(el);
    stubMic(el);
    const errors = errorsOf(el);

    await el.start();

    expect(el._core!.engine).toBe("-a-general");
    expect(upstream.conns[0].url).toBe(AMIVOICE);
    expect(upstream.conns[0].start).toBe("s LSB16K -a-general authorization=K");
    expect(el.recognizing).toBe(true);
    expect(errors).toEqual([]);
  });
});

// ── channel loss, capture failure, Shell-raised errors (SPEC §10, §10.4, §13, §17) ──

/** Internals the tests below look at. */
type LossShell = Shell & {
  interim: string;
  _mic: { stop(): void } | null;
  _proxy: unknown;
};

const finalSegment = (text: string) => ({ text, confidence: 0.9, starttime: 0, endtime: 1, tokens: [] });

/** A relay element on a recording provider; `micStop` is its capture's `stop()`. */
function relayElement(attrs: Record<string, string> = {}) {
  const rec = recordingProvider();
  const server = relayServer(rec.provider);
  routeAudioTo(server.relay);
  const el = mount(server.pair, attrs) as LossShell;
  const mic = stubMic(el);
  const micStop = vi.fn();
  el._mic = { stop: micStop };
  const errors = errorsOf(el);
  return { rec, ...server, el, mic, micStop, errors };
}

/** A fresh server for the element's NEXT control connection. */
function nextRelayServer(rec: ReturnType<typeof recordingProvider>) {
  const server = relayServer(rec.provider);
  routeAudioTo(server.relay);
  h.client = server.pair.client;
  return server;
}

/**
 * The element never listened for the control channel's close. With the
 * control socket gone it stayed `recognizing` / `connected` with no error, the
 * mic kept running, and every later `start()` failed ("Transport closed") until
 * the element was re-inserted.
 */
describe("<ami-voice> relay: the control channel is lost (SPEC §10.4)", () => {
  it("under a live session: mic and audio channel stop, the element goes idle with one `channel-lost`", async () => {
    const { rec, pair, ctrl, el, micStop, errors } = relayElement();
    await synced(el);
    el.engine = "-a-medical";
    await el.start();
    rec.log.handlers[0].onFinal(finalSegment("確定。"));
    rec.log.handlers[0].onInterim({ text: "かせつ", tokens: [] });
    await vi.waitFor(() => expect(el.interim).toBe("かせつ"));
    const audio = audioSockets[0];
    const changes: string[] = [];
    for (const name of ["recognizing", "connected", "interim", "transcript"]) {
      el.addEventListener(`ami-voice:${name}-changed`, (e) => changes.push(`${name}=${JSON.stringify((e as CustomEvent).detail)}`));
    }

    pair.close();   // the control socket dropped …
    ctrl.dispose(); // … which the integrator's `close` listener answers on the server

    // At once: nothing more can arrive on that connection.
    expect(el.recognizing).toBe(false);
    expect(el.connected).toBe(false);
    expect(el.loading).toBe(false);
    expect(el.interim).toBe("");
    expect(el.transcript).toBe("確定。"); // finalized text stays on display
    expect(changes.sort()).toEqual(["connected=false", "interim=\"\"", "recognizing=false"]);
    expect(el._dataPlaneLive).toBe(false);
    expect(micStop).toHaveBeenCalledTimes(1);
    expect(audio.readyState).toBe(3);
    expect(el._proxy).toBeNull();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      name: "AmiVoiceError", code: "channel-lost", message: "the control channel closed; the recognition session has ended",
    });
    expect(rec.live()).toBe(0);

    // The next start() opens a new connection; the cached inputs are replayed to its Core.
    const second = nextRelayServer(rec);
    await el.start();

    expect(el.recognizing).toBe(true);
    expect(second.ctrl.core.recognizing).toBe(true);
    expect(second.ctrl.core.engine).toBe("-a-medical");
    expect(el.error).toBeNull();
    expect(rec.live()).toBe(1);
    expect(el.transcript).toBe(""); // a new connection is a new Core: its history starts empty
  });

  it("while idle: nothing is reported, and the next start() reconnects", async () => {
    const { rec, pair, ctrl, el, errors } = relayElement();
    await synced(el);

    pair.close();
    ctrl.dispose();

    expect(errors).toEqual([]);
    expect(el._proxy).toBeNull();
    const second = nextRelayServer(rec);
    await el.start();
    expect(el.recognizing).toBe(true);
    expect(second.ctrl.core.recognizing).toBe(true);
    expect(errors).toEqual([]);
  });

  it("while a start() waits for its reply: that start ends with one `channel-lost`, and no mic", async () => {
    const { pair, ctrl, el, errors } = relayElement();
    await synced(el);

    const starting = el.start();
    pair.close();
    ctrl.dispose();
    await starting;

    expect(el._startMic).not.toHaveBeenCalled();
    expect(el._dataPlaneLive).toBe(false);
    expect(el.recognizing).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: "channel-lost" });
  });

  it("stop() / abort() after the loss raise nothing more; reset() clears what the element still shows", async () => {
    const { rec, pair, ctrl, el, errors } = relayElement();
    await synced(el);
    await el.start();
    rec.log.handlers[0].onFinal(finalSegment("確定。"));
    await vi.waitFor(() => expect(el.transcript).toBe("確定。"));
    pair.close();
    ctrl.dispose();

    await el.stop();
    el.abort();
    await settle();
    expect(errors).toHaveLength(1); // no "Transport closed"

    el.reset();
    expect(el.transcript).toBe("");
    expect(el.error).toBeNull();
  });

  it("a call the server never answers (30 s) is a lost channel too", async () => {
    const { ctrl, el, errors } = relayElement();
    await synced(el);
    await el.start();
    vi.spyOn(ctrl.core, "stop").mockReturnValue(new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const stopping = el.stop();
      await vi.advanceTimersByTimeAsync(30_000);
      await stopping;
    } finally {
      vi.useRealTimers();
    }

    expect(el.recognizing).toBe(false);
    expect(el._proxy).toBeNull();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: "channel-lost" });
  });

  it("a call the Core REFUSES is not a lost channel: the connection stays", async () => {
    const { ctrl, el, errors } = relayElement();
    await synced(el);
    await el.start();
    vi.spyOn(ctrl.core, "stop").mockRejectedValue(new Error("stop refused"));

    await el.stop();

    expect(el._proxy).not.toBeNull();
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("stop refused");
  });
});

/**
 * The two relay channels did not end together. An audio channel that
 * closed (or was refused) left the session `recognizing` on both sides, with
 * the mic producing frames that went nowhere and no error.
 */
describe("<ami-voice> relay: the audio channel is lost (SPEC §10)", () => {
  it("dropped under a live session: the session ends on both sides, with one `channel-lost`", async () => {
    const { rec, ctrl, relay, el, micStop, errors } = relayElement();
    await synced(el);
    await el.start();

    audioSockets[0].fail(1006);
    await settle();

    expect(el.recognizing).toBe(false);
    expect(ctrl.core.recognizing).toBe(false);
    expect(rec.live()).toBe(0);
    expect(relay.sessionCount()).toBe(0);
    expect(el._dataPlaneLive).toBe(false);
    expect(micStop).toHaveBeenCalled();
    // The server saw the same close and published it: the element does not add a second error.
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: "channel-lost", message: "the audio channel closed unexpectedly" });
  });

  it("refused by the server: the session is ended and the element reports it", async () => {
    const { rec, ctrl, relay, el, micStop, errors } = relayElement();
    vi.spyOn(relay, "handleAudioConnection").mockImplementation((socket) => { socket.close(); return false; });
    await synced(el);

    await el.start();
    await settle();

    expect(el.recognizing).toBe(false);
    expect(ctrl.core.recognizing).toBe(false);
    expect(rec.live()).toBe(0);
    expect(el._dataPlaneLive).toBe(false);
    expect(micStop).toHaveBeenCalled();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      code: "channel-lost", message: "the audio channel closed while the session was live",
    });
  });

  it("the Shell's own close of the audio channel (stop / abort / reset) is not a failure", async () => {
    const { rec, el, errors } = relayElement();
    await synced(el);
    for (const end of ["stop", "abort", "reset"] as const) {
      await el.start();
      expect(el.recognizing).toBe(true);
      await el[end]();
      await settle();
      expect(rec.live()).toBe(0);
    }
    expect(errors).toEqual([]);
  });
});

/** The capture's `onError` (SPEC §13): the Shell ends the session instead of leaving a silent mic. */
describe("<ami-voice>: the capture fails after it started (SPEC §13)", () => {
  function capture() {
    let handlers: MicCaptureHandlers | undefined;
    vi.spyOn(MicCapture.prototype, "start").mockImplementation(async (hs) => { handlers = hs; });
    const stop = vi.spyOn(MicCapture.prototype, "stop").mockImplementation(() => {});
    return { fail: (e: unknown): void => handlers!.onError(e), stop };
  }

  it("relay: one error, the capture stopped, the session flushed and ended", async () => {
    const rec = recordingProvider();
    const { pair, ctrl, relay } = relayServer(rec.provider);
    routeAudioTo(relay);
    const el = mount(pair);
    const errors = errorsOf(el);
    const cap = capture();
    await synced(el);
    await el.start();
    expect(el.recognizing).toBe(true);

    cap.fail(new Error("the microphone track ended"));
    await settle();

    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("the microphone track ended");
    expect(cap.stop).toHaveBeenCalled();
    expect(el._dataPlaneLive).toBe(false);
    expect(el.recognizing).toBe(false);
    expect(ctrl.core.recognizing).toBe(false);
    expect(rec.live()).toBe(0);
    expect((el.error as Error).message).toBe("the microphone track ended"); // not wiped by the stop
  });

  it("local: the in-page session is flushed and ended, and its trailing result kept", async () => {
    const upstream = fakeUpstream();
    vi.stubEnv("AMIVOICE_APPKEY", "K");
    vi.stubGlobal("WebSocket", upstream.WebSocketClass);
    const el = document.createElement("ami-voice") as Shell;
    el.setAttribute("mode", "local");
    document.body.appendChild(el);
    const errors = errorsOf(el);
    const cap = capture();
    await el.start();
    expect(el.recognizing).toBe(true);

    cap.fail(new Error("the audio context stopped running (interrupted)"));
    await vi.waitFor(() => expect(el.recognizing).toBe(false));
    await settle();

    expect(errors).toHaveLength(1);
    expect(upstream.live()).toBe(0);
    expect(el.transcript).toBe("こんにちは");
    expect(el._dataPlaneLive).toBe(false);
  });
});

/**
 * SPEC §17 says a Shell-raised failure is published on `error`. In relay
 * mode the control channel's initial `sync` (`error: null`) arrived afterwards
 * and wiped it: `[error, null]` within the first few hundred milliseconds.
 */
describe("<ami-voice> relay: an error the Shell raised survives the initial sync (SPEC §17)", () => {
  it("a codec refusal raised before the sync stays; the next accepted start() clears it", async () => {
    const rec = recordingProvider();
    const { pair, relay } = relayServer(rec.provider);
    routeAudioTo(relay);
    const el = mount(pair, { codec: "MULAW" });
    stubMic(el);
    const events: unknown[] = [];
    el.addEventListener("ami-voice:error", (e) => events.push((e as CustomEvent).detail));

    await el.start(); // the README quick start: before the sync landed
    expect(getErrorCode(el.error)).toBe("unsupported-format");
    await synced(el);
    await settle();

    expect(getErrorCode(el.error)).toBe("unsupported-format");
    expect(events).toHaveLength(1); // the error, and no `null` after it
    expect(rec.log.opened).toBe(0);

    el.codec = "LSB16K";
    await el.start();
    expect(el.recognizing).toBe(true);
    expect(el.error).toBeNull();
  });

  it("reset() clears it", async () => {
    const { pair } = relayServer(okProvider);
    const el = mount(pair, { codec: "MULAW" });
    await el.start();
    await synced(el);
    expect(getErrorCode(el.error)).toBe("unsupported-format");

    el.reset();
    await vi.waitFor(() => expect(el.error).toBeNull());
  });

  it("an error the Core publishes afterwards replaces it", async () => {
    const { pair, ctrl } = relayServer(() => ({
      openRealtimeSession: async () => { throw new AmiVoiceError("-", "illegal service authorization"); },
      recognizeFile: async () => [],
    }));
    const el = mount(pair, { codec: "MULAW" });
    await el.start();
    await synced(el);

    await ctrl.core.start(); // someone else's start on the same Core fails
    await vi.waitFor(() => expect(getErrorCode(el.error)).toBe("auth"));
  });
});

/**
 * `start()` on an element that was never connected opened a session and
 * a mic, but the listener that ends the data plane with the session is added
 * on connect — after an upstream drop the mic and the audio channel stayed.
 */
describe("<ami-voice>: start() needs a connected element (SPEC §10.2)", () => {
  it("never connected: refused with an error; no connection, no session, no mic", async () => {
    const rec = recordingProvider();
    const { pair, relay } = relayServer(rec.provider);
    routeAudioTo(relay);
    h.client = pair.client;
    const el = document.createElement("ami-voice") as LossShell;
    el.setAttribute("mode", "remote");
    el.setAttribute("remote-url", "ws://localhost:0/ctl");
    stubMic(el);

    await el.start();

    expect(el.error).toMatchObject({ name: "AmiVoiceError", code: "cancelled" });
    expect((el.error as Error).message).toMatch(/not connected to a document/);
    expect(el._proxy).toBeNull();
    expect(el._startMic).not.toHaveBeenCalled();
    expect(el._dataPlaneLive).toBe(false);
    expect(rec.log.opened).toBe(0);

    // Once connected, the same element starts (and the notice is cleared).
    document.body.appendChild(el);
    await el.start();
    expect(el.recognizing).toBe(true);
    expect(el.error).toBeNull();
  });

  it("removed from the document: refused as well", async () => {
    const { rec, el } = relayElement();
    await synced(el);
    el.remove();

    await el.start();

    expect((el.error as Error).message).toMatch(/not connected to a document/);
    expect(rec.log.opened).toBe(0);
    expect(el._startMic).not.toHaveBeenCalled();
  });

  it("an unencodable codec is still reported first", async () => {
    const el = document.createElement("ami-voice") as Shell;
    el.setAttribute("mode", "remote");
    el.codec = "MULAW";
    await el.start();
    expect(getErrorCode(el.error)).toBe("unsupported-format");
  });
});

/**
 * An input the Core refused kept its previous value on the
 * server, and the next `start()` cleared the refusal from `error` and recorded
 * with that previous value — `noLog = "true"` (a string) refused, then a
 * session WITH logging.
 */
describe("<ami-voice>: inputs are applied before a start that depends on them (SPEC §7.2)", () => {
  it("relay: an input the Core refused blocks start() until it is written again", async () => {
    const { rec, ctrl, el, errors } = relayElement();
    await synced(el);

    (el as { noLog: unknown }).noLog = "true";
    await vi.waitFor(() => expect(getErrorCode(el.error)).toBe("invalid-param"));
    expect(ctrl.core.noLog).toBe(false);

    await el.start();

    expect(rec.log.opened).toBe(0);
    expect(el._startMic).not.toHaveBeenCalled();
    expect(el._dataPlaneLive).toBe(false);
    expect(el.error).toMatchObject({ name: "AmiVoiceError", code: "invalid-param" });
    expect((el.error as Error).message).toBe(
      'start() refused: the input "noLog" was not applied (invalid noLog: expected a boolean, got string)',
    );

    el.noLog = true;
    await el.start();

    expect(rec.log.opened).toBe(1);
    expect(rec.log.options[0].noLog).toBe(true);
    expect(el.recognizing).toBe(true);
    expect(el.error).toBeNull();
    expect(errors).toHaveLength(2); // the refusal, then the refused start
  });

  it("relay: a refused write made right before start() is waited for, not raced", async () => {
    const { rec, el } = relayElement();
    await synced(el);

    el.profileId = 'x" segmenterProperties="useDiarizer=1';
    await el.start(); // the write's rejection has not arrived yet when this is called

    expect(rec.log.opened).toBe(0);
    expect((el.error as Error).message).toMatch(/^start\(\) refused: the input "profileId" was not applied/);
    expect((el.error as Error).message).not.toMatch(/useDiarizer/); // the value is not quoted
  });

  it("relay: a valid write right before start() is in that session's options", async () => {
    const { rec, el, errors } = relayElement();
    await synced(el);

    el.profileId = "p1";
    el.segmenterProperties = "useDiarizer=1";
    await el.start();

    expect(rec.log.options[0]).toMatchObject({ profileId: "p1", segmenterProperties: "useDiarizer=1" });
    expect(errors).toEqual([]);
  });

  it("relay: a refused input written before connect blocks the first start()", async () => {
    const rec = recordingProvider();
    const { pair, relay } = relayServer(rec.provider);
    routeAudioTo(relay);
    const el = mount(pair, {}, (pre) => { pre.engine = "-a-general noInputTimeout=1"; });
    stubMic(el);

    await el.start();

    expect(rec.log.opened).toBe(0);
    expect((el.error as Error).message).toMatch(/^start\(\) refused: the input "engine" was not applied/);
  });

  it("local: the in-page Core's refusal is published and blocks start() too", async () => {
    const open = vi.spyOn(AmiVoiceProvider.prototype, "openRealtimeSession");
    const el = document.createElement("ami-voice") as Shell;
    el.setAttribute("mode", "local");
    document.body.appendChild(el);
    stubMic(el);

    el.resultUpdatedInterval = -5;
    expect(getErrorCode(el.error)).toBe("invalid-param");
    expect(el._core!.resultUpdatedInterval).toBe(0);

    await el.start();
    expect(open).not.toHaveBeenCalled();
    expect((el.error as Error).message).toMatch(/^start\(\) refused: the input "resultUpdatedInterval" was not applied/);

    el.resultUpdatedInterval = 100;
    expect(el._core!.resultUpdatedInterval).toBe(100);
  });
});

/**
 * In direct mode the control channel carries only the mint, so losing it
 * went unnoticed: the in-page session ran on (up to AmiVoice's 24 h) with the
 * server no longer able to see or end it.
 */
describe("<ami-voice> direct: the control channel is lost (SPEC §10.4)", () => {
  const AMIVOICE_URL = "wss://amivoice.test/v1/";

  function directElement(mint?: () => Promise<DirectSessionInfo>) {
    const upstream = fakeUpstream();
    const Upstream = upstream.WebSocketClass;
    vi.stubGlobal("WebSocket", class {
      static readonly OPEN = 1;
      constructor(url: string, protocols?: unknown) {
        return (url === AMIVOICE_URL ? new Upstream(url) : new InertWebSocket(url, protocols)) as never;
      }
    });
    const makeServer = () => relayServer(() => ({
      openRealtimeSession: async () => { throw new Error("not in direct"); },
      recognizeFile: async () => [],
      prepareDirectSession: mint ?? (async (): Promise<DirectSessionInfo> => ({
        endpoint: AMIVOICE_URL, sCommand: "s LSB16K -a-general authorization=ONE-TIME",
      })),
    }), "direct");
    const server = makeServer();
    const el = mount(server.pair, { transport: "direct" }) as LossShell;
    stubMic(el);
    const errors = errorsOf(el);
    return { upstream, ...server, el, errors, makeServer };
  }

  it("under a live in-page session: it is aborted, with one `channel-lost`; the next start() mints again", async () => {
    const { upstream, pair, ctrl, el, errors, makeServer } = directElement();
    await el.start();
    expect(el.recognizing).toBe(true);
    expect(upstream.live()).toBe(1);

    pair.close();
    ctrl.dispose();
    await settle();

    expect(el.recognizing).toBe(false);
    expect(upstream.live()).toBe(0);
    expect(el._dataPlaneLive).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: "channel-lost" });

    const second = makeServer();
    h.client = second.pair.client;
    await el.start();
    expect(el.recognizing).toBe(true);
    expect(upstream.live()).toBe(1);
    expect(el.error).toBeNull();
  });

  it("during the mint: the start fails with one `channel-lost`; no session, no mic", async () => {
    const { upstream, pair, ctrl, el, errors } = directElement(() => new Promise(() => {}));
    const starting = el.start();
    await settle();

    pair.close();
    ctrl.dispose();
    await starting;

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      code: "channel-lost", message: "the control channel closed before the server approved the session",
    });
    expect(el.recognizing).toBe(false);
    expect(el.loading).toBe(false);
    expect(upstream.opened()).toBe(0);
    expect(el._startMic).not.toHaveBeenCalled();
  });

  it("while idle: nothing is reported", async () => {
    const { pair, ctrl, el, errors } = directElement();
    await settle();
    pair.close();
    ctrl.dispose();
    expect(errors).toEqual([]);
    expect(el._proxy).toBeNull();
  });
});

describe("DirectBrowserProvider: the server opened no session", () => {
  const sink = {
    onSegmentStart() {}, onSegmentEnd() {}, onRecognitionStart() {}, onInterim() {}, onFinal() {}, onError() {}, onClose() {},
  };

  it.each([
    ["null (the server Core is busy with an earlier start)", null],
    ["an object with no endpoint", { sCommand: "s LSB16K -a-general authorization=T" }],
    ["an empty sCommand", { endpoint: "wss://amivoice.test/v1/", sCommand: "" }],
  ])("%s is a `cancelled` error, not \"Invalid URL\"; no socket is opened", async (_label, info) => {
    const socketFactory = vi.fn();
    const provider = new DirectBrowserProvider(async () => info as never, { socketFactory });
    await expect(provider.openRealtimeSession({}, sink)).rejects.toMatchObject({
      name: "AmiVoiceError", code: "cancelled", message: "the server opened no direct session: it is still busy with an earlier start",
    });
    expect(socketFactory).not.toHaveBeenCalled();
  });
});
