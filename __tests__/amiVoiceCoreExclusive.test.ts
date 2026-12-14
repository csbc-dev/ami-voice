import { describe, it, expect, vi } from "vitest";
import { AmiVoiceCore } from "../src/core/AmiVoiceCore";
import { AmiVoiceError, getErrorCode } from "../src/errorCodes";
import type {
  IAmiVoiceProvider, IRealtimeSession, RealtimeSessionHandlers, RecognitionSegment, RecognizeFileContext,
} from "../src/types";

/**
 * One thing at a time (SPEC §19), and what ends a session (SPEC §10, §18).
 *
 * A realtime session and a file job share one result history, one `loading`
 * and one teardown counter. Run together, a recording's `stop()` dropped the
 * file job's result with no error, a job that completed during a recording
 * landed in the middle of its transcript, and a plain `stop()` cancelled a job
 * that had nothing to do with it. They are exclusive now.
 */

const seg = (text: string): RecognitionSegment => ({ text, confidence: 0.9, starttime: 0, endtime: 1, tokens: [] });

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** A provider whose realtime session and file job are both driven by the test. */
function harness() {
  let handlers: RealtimeSessionHandlers | undefined;
  const session: IRealtimeSession = { feedAudio: vi.fn(), stop: vi.fn(async () => {}), abort: vi.fn() };
  const files: Array<{ job: ReturnType<typeof deferred<RecognitionSegment[]>>; context?: RecognizeFileContext }> = [];
  const open = { hold: null as ReturnType<typeof deferred<void>> | null };
  const provider: IAmiVoiceProvider = {
    openRealtimeSession: async (_o, h) => {
      handlers = h;
      if (open.hold) await open.hold.promise;
      return session;
    },
    recognizeFile: (_audio, _options, context) => {
      const job = deferred<RecognitionSegment[]>();
      files.push({ job, context });
      return job.promise;
    },
  };
  return { provider, session, files, open, handlers: () => handlers! };
}

function errorsOf(core: AmiVoiceCore): unknown[] {
  const seen: unknown[] = [];
  core.addEventListener("ami-voice:error", (e) => {
    const d = (e as CustomEvent).detail;
    if (d != null) seen.push(d);
  });
  return seen;
}

