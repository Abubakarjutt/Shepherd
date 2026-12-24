/**
 * D7 (theme): TUI color themes — named palettes mapping semantic roles to
 * semantic ANSI color names.
 *
 * Design: the standing tui.tsx contract holds — semantic ANSI colors only,
 * never a forced background (the UI adapts to the user's terminal theme).
 * A theme is a Record<ThemeRole, color-name>; undefined means monochrome.
 *
 * - `default` is EXACTLY the colors the TUI hardcoded before D7 (cyan accent,
 *   green success, red error, yellow warn, magenta highlight), so an unset
 *   `theme:` config key means zero visual change.
 * - `colorblind` swaps the one CVD-confused pair (green success ↔ red error)
 *   for blue / bright-red — an ANSI-16 best effort, documented as such.
 * - `NO_COLOR` (no-color.org: any NON-EMPTY value) wins over any theme and
 *   renders the TUI monochrome.
 *
 * Display-only: this module never touches sessions, the Provider seam, print
 * mode, or the task runner — they render no colors.
 */

import type { ShepherdConfig } from "../types";

/** The five semantic color roles every TUI render site maps onto. */
export type ThemeRole = "accent" | "success" | "error" | "warn" | "highlight";

/** One theme: role → ANSI color name. `undefined` = monochrome (NO_COLOR). */
export type ThemePalette = Record<ThemeRole, string | undefined>;

/** The closed set lives in src/types.ts (ShepherdConfig["theme"]) — one
 *  source of truth, so config validation and the TUI can never drift. */
export type ThemeName = NonNullable<ShepherdConfig["theme"]>;

/** Every valid theme name, in config-documentation order. */
export const THEME_NAMES: readonly ThemeName[] = ["default", "colorblind"];

export const DEFAULT_THEME: ThemeName = "default";

const PALETTES: Record<ThemeName, Record<ThemeRole, string>> = {
  default: { accent: "cyan", success: "green", error: "red", warn: "yellow", highlight: "magenta" },
  colorblind: { accent: "cyan", success: "blue", error: "redBright", warn: "yellow", highlight: "magenta" },
};

const MONOCHROME: ThemePalette = { accent: undefined, success: undefined, error: undefined, warn: undefined, highlight: undefined };

/**
 * Resolve a theme name to its palette. `NO_COLOR` (any non-empty value — the
 * no-color.org convention) wins over the theme and yields an all-undefined
 * palette. An unset name resolves DEFAULT_THEME. Unknown names throw loudly
 * (fail-closed defense in depth — config validation and the /theme dispatch
 * validate upstream, so this guard is for programmatically built inputs).
 */
export function resolveTheme(name?: ThemeName, env: NodeJS.ProcessEnv = process.env): ThemePalette {
  const noColor = env["NO_COLOR"];
  if (noColor !== undefined && noColor !== "") return MONOCHROME;
  const theme = name ?? DEFAULT_THEME;
  const palette = PALETTES[theme];
  if (palette === undefined) {
    throw new Error(`unknown theme "${theme}" — expected ${THEME_NAMES.join(" or ")}`);
  }
  return { ...palette };
}

/** The three /theme outcomes: status, a validated switch, or an honest rejection. */
export type ThemeCommandResult =
  | { kind: "status"; note: string }
  | { kind: "switch"; theme: ThemeName; note: string }
  | { kind: "invalid"; note: string };

/**
 * Pure /theme command logic (the TUI dispatch applies a "switch" to React
 * state and appends the note — all branch logic is testable without
 * rendering). No argument → status; a valid name → session-local switch
 * (the note states that persistence is via the config key); anything else →
 * an honest rejection naming the closed set.
 */
export function handleThemeCommand(arg: string, current: ThemeName): ThemeCommandResult {
  if (arg === "") {
    return {
      kind: "status",
      note: `theme: ${current} — /theme ${THEME_NAMES.join("|")} switches for this session (session-local — persist with theme: in .shepherd.yaml)`,
    };
  }
  const found = THEME_NAMES.find((name) => name === arg);
  if (found === undefined) {
    return { kind: "invalid", note: `unknown theme "${arg}" — expected ${THEME_NAMES.join(" or ")}` };
  }
  return {
    kind: "switch",
    theme: found,
    note: `theme switched to ${found} (session-local — persist with theme: in .shepherd.yaml)`,
  };
}