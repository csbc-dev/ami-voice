import { describe, it, expect, vi, afterEach } from "vitest";
import { AmiVoiceProvider } from "../src/providers/AmiVoiceProvider";
import { AmiVoiceCore } from "../src/core/AmiVoiceCore";
import { AmiVoiceError, getErrorCode } from "../src/errorCodes";

/**
 * Time limits of the provider's HTTP requests (SPEC §10.3, §19).
 *
 * No request had a limit of its own: a server that accepted the connection and
 * never answered held `recognizeFile()` (and, in direct mode, `start()`) for as
 * long as the `fetch` in use allows — 300 s under Node's, for good under some
 * — with `loading` true and every `start()` refused meanwhile. The overall
 * `pollTimeoutMs` deadline was only looked at BETWEEN polls, so it did not
 * bound a request that hung.
 */

afterEach(() => { vi.useRealTimers(); });

const OPTS = { engine: "-a-general", codec: "LSB16K" } as const;
const ok = (json: unknown) => ({ ok: true, status: 200, json: async () => json, text: async () => String(json) });

/** A `fetch` that never answers, but honours its `signal` like the real one. */
function hangingFetch(): { fetch: typeof fetch; calls: Array<{ url: string; aborted(): boolean }> } {
  const calls: Array<{ url: string; aborted(): boolean }> = [];
  const impl = (url: unknown, init?: RequestInit): Promise<never> => new Promise((_res, reject) => {
    const signal = init?.signal as AbortSignal;
    calls.push({ url: String(url), aborted: () => signal.aborted });
    signal.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")));
  });
  return { fetch: impl as unknown as typeof fetch, calls };
}

describe("AmiVoiceProvider — each HTTP request has a time limit", () => {
  it("the enqueue of a file job is bounded by `uploadTimeoutMs` (default 300 s), and aborted", async () => {
    vi.useFakeTimers();
    const h = hangingFetch();
    const provider = new AmiVoiceProvider({ appKey: "KEY", fetch: h.fetch });
    const settled = provider.recognizeFile(new Uint8Array([1]), OPTS).catch((e: unknown) => e);

    await vi.advanceTimersByTimeAsync(299_999);
    expect(h.calls[0].aborted()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const err = await settled as AmiVoiceError;
    expect(err).toBeInstanceOf(AmiVoiceError);
    expect(err).toMatchObject({ code: "upstream", message: "async enqueue did not complete within 300000ms" });
    expect(h.calls[0].aborted()).toBe(true);
  });

  it("each poll is bounded by `requestTimeoutMs` (default 20 s)", async () => {
    vi.useFakeTimers();
    const h = hangingFetch();
    let n = 0;
    const fetchMock = ((url: unknown, init?: RequestInit) =>
      n++ === 0 ? Promise.resolve(ok({ sessionid: "J" })) : h.fetch(url as string, init)) as unknown as typeof fetch;
    const provider = new AmiVoiceProvider({ appKey: "KEY", fetch: fetchMock });
    const settled = provider.recognizeFile(new Uint8Array([1]), OPTS).catch((e: unknown) => e);

    await vi.advanceTimersByTimeAsync(20_000);

    expect(await settled).toMatchObject({ code: "upstream", message: "async poll did not complete within 20000ms" });
    expect(h.calls[0].aborted()).toBe(true);
  });

  it("a reply whose BODY never arrives is bounded as well", async () => {
    vi.useFakeTimers();
    const fetchMock = (async (_url: unknown, init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: () => new Promise((_res, reject) => {
        (init?.signal as AbortSignal).addEventListener("abort", () => reject(new Error("body aborted")));
      }),
    })) as unknown as typeof fetch;
    const provider = new AmiVoiceProvider({ appKey: "KEY", fetch: fetchMock, uploadTimeoutMs: 1000 });
    const settled = provider.recognizeFile(new Uint8Array([1]), OPTS).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await settled).toMatchObject({ code: "upstream", message: "async enqueue did not complete within 1000ms" });
  });

  it("the one-time APPKEY issuance is bounded by `requestTimeoutMs`", async () => {
    vi.useFakeTimers();
    const h = hangingFetch();
    const provider = new AmiVoiceProvider({ appKey: "KEY", fetch: h.fetch, requestTimeoutMs: 5000 });
    const settled = provider.issueOneTimeAppKey().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await settled).toMatchObject({
      code: "upstream", message: "one-time APPKEY issuance did not complete within 5000ms",
    });
    expect(h.calls[0].aborted()).toBe(true);
  });

  it("a timeout error never quotes the request (URL, form, APPKEY)", async () => {
    vi.useFakeTimers();
    const h = hangingFetch();
    const provider = new AmiVoiceProvider({ appKey: "SECRETKEY", fetch: h.fetch, requestTimeoutMs: 10 });
    const settled = provider.issueOneTimeAppKey().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10);
    const err = await settled as Error;
    expect(JSON.stringify({ m: err.message, s: err.stack })).not.toMatch(/SECRETKEY/);
  });

  it("a request that fails on its own keeps its own error", async () => {
    const fetchMock = vi.fn(async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    const provider = new AmiVoiceProvider({ appKey: "KEY", fetch: fetchMock });
    await expect(provider.recognizeFile(new Uint8Array([1]), OPTS)).rejects.toThrow("fetch failed");
  });
});

