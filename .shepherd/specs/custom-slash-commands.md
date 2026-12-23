# custom-slash-commands: user-defined /name prompt templates from workspace and Claude Code command directories (D1)

Shepherd's skills already let users invoke workflow guides with `/<name>`, but users cannot define their own prompt templates as slash commands. This bundle adds custom slash commands: markdown files discovered from three directories — the Shepherd workspace (`.shepherd/commands/`), the Claude Code project (`.claude/commands/`), and the Claude Code user (`~/.claude/commands/`) — each becoming a `/name args` invocation whose template is rendered with `$ARGUMENTS`/`$1`–`$9` substitution and sent as one user turn. A custom command shadows a same-name skill; built-in TUI commands and MCP prompt commands dispatch ahead of both and are untouched. Discovery is deterministic and never throws, rendering never silently drops user input, and the wiring is interactive-chat-only: print mode, the task runner, and subagents never load commands. Inline `!command` execution and `@file` inclusion are out of scope — such lines stay literal template text.

## Goal

Give `shepherd chat` user-defined slash commands: markdown templates under `.shepherd/commands/`, `.claude/commands/` (project), and `~/.claude/commands/` (user) become `/name args` invocations — rendered with argument substitution, echoed as the typed line, and sent as one user turn riding the attachment queue exactly once. Precedence is deterministic (workspace > Claude Code project > Claude Code user across sources; custom commands over skills on a name collision), discovery never throws, and no user input is ever silently dropped.

## Requirements

- R1: **Discovery — three sources, never throws** (new src/chat/commands.ts). `loadCustomCommands(cwd, homeDir = os.homedir())` scans, in ascending precedence: Claude Code user `<homeDir>/.claude/commands/*.md`, Claude Code project `<cwd>/.claude/commands/*.md`, Shepherd workspace `<cwd>/.shepherd/commands/*.md|.markdown`. A later source replaces an earlier one with the same sanitized name (workspace wins). Each file: frontmatter parsed by the existing parser exported from src/chat/skills.ts; the `name` frontmatter field overrides the filename stem; both pass through the existing name sanitizer (`sanitizeSkillName` — [a-z0-9-], 64-char cap); an empty/whitespace-only body, an unreadable entry, or a missing directory skips that file or source without error. Output is a `CustomCommand[]` sorted by name; `CustomCommand` = `{ name, description, template, path, source }` with `source: "workspace" | "claude-project" | "claude-user"` and description = frontmatter `description` else the first non-empty body line (the existing fallback exported from skills.ts).
- R2: **Rendering — honest substitution, never drops input** (src/chat/commands.ts). `renderCustomCommand(command, args): string` replaces `$ARGUMENTS` (the full trimmed args string) and `$1`–`$9` (the nth whitespace-split token; empty string when absent) in one regex pass. A template with no placeholder and non-empty args gets `\n\n---\nUser request: <args>` appended — user input is never silently dropped. A template with no placeholder and no args renders as-is. Rendering never throws; a placeholder-only template with no args renders the empty string (dispatch reports it honestly).
- R3: **Dispatch — commands before skills** (src/chat/commands.ts, src/chat/tui.tsx). New exported pure resolver `resolveSlashInvocation(text, commands, skills)` carries the existing `/name args` regex: returns `{ kind: "command", command, args }` when a custom command matches the name, else `{ kind: "skill", skill, args }` when a skill matches, else null. The TUI's `/`-prefixed dispatch branch replaces its inline skill regex with the resolver; a command turn renders via renderCustomCommand and rides the attachment queue exactly once (the C3 snapshot-consume pattern); an empty render shows an honest error item and sends no turn (the C9 precedent). On a name collision a custom command shadows a skill. Built-in TUI commands and MCP prompt commands dispatch ahead of this branch and are untouched; sanitized command names never contain underscores, so they cannot collide with `/mcp_` prompt names.
- R4: **Hints + Tab completion** (src/chat/tui.tsx). The slash-hint loop gains a custom-command pass between built-ins and skills (`/<name>` + truncated description, same 48-char truncation and 6-item cap); Tab completion gains the same ordered pass (built-ins → commands → skills → MCP prompts). Gates unchanged: idle only, single-token value starting with `/`, no pending question.
- R5: **Launch wiring — interactive chat only** (src/chat/tui.tsx). launchChat loads commands once beside skills (`loadCustomCommands(options.cwd)` — real home, same discovery as skills) and passes them to ChatApp as an optional `customCommands` prop (empty when absent). cmdChatPrint, the task runner, and subagents never load commands — absent by construction (the C9/C11 precedent). No new config keys, no SessionEvent/persistence changes, no plan-mode allowlist changes, no tool schemas — commands are user-facing templates; the agent never invokes them (no catalog, no use_command tool).
- R6: **Discoverability** (src/chat/tui.tsx). /help gains one line documenting `/<name>` custom commands and their discovery directories; the /skills listing stays skills-only.

