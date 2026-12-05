import { describe, it, expect } from "vitest";
import { isJsonValue } from "@wc-bindable/remote";
import { toWellFormed } from "../src/wellFormed";

/**
 * Since `@wc-bindable/remote` 0.13 a string with an unpaired surrogate is not a
 * JsonValue. `toWellFormed` is what keeps the Core's published strings sendable.
 */
describe("toWellFormed", () => {
  it.each([
    ["a lone high surrogate", "a\uD800b", "a\uFFFDb"],
    ["a lone low surrogate", "a\uDC00b", "a\uFFFDb"],
    ["a high surrogate at the end", "end\uD83D", "end\uFFFD"],
    ["a low surrogate at the start", "\uDE00start", "\uFFFDstart"],
    ["a low before a high (not a pair)", "\uDC00\uD800", "\uFFFD\uFFFD"],
    ["two highs before a low (the second pairs)", "\uD800\uD83D\uDE00", "\uFFFD\uD83D\uDE00"],
  ])("replaces %s with U+FFFD", (_label, input, expected) => {
    expect(isJsonValue(input)).toBe(false);
    expect(toWellFormed(input)).toBe(expected);
    expect(isJsonValue(toWellFormed(input))).toBe(true);
  });

  it.each([
    ["ASCII", "hello"],
    ["Japanese", "こんにちは"],
    ["a surrogate pair", "\uD83D\uDE00 \uD842\uDFB7"],
    ["the empty string", ""],
  ])("leaves %s as it is", (_label, input) => {
    expect(toWellFormed(input)).toBe(input);
  });
});
