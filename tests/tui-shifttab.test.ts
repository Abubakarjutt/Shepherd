/**
 * Shift+Tab encoding robustness — terminals disagree on the bytes for
 * Shift+Tab: xterm sends '\x1b[Z' (ink parses it as tab+shift), but SS3-mode
 * terminals send '\x1bOZ' and modifyOtherKeys terminals send '\x1b[9;2~',
 * which ink parses to a NAMELESS key that ChatApp silently ignores — the
 * "nothing happens when I press Shift+Tab" symptom. normalizeShiftTab
 * rewrites both to the canonical encoding, and patchShiftTabEncoding applies
 * it to a stdin stream's read() so ink's parser never sees the raw forms.
 */
import { describe, expect, test } from "bun:test";
import { normalizeShiftTab, patchShiftTabEncoding } from "../src/chat/tui";

const SS3 = "\u001bOZ";
const MODIFY_OTHER_KEYS = "\u001b[9;2~";
const CANONICAL = "\u001b[Z";

describe("normalizeShiftTab", () => {
  test("SS3 shift+tab becomes the canonical xterm encoding", () => {
    expect(normalizeShiftTab(SS3)).toBe(CANONICAL);
  });

  test("modifyOtherKeys shift+tab becomes the canonical xterm encoding", () => {
    expect(normalizeShiftTab(MODIFY_OTHER_KEYS)).toBe(CANONICAL);
  });

  test("canonical encoding passes through untouched", () => {
    expect(normalizeShiftTab(CANONICAL)).toBe(CANONICAL);
  });

  test("rewrites every occurrence in a coalesced chunk", () => {
    expect(normalizeShiftTab(`${SS3}${MODIFY_OTHER_KEYS}`)).toBe(`${CANONICAL}${CANONICAL}`);
    expect(normalizeShiftTab(`a${SS3}b${MODIFY_OTHER_KEYS}c`)).toBe(`a${CANONICAL}b${CANONICAL}c`);
  });

  test("other escape sequences pass through — F1 and kitty are NOT touched", () => {
    expect(normalizeShiftTab("\u001bOP")).toBe("\u001bOP"); // F1 — must NOT be rewritten
    expect(normalizeShiftTab("\u001b[9;2u")).toBe("\u001b[9;2u"); // kitty — ink already parses it correctly
    expect(normalizeShiftTab("\u001b[Z")).toBe("\u001b[Z");
  });

  test("plain text and typed commands are never rewritten", () => {
    expect(normalizeShiftTab("OZ")).toBe("OZ"); // bare "OZ" text must survive
    expect(normalizeShiftTab("[9;2~")).toBe("[9;2~"); // bare text without ESC must survive
    expect(normalizeShiftTab("/permissions\r")).toBe("/permissions\r");
    expect(normalizeShiftTab("hello world")).toBe("hello world");
  });
});

describe("patchShiftTabEncoding", () => {
  test("read() returns canonical shift+tab bytes for every encoding", () => {
    const chunks: Array<string | null> = [SS3, MODIFY_OTHER_KEYS, CANONICAL, "abc", null];
    let i = 0;
    const stream = { read: () => (i < chunks.length ? chunks[i++] : null) };
    patchShiftTabEncoding(stream as unknown as NodeJS.ReadableStream);
    expect(stream.read()).toBe(CANONICAL);
    expect(stream.read()).toBe(CANONICAL);
    expect(stream.read()).toBe(CANONICAL);
    expect(stream.read()).toBe("abc");
    expect(stream.read()).toBe(null);
  });

  test("idempotent — a second patch leaves the same wrapper in place", () => {
    let realCalls = 0;
    const stream = {
      read: () => {
        realCalls += 1;
        return SS3;
      },
    };
    patchShiftTabEncoding(stream as unknown as NodeJS.ReadableStream);
    const afterFirst = stream.read;
    patchShiftTabEncoding(stream as unknown as NodeJS.ReadableStream);
    expect(stream.read).toBe(afterFirst); // marker stopped the second wrap
    stream.read();
    expect(realCalls).toBe(1); // the original read ran exactly once
    expect(stream.read()).toBe(CANONICAL);
  });

  test("non-string chunks pass through untouched", () => {
    const buf = Buffer.from("raw bytes");
    const stream = { read: () => buf };
    patchShiftTabEncoding(stream as unknown as NodeJS.ReadableStream);
    expect(stream.read()).toBe(buf);
  });
});