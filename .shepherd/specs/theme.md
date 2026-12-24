# theme: TUI color themes (D7)

Shepherd's interactive TUI renders with semantic ANSI colors hardcoded at each site (cyan accent, green success, red error, yellow warn, magenta plan-mode highlight) — the design comment promises "semantic ANSI colors only, never a forced background," but the palette itself is not a concept: it cannot be changed, and terminals that want monochrome (NO_COLOR) or color-vision-deficient users have no alternative to the green/red pair. This bundle adds TUI themes: a closed-set `theme:` config key and a `/theme` slash command, with named palettes mapping five semantic roles (accent, success, error, warn, highlight) to ANSI color names. The default palette is exactly today's colors — zero visual change for existing users — and a colorblind palette swaps the one CVD-confused pair (green success ↔ red error) for a blue/bright-red pair. `NO_COLOR` renders the TUI monochrome regardless of theme. Themes are display-only: they touch the TUI render path and nothing else — sessions, the Provider seam, print mode, and the task runner are untouched (they render no colors).

## Goal

Add named color themes to the interactive TUI: a `theme:` config key (closed set: `default`, `colorblind`) and a `/theme` command (status + session-local switch), with palettes mapping semantic roles to semantic ANSI color names and `NO_COLOR` monochrome support. The default palette preserves today's exact colors (no visual change when `theme:` is unset). Display-only — src/chat/session.ts, src/providers/*, print mode, and the task runner are unchanged (they render no colors); src/index.ts carries only the one-line launch wiring that passes `config.theme` to the TUI.

## Requirements