describe("AmiVoiceProvider.recognizeFile — the overall deadline and cancellation (SPEC §19)", () => {
  it("`pollTimeoutMs` aborts the request in flight when it passes", async () => {
    vi.useFakeTimers();
    const h = hangingFetch();
    let n = 0;
    const fetchMock = ((url: unknown, init?: RequestInit) =>
      n++ === 0 ? Promise.resolve(ok({ sessionid: "J" })) : h.fetch(url as string, init)) as unknown as typeof fetch;
    const provider = new AmiVoiceProvider({
      appKey: "KEY", fetch: fetchMock, pollTimeoutMs: 3000, requestTimeoutMs: 60_000,
    });
    const settled = provider.recognizeFile(new Uint8Array([1]), OPTS).catch((e: unknown) => e);

    await vi.advanceTimersByTimeAsync(3000);

    expect(await settled).toMatchObject({ code: "fatal", message: "async recognition did not complete within 3000ms" });
    expect(h.calls[0].aborted()).toBe(true);
  });

  it("the deadline also ends the wait BETWEEN polls", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) =>
      ok(init?.method === "POST" ? { sessionid: "J" } : { status: "processing" })) as unknown as typeof fetch;
    const provider = new AmiVoiceProvider({
      appKey: "KEY", fetch: fetchMock, pollIntervalMs: 10_000, pollMaxIntervalMs: 10_000, pollTimeoutMs: 2500,
    });
    const settled = provider.recognizeFile(new Uint8Array([1]), OPTS).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2500);
    expect(await settled).toMatchObject({ message: "async recognition did not complete within 2500ms" });
    expect(fetchMock).toHaveBeenCalledTimes(2); // the enqueue and one poll — no third after the deadline
  });

  it("the caller's signal cancels the request in flight and rejects with its reason", async () => {
    const h = hangingFetch();
    const provider = new AmiVoiceProvider({ appKey: "KEY", fetch: h.fetch });
    const controller = new AbortController();
    const settled = provider.recognizeFile(new Uint8Array([1]), OPTS, { signal: controller.signal }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));

    controller.abort(new Error("cancelled by the caller"));

    expect((await settled as Error).message).toBe("cancelled by the caller");
    expect(h.calls[0].aborted()).toBe(true);
  });

  it("a signal that is already aborted makes no request at all", async () => {
    const h = hangingFetch();
    const provider = new AmiVoiceProvider({ appKey: "KEY", fetch: h.fetch });
    const controller = new AbortController();
    controller.abort();
    await expect(provider.recognizeFile(new Uint8Array([1]), OPTS, { signal: controller.signal })).rejects.toBeDefined();
    expect(h.calls).toHaveLength(0);
  });

  it("the signal cancels the wait between polls too", async () => {
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) =>
      ok(init?.method === "POST" ? { sessionid: "J" } : { status: "processing" })) as unknown as typeof fetch;
    const provider = new AmiVoiceProvider({ appKey: "KEY", fetch: fetchMock, pollIntervalMs: 60_000 });
    const controller = new AbortController();
    const settled = provider.recognizeFile(new Uint8Array([1]), OPTS, { signal: controller.signal }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    controller.abort();

    await expect(settled).resolves.toBeDefined(); // settles now, not in 60 s
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("AmiVoiceCore + AmiVoiceProvider — abort() stops a file job's requests", () => {
  it("the request in flight is aborted, `loading` clears and nothing is published", async () => {
    const h = hangingFetch();
    const core = new AmiVoiceCore(new AmiVoiceProvider({ appKey: "KEY", fetch: h.fetch }));
    const file = core.recognizeFile(new Uint8Array([1]));
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    expect(core.loading).toBe(true);

    core.abort();

    expect(await file).toEqual([]);
    expect(h.calls[0].aborted()).toBe(true);
    expect(core.loading).toBe(false);
    expect(core.error).toBeNull();
  });

  it("a request that times out is published as `upstream`, and the Core is usable again", async () => {
    vi.useFakeTimers();
    const h = hangingFetch();
    const core = new AmiVoiceCore(new AmiVoiceProvider({ appKey: "KEY", fetch: h.fetch, uploadTimeoutMs: 1000 }));
    const file = core.recognizeFile(new Uint8Array([1]));
    await vi.advanceTimersByTimeAsync(1000);

    expect(await file).toEqual([]);
    expect(getErrorCode(core.error)).toBe("upstream");
    expect(core.loading).toBe(false);
  });
});
