import { describe, it, expect } from "vitest";
import {
  createDownsampler, createLSB16KEncoder, downsampleTo16k, encodeLSB16K,
} from "../src/audio/pcmEncoder";

/**
 * SPEC §13: the bytes sent MUST match the format declared in `s` — `LSB16K` is
 * 16 000 samples a second. The worklet hands over 128-sample render quanta, and
 * rounding each one on its own sent 16 125 samples a second from a 48 kHz
 * context (43 per chunk instead of 42.67), 15 848 from 44.1 kHz and 15 750 from
 * 96 kHz. The stream encoder carries its position across chunks.
 */

/** Feed `seconds` of audio at `rate` in 128-sample chunks; return the output sample count. */
function streamed(rate: number, seconds: number, chunk = 128): number {
  const down = createDownsampler(rate);
  let remaining = rate * seconds;
  let out = 0;
  while (remaining > 0) {
    const n = Math.min(chunk, remaining);
    out += down(new Float32Array(n)).length;
    remaining -= n;
  }
  return out;
}

describe("createDownsampler — exactly 16 kHz over a stream of chunks", () => {
  it.each([48000, 44100, 96000, 32000, 22050, 88200, 192000])("%i Hz in 128-sample chunks → 16 000 samples a second", (rate) => {
    expect(streamed(rate, 1)).toBe(16000);
    expect(streamed(rate, 10)).toBe(160000);
  });

  it("the chunk size does not matter (128, 1, 441, a whole second)", () => {
    for (const chunk of [128, 1, 441, 44100]) expect(streamed(44100, 2, chunk)).toBe(32000);
  });

  it("per-chunk rounding (the old path) drifts — what the stream encoder replaces", () => {
    const perChunk = (rate: number): number => {
      let out = 0;
      for (let left = rate; left > 0; left -= 128) out += downsampleTo16k(new Float32Array(Math.min(128, left)), rate).length;
      return out;
    };
    expect(perChunk(48000)).toBe(16125);
    expect(perChunk(96000)).toBe(15750);
    expect(perChunk(44100)).not.toBe(16000);
  });

  it("16 kHz input passes through unchanged (the same array)", () => {
    const down = createDownsampler(16000);
    const input = new Float32Array([0.1, 0.2, 0.3]);
    expect(down(input)).toBe(input);
  });

  it("averages each window, completing one that spans two chunks", () => {
    const down = createDownsampler(48000); // 3 input samples per output sample
    expect([...down(new Float32Array([0.3, 0.6, 0.9, 1, 1]))]).toEqual([expect.closeTo(0.6, 6)]);
    // The window left open ([1, 1]) is completed by the next chunk's first sample.
    const next = down(new Float32Array([-0.5, 0, 0, 0]));
    expect(next).toHaveLength(2);
    expect(next[0]).toBeCloseTo(0.5, 6);
    expect(next[1]).toBeCloseTo(0, 6);
  });

  it("a constant signal stays constant at a non-integer ratio", () => {
    const down = createDownsampler(44100);
    for (let i = 0; i < 50; i++) {
      for (const v of down(new Float32Array(128).fill(0.25))) expect(v).toBeCloseTo(0.25, 6);
    }
  });

  it("a chunk can yield nothing while its window is still open", () => {
    const down = createDownsampler(192000); // 12 input samples per output sample
    expect(down(new Float32Array(5))).toHaveLength(0);
    expect(down(new Float32Array(5))).toHaveLength(0);
    expect(down(new Float32Array(5))).toHaveLength(1);
  });

  it("refuses to upsample, at creation (not once per frame)", () => {
    expect(() => createDownsampler(8000)).toThrow(/cannot upsample 8000Hz/);
    expect(() => createDownsampler(Number.NaN)).toThrow();
    expect(() => createLSB16KEncoder(8000)).toThrow(/cannot upsample/);
  });

  it("stays exact over a longer stream (10 minutes at 44.1 kHz)", () => {
    const down = createDownsampler(44100);
    let out = 0;
    const second = new Float32Array(44100);
    for (let s = 0; s < 600; s++) out += down(second).length;
    expect(out).toBe(600 * 16000);
  });
});

describe("createLSB16KEncoder — LSB16K bytes for a stream", () => {
  it("encodes little-endian 16-bit PCM, two bytes per 16 kHz sample", () => {
    const encode = createLSB16KEncoder(16000);
    expect([...encode(new Float32Array([1, -1, 0]))]).toEqual([0xff, 0x7f, 0x00, 0x80, 0x00, 0x00]);
  });

  it("one second of 48 kHz audio in render quanta is exactly 32 000 bytes", () => {
    const encode = createLSB16KEncoder(48000);
    let bytes = 0;
    for (let i = 0; i < 375; i++) bytes += encode(new Float32Array(128)).length;
    expect(bytes).toBe(32000);
  });

  it("matches the one-buffer encoder for a single whole buffer", () => {
    const input = new Float32Array(480).map((_, i) => Math.sin(i / 10));
    expect([...createLSB16KEncoder(48000)(input)]).toEqual([...encodeLSB16K(input, 48000)]);
  });
});
