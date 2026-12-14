import { raiseError } from "../raiseError.js";

/**
 * Pure audio-framing helpers for the browser data plane (docs/adr/0005).
 * No DOM dependency — safe to unit-test directly.
 */

/**
 * Codecs the browser data plane can actually encode. v1 ships only `LSB16K`
 * (16 kHz signed PCM, little-endian); `8K` / `MULAW` / `ALAW` await a telephony
 * requirement (docs/adr/0005, implementation-notes Q9). `codec` is a Core
 * decision, but the Shell physically produces the bytes — so it MUST reject a
 * `codec` it cannot encode rather than silently stream `LSB16K` under a
 * different label (SPEC §13).
 */
export const SHELL_SUPPORTED_CODECS: readonly string[] = ["LSB16K"];

/**
 * Default streaming codec (16 kHz signed little-endian PCM). Single source of
 * truth for both the Core input default and the Shell's `start()` codec guard,
 * so they cannot drift.
 */
export const DEFAULT_CODEC = "LSB16K";

/** Whether the Shell's encoder can produce `codec` (case-insensitive — AmiVoice ids are). */
export function canEncodeCodec(codec: string): boolean {
  return SHELL_SUPPORTED_CODECS.includes(codec.toUpperCase());
}

/** Clamp Float32 samples [-1, 1] to signed 16-bit PCM. */
export function floatTo16BitPCM(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

/**
 * Downsample ONE buffer by simple block averaging. AmiVoice realtime engines
 * run at 16 kHz; browsers typically capture at 44.1/48 kHz, so this is the
 * common path. Upsampling is not supported (we never want to fabricate samples).
 *
 * The output length is rounded for this buffer alone. For a stream cut into
 * chunks use `createDownsampler`: rounding every 128-sample render quantum on
 * its own drifts (48 kHz: 43 samples per chunk instead of 42.67, i.e. 16 125
 * samples a second sent as 16 000).
 */
export function downsampleTo16k(
  input: Float32Array,
  inputSampleRate: number,
  targetRate = 16000,
): Float32Array {
  if (inputSampleRate === targetRate) return input;
  if (inputSampleRate < targetRate) {
    raiseError(`cannot upsample ${inputSampleRate}Hz to ${targetRate}Hz; capture at >= ${targetRate}Hz`);
  }
  const ratio = inputSampleRate / targetRate;
  const newLength = Math.round(input.length / ratio);
  const out = new Float32Array(newLength);
  for (let i = 0; i < newLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += input[j];
      count++;
    }
    out[i] = count > 0 ? sum / count : 0;
  }
  return out;
}

/**
 * A downsampler for a STREAM of chunks: the same block averaging as
 * `downsampleTo16k`, with the position carried from one chunk to the next, so
 * the output rate is exactly `targetRate` over the stream (SPEC §13: the bytes
 * sent MUST match the format declared in `s`). An averaging window that spans
 * two chunks is completed by the second one.
 *
 * Per-chunk rounding sent 16 125 samples a second from a 48 kHz context
 * (+0.78 %), 15 848 from 44.1 kHz (−0.95 %) and 15 750 from 96 kHz (−1.56 %),
 * all declared as 16 kHz — AmiVoice's `starttime` / `endtime` drifted by the
 * same share (about 28 s an hour at 48 kHz).
 *
 * Throws at once when `inputSampleRate` is below `targetRate` (no upsampling).
 */
export function createDownsampler(
  inputSampleRate: number,
  targetRate = 16000,
): (input: Float32Array) => Float32Array {
  if (inputSampleRate === targetRate) return (input) => input;
  if (!(inputSampleRate > targetRate)) {
    raiseError(`cannot upsample ${inputSampleRate}Hz to ${targetRate}Hz; capture at >= ${targetRate}Hz`);
  }
  const ratio = inputSampleRate / targetRate;
  // Totals over the stream. Output sample `k` averages the input samples up to
  // position `(k + 1) * ratio`; a product, not a running sum, so no rounding
  // error accumulates (exact well past 24 h of audio).
  let consumed = 0;
  let emitted = 0;
  let sum = 0;
  let count = 0;
  return (input) => {
    const out = new Float32Array(Math.ceil((input.length + count) / ratio) + 1);
    let n = 0;
    for (let j = 0; j < input.length; j++) {
      sum += input[j];
      count++;
      consumed++;
      if (consumed >= (emitted + 1) * ratio) {
        out[n++] = sum / count;
        emitted++;
        sum = 0;
        count = 0;
      }
    }
    return out.subarray(0, n);
  };
}

/** Signed 16-bit PCM as little-endian bytes, whatever the host's byte order. */
function toLittleEndianBytes(pcm: Int16Array): Uint8Array {
  const buffer = new ArrayBuffer(pcm.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < pcm.length; i++) {
    view.setInt16(i * 2, pcm[i], /* littleEndian */ true);
  }
  return new Uint8Array(buffer);
}

/**
 * An `LSB16K` encoder for a STREAM of mic chunks (`createDownsampler` + 16-bit
 * little-endian PCM). One per capture: it carries the resampling position.
 * A chunk can encode to zero bytes (a window still open at a high input rate).
 */
export function createLSB16KEncoder(inputSampleRate: number): (input: Float32Array) => Uint8Array {
  const downsample = createDownsampler(inputSampleRate);
  return (input) => toLittleEndianBytes(floatTo16BitPCM(downsample(input)));
}

/**
 * Encode ONE buffer of mic samples to little-endian 16-bit PCM bytes (AmiVoice
 * `LSB16K`). Writes explicitly little-endian via `DataView` so the result is
 * byte-order stable regardless of host endianness. For a stream of chunks use
 * `createLSB16KEncoder` (see `downsampleTo16k`).
 */
export function encodeLSB16K(input: Float32Array, inputSampleRate: number): Uint8Array {
  return toLittleEndianBytes(floatTo16BitPCM(downsampleTo16k(input, inputSampleRate)));
}

/** Root-mean-square level of a frame, for a mic meter (0..1-ish). */
export function frameLevel(frame: Float32Array): number {
  if (frame.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
  return Math.sqrt(sum / frame.length);
}
