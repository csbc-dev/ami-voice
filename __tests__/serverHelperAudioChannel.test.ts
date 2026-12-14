import { describe, it, expect, vi, afterEach } from "vitest";
import {
  createAmiVoiceRelayServer, type AudioSocketLike, type AmiVoiceServerLogEvent,
} from "../src/createAmiVoiceServer";
import type { IAmiVoiceProvider, IRealtimeSession } from "../src/types";

/**
 * The relay audio channel and its session end together (SPEC §10, §11.3, §18).
 *
 * Before: the helper only listened for `message`. An audio socket that closed
 * left the session `recognizing` with its upstream open; a second socket on
 * the same token was mixed into the session; a socket that outlived its
 * session fed the NEXT one (it was bound to the Core, not to the token); a
 * text frame was relayed upstream as audio; and a graceful stop sent `e` while
 * audio was still on its way on the other socket.
 */

afterEach(() => { vi.useRealTimers(); });

function fakeTransport() {
  return { send: vi.fn(), onMessage: vi.fn(), onClose: vi.fn(), dispose: vi.fn() } as never;
}

/** A session that records the order of what reaches AmiVoice. */
function recordingSession() {
  const order: string[] = [];
  const session: IRealtimeSession = {
    feedAudio: vi.fn((bytes: Uint8Array) => { order.push(`audio:${[...bytes].join(",")}`); }),
    stop: vi.fn(async () => { order.push("e"); }),
    abort: vi.fn(() => { order.push("abort"); }),
  };
  return { session, order };
}

function providerOf(...sessions: IRealtimeSession[]): () => IAmiVoiceProvider {
  let i = 0;
  return () => ({
    openRealtimeSession: async () => sessions[Math.min(i++, sessions.length - 1)],
    recognizeFile: async () => [],
  });
}

/** A `ws`-style audio socket: `on("message" | "close")`, `(data, isBinary)` / `(code)`. */
class WsAudioSocket implements AudioSocketLike {
  private readonly _listeners = new Map<string, Array<(...a: unknown[]) => void>>();
  closeCalls = 0;
  /** When set, `close()` completes at once, as a peer that answers the close does. */
  constructor(private readonly _autoClose = true) {}
  on(event: string, listener: (...a: unknown[]) => void): void {
    this._listeners.set(event, [...(this._listeners.get(event) ?? []), listener]);
  }
  emit(event: string, ...args: unknown[]): void { for (const l of this._listeners.get(event) ?? []) l(...args); }
  close(): void {
    this.closeCalls++;
    if (this._autoClose && this.closeCalls === 1) this.emit("close", 1005);
  }
  binary(bytes: number[]): void { this.emit("message", new Uint8Array(bytes), true); }
  text(s: string): void { this.emit("message", new TextEncoder().encode(s), false); }
}

/** A browser-style audio socket: `onmessage` / `onclose` properties. */
class BrowserAudioSocket implements AudioSocketLike {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number }) => void) | null = null;
  close = vi.fn();
}

function setup(...sessions: IRealtimeSession[]) {
  const logs: AmiVoiceServerLogEvent[] = [];
  const server = createAmiVoiceRelayServer({
    createProvider: providerOf(...sessions), logger: (e) => logs.push(e), audioDrainTimeoutMs: 50,
  });
  const ctrl = server.handleControlConnection(fakeTransport());
  return { server, ctrl, logs, types: () => logs.map((l) => l.type) };
}

describe("relay audio channel — one audio socket per session (SPEC §11.3)", () => {
  it("a second socket on the same token is rejected and closed; the first keeps feeding", async () => {
    const { session } = recordingSession();
    const { server, ctrl, logs } = setup(session);
    const token = await ctrl.core.start() as string;
    const first = new WsAudioSocket();
    const second = new WsAudioSocket();

    expect(server.handleAudioConnection(first, token)).toBe(true);
    expect(server.handleAudioConnection(second, token)).toBe(false);
    expect(second.closeCalls).toBe(1);
    expect(logs).toContainEqual({ type: "audio-rejected", reason: "already-attached" });

    first.binary([1]);
    second.binary([2]); // never wired
    expect(session.feedAudio).toHaveBeenCalledTimes(1);
    expect(ctrl.core.recognizing).toBe(true);
  });

  it("a socket that outlives its session cannot feed the next one", async () => {
    const a = recordingSession();
    const b = recordingSession();
    const { server, ctrl } = setup(a.session, b.session);
    const token1 = await ctrl.core.start() as string;
    const stale = new WsAudioSocket(/* autoClose */ false); // never completes its close
    server.handleAudioConnection(stale, token1);
    stale.binary([1]);

    ctrl.core.abort();
    expect(stale.closeCalls).toBe(1); // the helper closed it with the session
    const token2 = await ctrl.core.start() as string;
    expect(token2).not.toBe(token1);

    stale.binary([9]);
    expect(a.session.feedAudio).toHaveBeenCalledTimes(1);
    expect(b.session.feedAudio).not.toHaveBeenCalled();
    // …and its late close does not end the new session.
    stale.emit("close", 1006);
    expect(ctrl.core.recognizing).toBe(true);
    expect(ctrl.core.error).toBeNull();
  });

  it("the reaped token is not routable; the new one takes a fresh socket", async () => {
    const { server, ctrl, logs } = setup(recordingSession().session, recordingSession().session);
    const token1 = await ctrl.core.start() as string;
    ctrl.core.abort();
    const token2 = await ctrl.core.start() as string;

    expect(server.handleAudioConnection(new WsAudioSocket(), token1)).toBe(false);
    expect(logs).toContainEqual({ type: "audio-rejected", reason: "unknown-session" });
    expect(server.handleAudioConnection(new WsAudioSocket(), token2)).toBe(true);
  });
});

