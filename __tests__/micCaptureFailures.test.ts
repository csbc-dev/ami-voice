import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MicCapture } from "../src/components/micCapture";

/**
 * A capture that fails AFTER it started (SPEC §13). Before: a context below
 * 16 kHz raised one error per 128-sample frame (hundreds a second) with the
 * mic and the session left up; a track that ended or a context that stopped
 * was not noticed at all — `recognizing` stayed true with a silent mic.
 */

interface FakeTrack { stop: ReturnType<typeof vi.fn>; onended: (() => void) | null }

function makeStream() {
  const tracks: FakeTrack[] = [{ stop: vi.fn(), onended: null }];
  return { tracks, getTracks: () => tracks, getAudioTracks: () => tracks };
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  static nextSampleRate = 48000;
  static nextState = "running";
  sampleRate = FakeAudioContext.nextSampleRate;
  state = FakeAudioContext.nextState;
  onstatechange: (() => void) | null = null;
  resume = vi.fn(async () => { this.state = "running"; this.onstatechange?.(); });
  close = vi.fn(async () => { this.state = "closed"; });
  audioWorklet = { addModule: vi.fn(async () => {}) };
  createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
  constructor() { FakeAudioContext.instances.push(this); }
  /** The platform changes the state (a suspend, an interruption). */
  become(state: string): void { this.state = state; this.onstatechange?.(); }
}

class FakeAudioWorkletNode {
  static last: FakeAudioWorkletNode | null = null;
  port = { onmessage: null as ((e: { data: unknown }) => void) | null, postMessage: vi.fn() };
  disconnect = vi.fn();
  constructor() { FakeAudioWorkletNode.last = this; }
  frame(samples: Float32Array): void { this.port.onmessage?.({ data: samples }); }
}

let stream: ReturnType<typeof makeStream>;

beforeEach(() => {
  FakeAudioContext.instances = [];
  FakeAudioContext.nextSampleRate = 48000;
  FakeAudioContext.nextState = "running";
  FakeAudioWorkletNode.last = null;
  stream = makeStream();
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn(async () => stream) } });
  vi.stubGlobal("AudioContext", FakeAudioContext as unknown);
  vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode as unknown);
  vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:fake"), revokeObjectURL: vi.fn() });
  vi.stubGlobal("Blob", class { constructor(public parts: unknown, public opts: unknown) {} } as unknown);
});

afterEach(() => { vi.unstubAllGlobals(); });

function makeHandlers() {
  return { onFrame: vi.fn(), onLevel: vi.fn(), onError: vi.fn() };
}

describe("MicCapture — the sample rate is checked once, at start", () => {
  it("a context below 16 kHz rejects start() and releases the device; nothing streams", async () => {
    FakeAudioContext.nextSampleRate = 8000;
    const mic = new MicCapture();
    const handlers = makeHandlers();

    await expect(mic.start(handlers)).rejects.toThrow(/cannot upsample 8000Hz/);

    expect(stream.tracks[0].stop).toHaveBeenCalledTimes(1);
    expect(FakeAudioContext.instances[0].close).toHaveBeenCalledTimes(1);
    expect(FakeAudioWorkletNode.last).toBeNull(); // no capture graph was built
    expect(handlers.onError).not.toHaveBeenCalled(); // a start failure rejects; it is not a late report
    // The capture can be started again (e.g. on another device).
    FakeAudioContext.nextSampleRate = 48000;
    await mic.start(handlers);
    expect(FakeAudioWorkletNode.last).not.toBeNull();
  });
});

describe("MicCapture — frames are resampled as one stream", () => {
  it("48 kHz render quanta add up to exactly 16 kHz of LSB16K", async () => {
    const mic = new MicCapture();
    const handlers = makeHandlers();
    await mic.start(handlers);

    for (let i = 0; i < 375; i++) FakeAudioWorkletNode.last!.frame(new Float32Array(128)); // one second
    const bytes = handlers.onFrame.mock.calls.reduce((n, [b]) => n + (b as Uint8Array).length, 0);

    expect(bytes).toBe(32000);
    expect(handlers.onLevel).toHaveBeenCalledTimes(375);
  });

  it("a frame that encodes to nothing is not sent (a window still open at 192 kHz)", async () => {
    FakeAudioContext.nextSampleRate = 192000;
    const mic = new MicCapture();
    const handlers = makeHandlers();
    await mic.start(handlers);

    FakeAudioWorkletNode.last!.frame(new Float32Array(5));
    expect(handlers.onFrame).not.toHaveBeenCalled();
    FakeAudioWorkletNode.last!.frame(new Float32Array(128));
    expect(handlers.onFrame).toHaveBeenCalledTimes(1);
  });
});

describe("MicCapture — a failure after start is reported once", () => {
  it("a frame handler that throws: one onError, and no frame is delivered afterwards", async () => {
    const mic = new MicCapture();
    const handlers = makeHandlers();
    handlers.onFrame.mockImplementation(() => { throw new Error("sink failed"); });
    await mic.start(handlers);

    for (let i = 0; i < 100; i++) FakeAudioWorkletNode.last!.frame(new Float32Array(128));

    expect(handlers.onError).toHaveBeenCalledTimes(1);
    expect((handlers.onError.mock.calls[0][0] as Error).message).toBe("sink failed");
    expect(handlers.onFrame).toHaveBeenCalledTimes(1);
  });

  it("the microphone track ending (device removed, permission revoked) is reported", async () => {
    const mic = new MicCapture();
    const handlers = makeHandlers();
    await mic.start(handlers);

    stream.tracks[0].onended?.();
    stream.tracks[0].onended?.();

    expect(handlers.onError).toHaveBeenCalledTimes(1);
    expect((handlers.onError.mock.calls[0][0] as Error).message).toMatch(/microphone track ended/);
  });

  it("the audio context leaving `running` is reported", async () => {
    const mic = new MicCapture();
    const handlers = makeHandlers();
    await mic.start(handlers);

    FakeAudioContext.instances[0].become("interrupted");

    expect(handlers.onError).toHaveBeenCalledTimes(1);
    expect((handlers.onError.mock.calls[0][0] as Error).message).toBe("the audio context stopped running (interrupted)");
  });

  it("a context that starts suspended is resumed, and becoming `running` is not a failure", async () => {
    FakeAudioContext.nextState = "suspended";
    const mic = new MicCapture();
    const handlers = makeHandlers();
    await mic.start(handlers);

    const ctx = FakeAudioContext.instances[0];
    expect(ctx.resume).toHaveBeenCalledTimes(1);
    expect(ctx.state).toBe("running");
    expect(handlers.onError).not.toHaveBeenCalled();
    // Once it has run, leaving `running` is a failure.
    ctx.become("suspended");
    expect(handlers.onError).toHaveBeenCalledTimes(1);
  });

  it("stop() is not a failure: neither the track it ends nor the context it closes reports", async () => {
    const mic = new MicCapture();
    const handlers = makeHandlers();
    await mic.start(handlers);
    const ctx = FakeAudioContext.instances[0];
    const track = stream.tracks[0];
    const ended = track.onended;

    mic.stop();

    expect(track.onended).toBeNull();
    expect(ctx.onstatechange).toBeNull();
    ended?.(); // a late event from the capture that was stopped
    expect(handlers.onError).not.toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalledTimes(1);
  });
});