describe("AmiVoiceCore — a recording and a file job do not overlap (SPEC §19)", () => {
  it("recognizeFile() during a live session is refused: `cancelled` error, [], the session untouched", async () => {
    const h = harness();
    const core = new AmiVoiceCore(h.provider);
    await core.start();
    h.handlers().onInterim({ text: "こん", tokens: [] });

    const result = await core.recognizeFile(new Uint8Array([1]));

    expect(result).toEqual([]);
    expect(h.files).toHaveLength(0); // the provider was never asked
    expect(getErrorCode(core.error)).toBe("cancelled");
    expect(core.error?.message).toMatch(/recognizeFile\(\) refused/);
    expect(core).toMatchObject({ recognizing: true, connected: true, loading: false, interim: "こん" });
  });

  it("recognizeFile() while a start() is still handshaking is refused too", async () => {
    const h = harness();
    h.open.hold = deferred<void>();
    const core = new AmiVoiceCore(h.provider);
    const starting = core.start();
    expect(core.loading).toBe(true);

    expect(await core.recognizeFile(new Uint8Array([1]))).toEqual([]);
    expect(getErrorCode(core.error)).toBe("cancelled");
    expect(h.files).toHaveLength(0);

    h.open.hold.resolve();
    await starting;
    expect(core.recognizing).toBe(true);
  });

  it("a second recognizeFile() while one runs is refused; the first one's result and `loading` stand", async () => {
    const h = harness();
    const core = new AmiVoiceCore(h.provider);
    const first = core.recognizeFile(new Uint8Array([1]));

    expect(await core.recognizeFile(new Uint8Array([2]))).toEqual([]);
    expect(h.files).toHaveLength(1);
    expect(core.loading).toBe(true); // still the first job's

    h.files[0].job.resolve([seg("一つ目")]);
    expect(await first).toHaveLength(1);
    expect(core.transcript).toBe("一つ目");
    expect(core.loading).toBe(false);
  });

  it("start() during a file job is a no-op (null), as for any active Core; the job completes", async () => {
    const h = harness();
    const core = new AmiVoiceCore(h.provider);
    const errors = errorsOf(core);
    const file = core.recognizeFile(new Uint8Array([1]));

    expect(await core.start()).toBeNull();
    expect(core.recognizing).toBe(false);

    h.files[0].job.resolve([seg("ファイル")]);
    expect(await file).toHaveLength(1);
    expect(core.transcript).toBe("ファイル");
    expect(errors).toEqual([]);
  });

  it("stop() does not cancel a file job: the result arrives", async () => {
    const h = harness();
    const core = new AmiVoiceCore(h.provider);
    const errors = errorsOf(core);
    const file = core.recognizeFile(new Uint8Array([1]));

    await core.stop();
    expect(h.files[0].context?.signal?.aborted).toBe(false);
    expect(core.loading).toBe(true);

    h.files[0].job.resolve([seg("ファイル")]);
    expect((await file).map((s) => s.text)).toEqual(["ファイル"]);
    expect(core.transcript).toBe("ファイル");
    expect(core.loading).toBe(false);
    expect(errors).toEqual([]);
  });

  it("abort() cancels a file job through the provider's signal: [], no error, `loading` clears", async () => {
    const h = harness();
    const core = new AmiVoiceCore(h.provider);
    const errors = errorsOf(core);
    const file = core.recognizeFile(new Uint8Array([1]));
    const signal = h.files[0].context!.signal!;
    signal.addEventListener("abort", () => h.files[0].job.reject(signal.reason ?? new Error("aborted")));

    core.abort();

    expect(signal.aborted).toBe(true);
    expect(await file).toEqual([]);
    expect(core.loading).toBe(false);
    expect(core.segments).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("reset() cancels a file job as well, and a provider that ignores the signal has its late result dropped", async () => {
    const h = harness();
    const core = new AmiVoiceCore(h.provider);
    const file = core.recognizeFile(new Uint8Array([1]));

    core.reset();
    expect(h.files[0].context!.signal!.aborted).toBe(true);
    expect(core.loading).toBe(true); // until the provider settles

    h.files[0].job.resolve([seg("遅い結果")]);
    expect(await file).toEqual([]);
    expect(core.transcript).toBe("");
    expect(core.loading).toBe(false);
  });

  it("a file job runs once the session has ended", async () => {
    const h = harness();
    const core = new AmiVoiceCore(h.provider);
    await core.start();
    await core.stop();

    const file = core.recognizeFile(new Uint8Array([1]));
    h.files[0].job.resolve([seg("ファイル")]);
    expect(await file).toHaveLength(1);
    expect(core.error).toBeNull();
  });
});

describe("AmiVoiceCore — the hypothesis in progress goes with its session (SPEC §10)", () => {
  it.each(["abort", "stop", "upstream close"] as const)("`interim` is cleared on %s; the finalized transcript stays", async (how) => {
    const h = harness();
    const core = new AmiVoiceCore(h.provider);
    await core.start();
    h.handlers().onFinal(seg("確定。"));
    h.handlers().onInterim({ text: "かせつ", tokens: [] });
    expect(core.interim).toBe("かせつ");

    if (how === "abort") core.abort();
    else if (how === "stop") await core.stop();
    else h.handlers().onClose();

    expect(core.interim).toBe("");
    expect(core.transcript).toBe("確定。");
    expect(core.recognizing).toBe(false);
  });
});

describe("AmiVoiceCore.endAudio — the session's audio source ended (SPEC §10)", () => {
  it("flushes and ends the session like stop(), without an error", async () => {
    const h = harness();
    const core = new AmiVoiceCore(h.provider);
    const errors = errorsOf(core);
    await core.start();

    core.endAudio();
    await vi.waitFor(() => expect(core.recognizing).toBe(false));

    expect(h.session.stop).toHaveBeenCalledTimes(1);
    expect(h.session.abort).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  });

  it("with a reason, publishes it first — and the graceful stop does not clear it", async () => {
    const h = harness();
    const core = new AmiVoiceCore(h.provider);
    await core.start();

    core.endAudio(new AmiVoiceError("", "the audio channel closed unexpectedly", "channel-lost"));
    await vi.waitFor(() => expect(core.recognizing).toBe(false));

    expect(h.session.stop).toHaveBeenCalledTimes(1);
    expect(core.error).toMatchObject({ code: "channel-lost", message: "the audio channel closed unexpectedly" });
  });

  it("is a no-op without a live session (after stop / abort, or before start)", async () => {
    const h = harness();
    const core = new AmiVoiceCore(h.provider);
    core.endAudio(new Error("ignored"));
    expect(core.error).toBeNull();

    await core.start();
    core.abort();
    core.endAudio(new Error("ignored"));
    expect(core.error).toBeNull();
    expect(h.session.stop).not.toHaveBeenCalled();
  });
});

describe("AmiVoiceCore.stop — waits for the audio channel before the flush (SPEC §18)", () => {
  it("`session.stop()` (the `e`) is sent only after `audioDrained` resolves; audio fed meanwhile is delivered", async () => {
    const h = harness();
    const drained = deferred<void>();
    const order: string[] = [];
    (h.session.feedAudio as ReturnType<typeof vi.fn>).mockImplementation(() => { order.push("audio"); });
    (h.session.stop as ReturnType<typeof vi.fn>).mockImplementation(async () => { order.push("e"); });
    const core = new AmiVoiceCore(h.provider, undefined, { audioDrained: () => drained.promise });
    await core.start();

    const stopping = core.stop();
    await Promise.resolve();
    core.feedAudio(new Uint8Array([1])); // a frame that was still on its way
    expect(order).toEqual(["audio"]);

    drained.resolve();
    await stopping;
    expect(order).toEqual(["audio", "e"]);
    expect(core.recognizing).toBe(false);
  });

  it("an abort() while the audio drains wins: no flush is sent", async () => {
    const h = harness();
    const drained = deferred<void>();
    const core = new AmiVoiceCore(h.provider, undefined, { audioDrained: () => drained.promise });
    await core.start();

    const stopping = core.stop();
    core.abort();
    drained.resolve();
    await stopping;

    expect(h.session.stop).not.toHaveBeenCalled();
    expect(h.session.abort).toHaveBeenCalledTimes(1);
    expect(core.error).toBeNull();
  });

  it("stop() while a start() is handshaking still cancels that start", async () => {
    const h = harness();
    h.open.hold = deferred<void>();
    const core = new AmiVoiceCore(h.provider);
    const starting = core.start();

    await core.stop();
    h.open.hold.resolve();

    expect(await starting).toBeNull();
    expect(core.recognizing).toBe(false);
    expect(h.session.abort).toHaveBeenCalledTimes(1); // the just-opened session is released
  });
});