- R1: **Theme model** (NEW src/chat/theme.ts). `ThemeRole = "accent" | "success" | "error" | "warn" | "highlight"`; `ThemePalette = Record<ThemeRole, string | undefined>` (undefined = monochrome). `ThemeName` derives from `ShepherdConfig["theme"]` (the closed set lives in src/types.ts — one source of truth, no drift). `THEME_NAMES` + `DEFAULT_THEME = "default"`. Palettes: `default` = accent cyan, success green, error red, warn yellow, highlight magenta (EXACTLY today's hardcoded colors); `colorblind` = accent cyan, success blue, error redBright, warn yellow, highlight magenta (swaps the one CVD-confused pair — green/red — for blue/bright-red; ANSI-16 best effort, documented). `resolveTheme(name?: ThemeName, env?: NodeJS.ProcessEnv): ThemePalette` — `NO_COLOR` (no-color.org convention: any NON-EMPTY value) wins over any theme and returns an all-undefined palette; unknown names throw loudly (fail-closed defense in depth — config validation and /theme dispatch validate upstream).
- R2: **Config key `theme`** (src/types.ts, src/config/index.ts). `ShepherdConfig.theme?: "default" | "colorblind"` with a doc comment (what each theme means, session-local /theme switching, NO_COLOR). Config validation: `"theme"` joins TOP_LEVEL_KEYS; a non-string or unknown value throws ConfigError (`theme must be "default" or "colorblind"` — typos fail loudly, the enforcement precedent); unset stays undefined (= default semantics — resolveTheme(undefined) resolves the default palette). No default is materialized into the config object.
- R3: **TUI wiring** (src/chat/tui.tsx). `ChatLaunchOptions.theme?` + `ChatAppProps.theme?` (from config); ChatApp holds `themeName` state (initialized from the prop, DEFAULT_THEME when unset) and resolves the palette per render (`resolveTheme(themeName, process.env)` — pure, cheap). EVERY color site becomes a palette lookup: the 14 `color="..."` literals and the 4 dynamic sites (plan-mode prompt, todo-row status, mode indicator) map to their roles; `meterColor` returns a semantic role (success/warn/error) instead of color names so the meter follows the theme. `/theme` command beside `/mode`: no argument → status note (current theme + how to switch + how to persist); valid name → session-local switch + note stating persistence is via config; invalid name → honest note naming the closed set. BUILTIN_HINTS gains `/theme` (Tab completion derives automatically); HELP_TEXT gains the two `/theme` lines.
- R4: **Command logic — pure** (src/chat/theme.ts). `handleThemeCommand(arg: string, current: ThemeName): ThemeCommandResult` — `{ kind: "status"; note }`, `{ kind: "switch"; theme; note }` (note states session-local + config persistence), or `{ kind: "invalid"; note }` (names the closed set). The TUI dispatch applies `kind: "switch"` to state and appends the note — all branch logic is testable without rendering.
- R5: **Launch wiring** (src/index.ts). cmdChat passes `...(config.theme !== undefined ? { theme: config.theme } : {})` to launchChat with an honest comment (D7: the theme reaches the TUI; print mode and the task runner pass none — they render no colors). This registration is the ONLY edit in src/index.ts.
- R6: **Docs** (README.md, .shepherd/docs/DESIGN.md, .shepherd/docs/PLAN.md). README gains the `theme:` config key (what/semantics/limitations), the `/theme` command in the slash-command list, and NO_COLOR. DESIGN.md gains the D7 architecture block + risk items. PLAN.md gains the D7 phase + completion criterion.

## Out of scope

- Light/dark BACKGROUND themes — the TUI never forces a background (the standing design: the UI adapts to the user's terminal theme); themes are foreground role palettes only.
- Truecolor / hex palettes — semantic ANSI color names only (the standing design comment).
- User-defined custom themes — the closed set is `default` + `colorblind`; config-declared palettes are not a thing in v1.
- Theme persistence from `/theme` — switching is session-local; the config key is the persistence mechanism (no new state file).
- Theme hot-reload — a running session does not re-read config mid-session (restart or /theme to switch).
- Colors outside the TUI — print mode, the task runner, gate output, and CLI logs render no colors and are unchanged; src/chat/session.ts and src/providers/* never see a theme.
- SessionEvent types, permissions, plan-mode internals, tool schemas — none change (themes are a render-path concern).
- Per-surface or per-message themes — one palette per session, switched only via /theme.

## Expected places

- src/types.ts
- src/config/index.ts
- src/chat/theme.ts (NEW)
- src/chat/tui.tsx
- src/index.ts
- tests/theme.test.ts (NEW)
- README.md
- .shepherd/docs/DESIGN.md
- .shepherd/docs/PLAN.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green including theme tests (NEW tests/theme.test.ts — pure helpers, no rendering, no live API calls): the default palette equals today's exact colors role-for-role; the colorblind palette swaps success→blue and error→redBright and keeps the rest; `resolveTheme(undefined)` resolves default; an unknown name throws; `NO_COLOR` (non-empty) yields an all-undefined palette for ANY theme name and wins over the theme; `NO_COLOR=""` is NOT monochrome; `handleThemeCommand` covers all three branches (status note names the current theme, switch returns the parsed name, invalid names the closed set); config validation accepts `theme: default|colorblind`, rejects an unknown value with ConfigError, keeps rejecting unknown top-level keys.
- A3: `bun run src/index.ts docs check` passes.
- A4: README documents `theme:` (what/semantics/limitations incl. session-local switching + NO_COLOR) and the `/theme` command; DESIGN.md and PLAN.md carry the D7 blocks (every docs heading keeps ≥1 non-empty content line; no trailing newlines in docs/spec files).
- A5: Defaults unchanged — no `theme:` key means the default palette, which equals today's colors exactly (zero visual change); src/chat/session.ts, src/providers/*, print mode, and the task runner are UNCHANGED (themes are display-only; those surfaces render no colors); src/index.ts carries only the launch-wiring line.
- A6: Trust and semantics documented honestly: `/theme` switching is session-local (the config key persists); `NO_COLOR` wins over any theme; the colorblind palette is an ANSI-16 best effort (blue/bright-red replacing the CVD-confused green/red pair), not a medical-grade palette; the TUI never forces a background.

## Risks

- ANSI-16 approximation: the colorblind palette is a best effort within 16 colors — bright red can still read as orange-ish on some terminals; documented as such, with the CVD-confused pair (green/red) fixed deterministically.
- Closed-set duplication: the theme union lives in src/types.ts (canonical) while config validation spells the literals (the enforcement precedent) — drift risk mitigated by tests pinning both surfaces to the same names.
- Session-local confusion: users may expect /theme to persist; the switch note and README both state that the config key is the persistence mechanism.
- NO_COLOR precedence surprise: a user with both `theme:` and `NO_COLOR` set gets monochrome — intentional (the accessibility standard wins), documented.
- Palette drift at new color sites: future TUI colors must go through the palette, not new literals — the design comment in tui.tsx says so; the default palette makes the mapping reviewable.