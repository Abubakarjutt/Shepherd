/**
 * D7 (theme): TUI color themes — pure tests only (A2). No rendering, no live
 * API calls: resolveTheme/handleThemeCommand are pure helpers, and the config
 * validation is exercised through validateConfig directly.
 */
import { test, expect } from "bun:test";
import { resolveTheme, handleThemeCommand, THEME_NAMES, DEFAULT_THEME } from "../src/chat/theme";
import type { ThemePalette } from "../src/chat/theme";
import { ConfigError, validateConfig } from "../src/config";

// ── Palettes ───────────────────────────────────────────────────────────────

test("default palette is exactly the pre-D7 hardcoded colors, role-for-role", () => {
  expect(resolveTheme("default", {})).toEqual({
    accent: "cyan",
    success: "green",
    error: "red",
    warn: "yellow",
    highlight: "magenta",
  });
});

test("colorblind palette swaps only the CVD-confused pair (success, error) and keeps the rest", () => {
  const colorblind = resolveTheme("colorblind", {});
  const fallback = resolveTheme("default", {});
  expect(colorblind.success).toBe("blue");
  expect(colorblind.error).toBe("redBright");
  expect(colorblind.accent).toBe(fallback.accent);
  expect(colorblind.warn).toBe(fallback.warn);
  expect(colorblind.highlight).toBe(fallback.highlight);
});

test("resolveTheme(undefined) resolves the default theme (unset config key = zero visual change)", () => {
  expect(resolveTheme(undefined, {})).toEqual(resolveTheme(DEFAULT_THEME, {}));
  expect(DEFAULT_THEME).toBe("default");
});

test("resolveTheme returns a fresh copy — callers cannot mutate the shared palette", () => {
  const a = resolveTheme("default", {});
  const b = resolveTheme("default", {});
  expect(a).toEqual(b);
  expect(a).not.toBe(b);
});

test("unknown theme name throws loudly (fail-closed defense in depth)", () => {
  expect(() => resolveTheme("solarized" as never, {})).toThrow(/unknown theme "solarized"/);
  expect(() => resolveTheme("solarized" as never, {})).toThrow(/default or colorblind/);
});

// ── NO_COLOR precedence ────────────────────────────────────────────────────

test("NO_COLOR (any non-empty value) yields an all-undefined palette for ANY theme and wins over it", () => {
  const mono: ThemePalette = { accent: undefined, success: undefined, error: undefined, warn: undefined, highlight: undefined };
  for (const name of THEME_NAMES) {
    expect(resolveTheme(name, { NO_COLOR: "1" })).toEqual(mono);
  }
  // Even an arbitrary value counts — the no-color.org convention checks emptiness only.
  expect(resolveTheme("colorblind", { NO_COLOR: "please" })).toEqual(mono);
});

test("NO_COLOR set to the empty string is NOT monochrome — the convention requires a non-empty value", () => {
  expect(resolveTheme("default", { NO_COLOR: "" })).toEqual(resolveTheme("default", {}));
  expect(resolveTheme("colorblind", { NO_COLOR: "" })).toEqual(resolveTheme("colorblind", {}));
});

// ── /theme command logic (pure) ────────────────────────────────────────────

test("/theme with no arg → status naming the current theme", () => {
  const status = handleThemeCommand("", "colorblind");
  expect(status.kind).toBe("status");
  if (status.kind !== "status") throw new Error("unreachable");
  expect(status.note).toContain("theme: colorblind");
  expect(status.note).toContain(".shepherd.yaml");
  const other = handleThemeCommand("", "default");
  if (other.kind !== "status") throw new Error("unreachable");
  expect(other.note).toContain("theme: default");
});

test("/theme <valid name> → switch carrying the parsed name", () => {
  const toBlind = handleThemeCommand("colorblind", "default");
  expect(toBlind.kind).toBe("switch");
  if (toBlind.kind !== "switch") throw new Error("unreachable");
  expect(toBlind.theme).toBe("colorblind");
  expect(toBlind.note).toContain("theme switched to colorblind");
  expect(toBlind.note).toContain("session-local");
  const back = handleThemeCommand("default", "colorblind");
  if (back.kind !== "switch") throw new Error("unreachable");
  expect(back.theme).toBe("default");
});

test("/theme <anything else> → invalid naming the closed set", () => {
  const bad = handleThemeCommand("solarized", "default");
  expect(bad.kind).toBe("invalid");
  if (bad.kind !== "invalid") throw new Error("unreachable");
  expect(bad.note).toContain(`unknown theme "solarized"`);
  expect(bad.note).toContain("default or colorblind");
  // Case is not folded — the closed set is exact.
  expect(handleThemeCommand("Default", "default").kind).toBe("invalid");
});

// ── Config validation (theme: key) ─────────────────────────────────────────

const minimal = { gates: { tests: { command: "bun test" } } };

test("config accepts theme: default and theme: colorblind", () => {
  expect(validateConfig({ ...minimal, theme: "default" }).theme).toBe("default");
  expect(validateConfig({ ...minimal, theme: "colorblind" }).theme).toBe("colorblind");
});

test("config omits theme by absence — no default is materialized", () => {
  expect(validateConfig(minimal).theme).toBeUndefined();
});

test("config rejects unknown theme values and non-strings with ConfigError", () => {
  expect(() => validateConfig({ ...minimal, theme: "solarized" })).toThrow(ConfigError);
  expect(() => validateConfig({ ...minimal, theme: "solarized" })).toThrow(/theme must be "default" or "colorblind"/);
  expect(() => validateConfig({ ...minimal, theme: 1 })).toThrow(ConfigError);
  expect(() => validateConfig({ ...minimal, theme: true })).toThrow(ConfigError);
});

test("config keeps rejecting unknown top-level keys (theme is allowed, typos are not)", () => {
  expect(() => validateConfig({ ...minimal, them: "default" })).toThrow(ConfigError);
  expect(() => validateConfig({ ...minimal, themeX: "default" })).toThrow(ConfigError);
});

test("every THEME_NAMES entry passes config validation — the closed sets cannot drift", () => {
  for (const name of THEME_NAMES) {
    expect(validateConfig({ ...minimal, theme: name }).theme).toBe(name);
  }
});