describe("relay audio channel — what counts as audio (SPEC §11.3)", () => {
  it("a text frame from `ws` (`isBinary === false`) and an empty frame are dropped", async () => {
    const { session } = recordingSession();
    const { server, ctrl } = setup(session);
    const token = await ctrl.core.start() as string;
    const audio = new WsAudioSocket();
    server.handleAudioConnection(audio, token);

    audio.text("e"); // would have been relayed upstream as a `p` frame holding "e"
    audio.binary([]);
    expect(session.feedAudio).not.toHaveBeenCalled();

    audio.binary([1, 2]);
    expect(session.feedAudio).toHaveBeenCalledTimes(1);
  });

  it("a browser-style socket: a string frame and an empty buffer are dropped", async () => {
    const { session } = recordingSession();
    const { server, ctrl } = setup(session);
    const token = await ctrl.core.start() as string;
    const audio = new BrowserAudioSocket();
    server.handleAudioConnection(audio, token);

    audio.onmessage?.({ data: "not audio" });
    audio.onmessage?.({ data: new ArrayBuffer(0) });
    expect(session.feedAudio).not.toHaveBeenCalled();
    audio.onmessage?.({ data: new Uint8Array([1]).buffer });
    expect(session.feedAudio).toHaveBeenCalledTimes(1);
  });
});

describe("relay audio channel — a close ends the session (SPEC §10)", () => {
  it("a normal close is the end of the audio: the session is flushed and ended, with no error", async () => {
    const { session, order } = recordingSession();
    const { server, ctrl, logs } = setup(session);
    const token = await ctrl.core.start() as string;
    const audio = new WsAudioSocket();
    server.handleAudioConnection(audio, token);
    audio.binary([1]);

    audio.emit("close", 1000);
    await vi.waitFor(() => expect(ctrl.core.recognizing).toBe(false));

    expect(order).toEqual(["audio:1", "e"]); // a graceful flush, not an abort
    expect(ctrl.core.error).toBeNull();
    expect(logs).toContainEqual({ type: "audio-close", clean: true });
    expect(server.sessionCount()).toBe(0);
  });

  it.each([1006, 1001, 1011])("an abnormal close (code %i) ends it with `channel-lost`", async (code) => {
    const { session, order } = recordingSession();
    const { server, ctrl, logs } = setup(session);
    const token = await ctrl.core.start() as string;
    const audio = new WsAudioSocket();
    server.handleAudioConnection(audio, token);

    audio.emit("close", code);
    await vi.waitFor(() => expect(ctrl.core.recognizing).toBe(false));

    expect(ctrl.core.error).toMatchObject({
      name: "AmiVoiceError", code: "channel-lost", message: "the audio channel closed unexpectedly",
    });
    expect(order).toEqual(["e"]); // what was recognized so far is still flushed
    expect(logs).toContainEqual({ type: "audio-close", clean: false });
    expect(logs).toContainEqual({ type: "error", code: "channel-lost", message: "the audio channel closed unexpectedly" });
  });

  it("a browser-style socket's `onclose` is heard as well (no code = a normal close)", async () => {
    const { session } = recordingSession();
    const { server, ctrl } = setup(session);
    const token = await ctrl.core.start() as string;
    const audio = new BrowserAudioSocket();
    server.handleAudioConnection(audio, token);

    audio.onclose?.({});
    await vi.waitFor(() => expect(ctrl.core.recognizing).toBe(false));
    expect(session.stop).toHaveBeenCalledTimes(1);
    expect(ctrl.core.error).toBeNull();
  });

  it("the helper closes the audio socket when the session ends on its own (an upstream drop)", async () => {
    let captured: { onClose(): void } | undefined;
    const logs: AmiVoiceServerLogEvent[] = [];
    const server = createAmiVoiceRelayServer({
      logger: (e) => logs.push(e),
      createProvider: () => ({
        openRealtimeSession: async (_o, h) => { captured = h; return { feedAudio() {}, async stop() {}, abort() {} }; },
        recognizeFile: async () => [],
      }),
    });
    const ctrl = server.handleControlConnection(fakeTransport());
    const token = await ctrl.core.start() as string;
    const audio = new WsAudioSocket();
    server.handleAudioConnection(audio, token);

    captured!.onClose(); // the upstream closed

    expect(ctrl.core.recognizing).toBe(false);
    expect(audio.closeCalls).toBe(1);
    // The helper's own close is not reported as the channel closing under a session.
    expect(logs.some((l) => l.type === "audio-close")).toBe(false);
  });

  it("dispose() of the control session closes the audio socket", async () => {
    const { server, ctrl } = setup(recordingSession().session);
    const token = await ctrl.core.start() as string;
    const audio = new WsAudioSocket();
    server.handleAudioConnection(audio, token);

    ctrl.dispose();

    expect(audio.closeCalls).toBe(1);
    expect(server.sessionCount()).toBe(0);
  });

  it("an audio socket whose close() throws is logged, and the session still ends", async () => {
    const { server, ctrl, logs } = setup(recordingSession().session);
    const token = await ctrl.core.start() as string;
    const audio = new BrowserAudioSocket();
    audio.close.mockImplementation(() => { throw new Error("close failed"); });
    server.handleAudioConnection(audio, token);

    expect(() => ctrl.core.abort()).not.toThrow();
    expect(ctrl.core.recognizing).toBe(false);
    expect(logs).toContainEqual(expect.objectContaining({ type: "error", message: "close failed" }));
  });
});

