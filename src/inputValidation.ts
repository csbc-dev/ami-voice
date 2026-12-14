import { AmiVoiceError } from "./errorCodes.js";
import type { RecognitionOptions } from "./types.js";

/**
 * Validation of the recognition inputs (SPEC §7.2).
 *
 * The inputs are client-writable, and each one is written into the realtime
 * `s` command (`s <audio_format> <grammar_file_names> <key>=<value> …`, values
 * holding a space in double quotes) or the HTTP `d` parameter. AmiVoice
 * documents no escape for a double quote inside a value, so a value that holds
 * one closes its own quoting, and whatever follows is read as further
 * parameters: `profileId = 'x" segmenterProperties="useDiarizer=1'` adds a
 * parameter that is not among the eight inputs. A space or `=` in the two
 * positional tokens does the same (`engine = "-a-general noInputTimeout=1"`).
 * An operator who authorizes `engine` by comparing it to an allow-list is not
 * protected from the free-text inputs.
 *
 * So the Core refuses such a value when it is written, and the command builder
 * refuses it again when it builds (a custom Core or a direct caller of the
 * provider). The error names the input and the problem, never the value.
 */

/** C0 control characters and DEL: a line break ends the command, the rest is noise. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function invalid(name: string, problem: string): never {
  throw new AmiVoiceError("^", `invalid ${name}: ${problem}`);
}

/** What `typeof` does not tell apart. */
function typeOf(v: unknown): string {
  return v === null ? "null" : Array.isArray(v) ? "an array" : typeof v;
}

/**
 * A positional `s` token (`engine` → `grammar_file_names`, `codec` →
 * `audio_format`): a non-empty string without whitespace, `=`, a double quote
 * or a control character. The single space is the delimiter between the
 * parameters of `s`, and a token holding `=` reads as a `<key>=<value>` pair.
 */
export function checkToken(name: string, v: unknown): string {
  if (typeof v !== "string") invalid(name, `expected a string, got ${typeOf(v)}`);
  if (v === "") invalid(name, "is empty");
  if (/\s/.test(v) || CONTROL_CHARS.test(v)) invalid(name, "holds whitespace or a control character");
  if (v.includes('"')) invalid(name, "holds a double quote");
  if (v.includes("=")) invalid(name, "holds \"=\"");
  return v;
}

/**
 * A free-text value (`profileId`, `profileWords`, `segmenterProperties`): a
 * string without a double quote or a control character. Spaces and `=` are
 * part of real values (`profileWords="AMI あみ|AmiVoice あみぼいす"`,
 * `segmenterProperties="useDiarizer=1"`); the builder quotes them.
 */
export function checkText(name: string, v: unknown): string {
  if (typeof v !== "string") invalid(name, `expected a string, got ${typeOf(v)}`);
  if (CONTROL_CHARS.test(v)) invalid(name, "holds a control character (a line break, a tab, …)");
  if (v.includes('"')) invalid(name, "holds a double quote");
  return v;
}

/** A boolean input (`keepFillerToken`, `noLog`). `"false"` is not `false`. */
export function checkFlag(name: string, v: unknown): boolean {
  if (typeof v !== "boolean") invalid(name, `expected a boolean, got ${typeOf(v)}`);
  return v;
}

/** `resultUpdatedInterval`: milliseconds, a non-negative integer. */
export function checkInterval(name: string, v: unknown): number {
  if (typeof v !== "number") invalid(name, `expected a number, got ${typeOf(v)}`);
  if (!Number.isSafeInteger(v) || v < 0) invalid(name, "expected a non-negative integer (milliseconds)");
  return v;
}

/**
 * Check a whole `RecognitionOptions` before it is written into a request.
 * Absent optional members are fine; a present one follows the rule of its
 * input. Throws an `AmiVoiceError` (`invalid-param`).
 */
export function checkRecognitionOptions(options: RecognitionOptions): void {
  checkToken("engine", options.engine);
  checkToken("codec", options.codec);
  if (options.profileId !== undefined) checkText("profileId", options.profileId);
  if (options.profileWords !== undefined) checkText("profileWords", options.profileWords);
  if (options.segmenterProperties !== undefined) checkText("segmenterProperties", options.segmenterProperties);
  if (options.keepFillerToken !== undefined) checkFlag("keepFillerToken", options.keepFillerToken);
  if (options.noLog !== undefined) checkFlag("noLog", options.noLog);
  if (options.resultUpdatedInterval !== undefined) checkInterval("resultUpdatedInterval", options.resultUpdatedInterval);
}
