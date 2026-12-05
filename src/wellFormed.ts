/**
 * Pairs and lone surrogates, in UTF-16 code units. A pair matches as two units
 * and is kept; a lone one matches as one unit and is replaced.
 */
const SURROGATES = /[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g;

/**
 * `text` with every unpaired surrogate replaced by U+FFFD, as
 * `String.prototype.toWellFormed` (ES2024, past this package's ES2020 target)
 * does. No lookbehind, so the in-page Core parses on every browser.
 *
 * Since `@wc-bindable/remote` 0.13 a string holding an unpaired surrogate is not
 * a `JsonValue`: the shell drops an `update` that contains one anywhere and
 * leaves the property out of `sync`. The strings the Core publishes come from a
 * provider — a JSON `\uD800` escape from AmiVoice, anything from a custom one —
 * so they pass through here: one such character in `segments` would otherwise
 * stop every later `segments` / `speakers` / `transcript` update until
 * `reset()` (SPEC §8, §17).
 */
export function toWellFormed(text: string): string {
  return text.replace(SURROGATES, (match) => (match.length === 2 ? match : "\uFFFD"));
}