describe("relay — a graceful stop waits for the audio channel before `e` (SPEC §18)", () => {
  it("the helper closes the audio socket, and audio that arrives before its close is fed before `e`", async () => {
    const { session, order } = recordingSession();
    const { server, ctrl } = setup(session);
    const token = await ctrl.core.start() as string;
    const audio = new WsAudioSocket(/* autoClose */ false);
    server.handleAudioConnection(audio, token);

    const stopping = ctrl.core.stop();
    expect(audio.closeCalls).toBe(1); // asked to close by the helper
    audio.binary([1]); // still in flight when the stop command arrived
    audio.binary([2]);
    expect(order).toEqual(["audio:1", "audio:2"]);

    audio.emit("close", 1005);
    await stopping;

    expect(order).toEqual(["audio:1", "audio:2", "e"]);
    expect(ctrl.core.recognizing).toBe(false);
    expect(ctrl.core.error).toBeNull();
  });

  it("a peer that never completes the close is bounded (`audioDrainTimeoutMs`), then detached", async () => {
    vi.useFakeTimers();
    const { session, order } = recordingSession();
    const { server, ctrl } = setup(session);
    const token = await ctrl.core.start() as string;
    const audio = new WsAudioSocket(/* autoClose */ false);
    server.handleAudioConnection(audio, token);

    const stopping = ctrl.core.stop();
    await vi.advanceTimersByTimeAsync(49);
    expect(order).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(order).toEqual(["e"]);

    audio.binary([7]); // after the `e`: not fed
    expect(order).toEqual(["e"]);
  });

  it("no audio socket attached: the stop does not wait", async () => {
    const { session, order } = recordingSession();
    const { ctrl } = setup(session);
    await ctrl.core.start();
    await ctrl.core.stop();
    expect(order).toEqual(["e"]);
  });

  it("a session that is being stopped takes no new audio socket", async () => {
    const { session } = recordingSession();
    const { server, ctrl, logs } = setup(session);
    const token = await ctrl.core.start() as string;
    let release!: () => void;
    (session.stop as ReturnType<typeof vi.fn>).mockImplementation(() => new Promise<void>((r) => { release = r; }));

    const stopping = ctrl.core.stop();
    await Promise.resolve();
    const late = new WsAudioSocket();
    expect(server.handleAudioConnection(late, token)).toBe(false);
    expect(logs).toContainEqual({ type: "audio-rejected", reason: "session-ending" });

    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    release();
    await stopping;
  });

  it("the audio close racing the stop command: one flush, whichever arrives first", async () => {
    const { session, order } = recordingSession();
    const { server, ctrl } = setup(session);
    const token = await ctrl.core.start() as string;
    const audio = new WsAudioSocket();
    server.handleAudioConnection(audio, token);

    audio.emit("close", 1005); // the Shell closed its audio socket …
    await ctrl.core.stop();    // … and its `stop` command arrives right behind

    expect(order).toEqual(["e"]); // flushed once, never aborted
    expect(ctrl.core.recognizing).toBe(false);
    expect(ctrl.core.error).toBeNull();
  });
});
