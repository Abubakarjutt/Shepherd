# external-skills: load Codex and Claude Code plugin skills

Shepherd read only ~/.claude/skills, so skills that arrive with Codex or with a Claude Code plugin were missing.

## Goal

Skills the user has switched on in either tool are available in Shepherd.

## Requirements

- R1: **Claude plugins.** Skills of plugins enabled in `~/.claude/settings.json` are loaded from their install folder.
- R2: **Codex.** Skills in `~/.codex/skills` and `.system`, and of plugins enabled in `~/.codex/config.toml` (newest cached version), are loaded.
- R3: **No takeover.** These never replace a built-in, user, project or workspace skill of the same name.

## Out of scope

- Disabled or merely downloadable skills.
- Plugin commands, agents, hooks and MCP servers.
- Skills bundled inside the Claude Code program.

## Expected places

- src/chat/skills.ts
- tests/external-skills.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- A skill written for another tool may name tools Shepherd does not have.
- Each skill adds a line to every request.