## Out of scope

- `!command` inline bash execution — `!`-prefixed lines stay literal template text; no arbitrary shell from dispatch (documented limitation for Claude Code command files).
- `@file` inclusion inside templates — stays literal; C10 @-mentions cover file attachment in ordinary messages.
- Claude Code frontmatter fields beyond `description`/`name` (`model`, `allowed-tools`) — ignored, not enforced.
- A user-global Shepherd command directory (`~/.shepherd/commands`) — skills have no such source; symmetry kept.
- Print mode / task runner / subagent command loading — absent by construction.
- Argument quoting/escaping — whitespace splitting only.
- Dynamic /help listing of discovered commands — one static documentation line.
- An agent-facing command catalog or use_command tool — commands are user-facing.

## Expected places

- `src/chat/commands.ts`
- `src/chat/skills.ts`
- `src/chat/tui.tsx`
- `tests/commands.test.ts`
- `README.md`
- `.shepherd/docs/DESIGN.md`
- `.shepherd/docs/PLAN.md`

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green including new tests/commands.test.ts — discovery (three sources, precedence dedup workspace > claude-project > claude-user, `name` frontmatter override, sanitization, empty-body/unreadable/missing-dir skips, sorted output, isolated homeDir passed explicitly), rendering (`$ARGUMENTS` + `$1`–`$9` substitution, multiple placeholders, no-placeholder + args appends the framed request, no-placeholder + no-args renders as-is, placeholder-only + no args renders empty), resolver (command shadows skill on a same name, multi-word args captured, non-slash/unknown text → null) — pure units on tmpdir fixtures, zero live API calls.
- A3: `bun run src/index.ts docs check` passes.
- A4: README documents custom slash commands (discovery directories, substitution, precedence over skills, chat-only wiring); DESIGN.md and PLAN.md carry the D1 blocks (every docs heading keeps ≥1 non-empty content line; no trailing newlines in docs/spec files).
- A5: Zero live API calls in new tests — tmpdir fixtures only.
- A6: Commands load only in launchChat; print/task-runner/subagent paths never load them; skills.ts changes are export-only (no behavior change); no new config keys; no SessionEvent/persistence/plan-mode-allowlist/tool-schema changes.

## Risks

- Command shadows skill on a name collision — a workspace skill and command sharing a name: the command wins silently. Mitigated: documented precedence, and /skills stays skills-only so the listing never implies otherwise.
- Built-in names shadow commands — a command named `help` or `model` never fires (built-ins dispatch first). Accepted: deterministic, documented limitation.
- `!`/`@` lines in Claude Code command files stay literal — bash blocks do not execute under Shepherd; the model sees the literal lines. Accepted: no arbitrary shell from TUI dispatch; documented.
- Naive placeholder substitution — `$1`/`$ARGUMENTS` inside prose or code fences are replaced too. Accepted: the same naive semantics Claude Code uses.
- Real `~/.claude/commands` discovery — production launches scan the user's home. Mitigated: tests always pass an isolated homeDir (the standing rule).
- Large templates ride whole — user-authored content enters the context as one user turn. Accepted: same as skill invocation.