import { describe, it, expect } from "vitest";
import { runRealtimeSession, type RealtimeSocket } from "../src/protocol/realtimeSession";
import { parseEvent } from "../src/protocol/wnnProtocol";
import { AmiVoiceError, mapResultCode, getErrorCode } from "../src/errorCodes";
import type { RealtimeSessionHandlers } from "../src/types";

/**
 * What AmiVoice sends besides successful results (SPEC §8, §10.3, §17):
 *  - an `A` event whose `code` is not empty — a FAILED utterance, with an empty
 *    `text` (it used to be appended as an empty segment, with no error);
 *  - an error RESPONSE after the session started — `p <text>` (there is no `p`
 *    on success) or an `e <text>` nobody asked for, which is how AmiVoice
 *    reports its time limits. It used to leave the session running: every
 *    later frame drew the same response, and the close that followed replaced
 *    the cause with "connection lost".
 */

class FakeSocket implements RealtimeSocket {
  sent: Array<string | Uint8Array> = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((data: string) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((err: unknown) => void) | null = null;
  send(data: string | ArrayBufferView): void {
    if (typeof data === "string") this.sent.push(data);
    else this.sent.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  close(): void { if (this.closed) return; this.closed = true; this.onclose?.(); }
  recv(msg: string): void { this.onmessage?.(msg); }
  audioFrames(): number { return this.sent.filter((d) => typeof d !== "string").length; }
}

function handlers(): RealtimeSessionHandlers & { calls: Record<string, unknown[][]> } {
  const calls: Record<string, unknown[][]> = {};
  const rec = (k: string) => (...a: unknown[]): void => { (calls[k] ??= []).push(a); };
  return {
    onSegmentStart: rec("segStart"), onSegmentEnd: rec("segEnd"), onRecognitionStart: rec("recStart"),
    onInterim: rec("interim"), onFinal: rec("final"), onError: rec("error"), onClose: rec("close"),
    calls,
  };
}

async function started(fake: FakeSocket, h: RealtimeSessionHandlers, stopTimeoutMs = 5000) {
  const p = runRealtimeSession(fake, "s LSB16K -a-general authorization=KEY", h, stopTimeoutMs);
  fake.onopen?.();
  fake.recv("s");
  return p;
}

const failedA = (code: string, message: string): string => `A ${JSON.stringify({
  results: [{ tokens: [], tags: [], rulename: "", text: "" }], utteranceid: "u1", text: "", code, message,
})}`;
const okA = (text: string): string => `A ${JSON.stringify({
  results: [{ tokens: [], confidence: 0.9, text }], utteranceid: "u2", text, code: "", message: "",
})}`;

describe("parseEvent — the A event's result code", () => {
  it("carries `code` / `message` of a failed utterance", () => {
    const ev = parseEvent(failedA("o", "recognition result is rejected because confidence is below the threshold"));
    expect(ev).toMatchObject({ type: "A", code: "o", message: expect.stringContaining("below the threshold") });
  });

  it("leaves them off a successful one (`code: \"\"`, or no `code` at all)", () => {
    for (const raw of [okA("こんにちは"), `A ${JSON.stringify({ text: "こんにちは", results: [{ text: "こんにちは" }] })}`]) {
      const ev = parseEvent(raw);
      expect(ev.type).toBe("A");
      expect("code" in ev).toBe(false);
      expect("message" in ev).toBe(false);
    }
  });

  it("ignores a `code` that is not a string", () => {
    const ev = parseEvent(`A ${JSON.stringify({ text: "x", code: 7, results: [{ text: "x" }] })}`);
    expect("code" in ev).toBe(false);
  });
});

describe("result codes t / s / e and the package's own codes", () => {
  it("map t, s and e (timeouts in the recognition process) to `timeout`", () => {
    for (const c of ["t", "s", "e"]) expect(mapResultCode(c)).toBe("timeout");
    const err = new AmiVoiceError("t");
    expect(err.code).toBe("timeout");
    expect(err.retryable).toBe(true);
  });

  it("the third constructor argument sets the normalized code where AmiVoice sent no result code", () => {
    const err = new AmiVoiceError("", "the audio channel closed unexpectedly", "channel-lost");
    expect(err).toMatchObject({ code: "channel-lost", resultCode: "", retryable: true });
    // `getErrorCode` recognizes both on the wire shape.
    expect(getErrorCode({ name: "AmiVoiceError", message: "x", code: "channel-lost" })).toBe("channel-lost");
    expect(getErrorCode({ name: "AmiVoiceError", message: "x", code: "timeout" })).toBe("timeout");
  });
});

describe("runRealtimeSession — a failed utterance (A with a result code)", () => {
  it("`o` is not a segment and not an error: the hypothesis is cleared, the session goes on", async () => {
    const fake = new FakeSocket();
    const h = handlers();
    await started(fake, h);

    fake.recv(`U ${JSON.stringify({ text: "あ", results: [{ tokens: [{ written: "あ" }] }] })}`);
    fake.recv(failedA("o", "recognition result is rejected because confidence is below the threshold"));

    expect(h.calls.final).toBeUndefined();
    expect(h.calls.error).toBeUndefined();
    expect(h.calls.interim.at(-1)).toEqual([{ text: "", tokens: [] }]);
    expect(h.calls.close).toBeUndefined();
    expect(fake.closed).toBe(false);

    // The next utterance is recognized normally.
    fake.recv(okA("こんにちは"));
    expect(h.calls.final).toHaveLength(1);
    expect((h.calls.final[0][0] as { text: string }).text).toBe("こんにちは");
  });

  it.each([
    ["b", "server-busy"], ["x", "no-grammar"], ["c", "cancelled"], ["?", "fatal"],
    ["t", "timeout"], ["s", "timeout"], ["e", "timeout"], ["%", "audio-too-large"], ["$", "client-timeout"],
  ])("code %s is published as `%s`, without a segment; the session goes on", async (code, normalized) => {
    const fake = new FakeSocket();
    const h = handlers();
    await started(fake, h);

    fake.recv(failedA(code, `message for ${code}`));

    expect(h.calls.final).toBeUndefined();
    expect(h.calls.error).toHaveLength(1);
    const err = h.calls.error[0][0] as AmiVoiceError;
    expect(err).toBeInstanceOf(AmiVoiceError);
    expect(err).toMatchObject({ code: normalized, resultCode: code, message: `message for ${code}` });
    expect(h.calls.close).toBeUndefined();
    expect(fake.closed).toBe(false);
  });

  it("a failed utterance with no message gets the default one", async () => {
    const fake = new FakeSocket();
    const h = handlers();
    await started(fake, h);
    fake.recv(`A ${JSON.stringify({ text: "", code: "b", results: [{ text: "" }] })}`);
    expect((h.calls.error[0][0] as AmiVoiceError).message).toBe("AmiVoice error [b]: server-busy");
  });
});

describe("runRealtimeSession — an error response ends the session, once (SPEC §10.3)", () => {
  it("`p <error>`: one error, the session's end, the socket closed — and no later frame is sent", async () => {
    const fake = new FakeSocket();
    const h = handlers();
    const session = await started(fake, h);
    session.feedAudio(new Uint8Array([1, 2]));
    expect(fake.audioFrames()).toBe(1);

    fake.recv("p can't feed audio data to recognizer server");

    expect(h.calls.error).toHaveLength(1);
    expect(h.calls.error[0][0]).toMatchObject({ code: "fatal", message: "can't feed audio data to recognizer server" });
    expect(h.calls.close).toHaveLength(1);
    expect(fake.closed).toBe(true);

    // 50 more frames, each of which AmiVoice would have answered the same way.
    for (let i = 0; i < 50; i++) {
      session.feedAudio(new Uint8Array([1, 2]));
      fake.recv("p can't feed audio data to recognizer server");
    }
    expect(fake.audioFrames()).toBe(1);
    expect(h.calls.error).toHaveLength(1);
    expect(h.calls.close).toHaveLength(1);
  });

  it.each([
    "timeout occurred",
    "timeout occurred while recognizing audio data from client",
    "session timeout occurred",
  ])("an unsolicited `e %s` is published as `timeout`; the close that follows adds nothing", async (text) => {
    const fake = new FakeSocket();
    const h = handlers();
    await started(fake, h);

    fake.recv(`e ${text}`);
    fake.onclose?.(); // a socket that reports the close again, later

    expect(h.calls.error).toHaveLength(1);
    const err = h.calls.error[0][0] as AmiVoiceError;
    expect(err).toMatchObject({ code: "timeout", resultCode: "", message: text, retryable: true });
    expect(h.calls.close).toHaveLength(1);
  });

  it("`p session timeout occurred` is a `timeout` too", async () => {
    const fake = new FakeSocket();
    const h = handlers();
    await started(fake, h);
    fake.recv("p session timeout occurred");
    expect(h.calls.error[0][0]).toMatchObject({ code: "timeout" });
    expect(h.calls.close).toHaveLength(1);
  });

  it("an `s <error>` after the session started ends it as well", async () => {
    const fake = new FakeSocket();
    const h = handlers();
    await started(fake, h);
    fake.recv("s session timeout occurred");
    expect(h.calls.error).toHaveLength(1);
    expect(h.calls.error[0][0]).toMatchObject({ code: "timeout" });
    expect(h.calls.close).toHaveLength(1);
  });

  it("a graceful stop in flight settles when an error response ends the session", async () => {
    const fake = new FakeSocket();
    const h = handlers();
    const session = await started(fake, h, 60_000);
    const stopped = session.stop();
    fake.recv("p can't feed audio data to recognizer server");
    await stopped; // not the 60 s fallback
    expect(h.calls.error).toHaveLength(1);
    expect(h.calls.close).toHaveLength(1);
  });

  it("an `e <error>` answering OUR `e` is an error, and the stop settles (unchanged)", async () => {
    const fake = new FakeSocket();
    const h = handlers();
    const session = await started(fake, h, 60_000);
    const stopped = session.stop();
    fake.recv("e can't finalize");
    await stopped;
    expect(h.calls.error).toHaveLength(1);
    expect(h.calls.error[0][0]).toMatchObject({ code: "fatal", message: "can't finalize" });
    expect(h.calls.close).toHaveLength(1);
  });

  it("an `s` rejection naming a time limit rejects the start as `timeout`", async () => {
    const fake = new FakeSocket();
    const h = handlers();
    const p = runRealtimeSession(fake, "s LSB16K -a-general authorization=KEY", h, 5000);
    fake.onopen?.();
    fake.recv("s session timeout occurred");
    await expect(p).rejects.toMatchObject({ code: "timeout", message: "session timeout occurred" });
  });

  it("any other `s` rejection keeps the neutral code and its text", async () => {
    const fake = new FakeSocket();
    const h = handlers();
    const p = runRealtimeSession(fake, "s LSB16K -a-general authorization=KEY", h, 5000);
    fake.onopen?.();
    fake.recv("s can't verify service authorization");
    await expect(p).rejects.toMatchObject({ code: "unknown", message: "can't verify service authorization" });
  });
});
