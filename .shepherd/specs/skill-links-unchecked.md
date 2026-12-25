# skill-links-unchecked: plugin skills work, and unchecked edits are said out loud

Skills from plugins name each other as `plugin:skill` and point to files beside them; Shepherd could follow neither. In chat, "verify before claiming done" is only a line in the prompt.

## Goal

A plugin skill can follow its own links, and a turn that changed code without a passing check says so.

## Requirements

- R1: **Qualified names.** `use_skill` accepts `plugin:name` for a skill from a Claude Code or Codex plugin, also when a skill of yours has the same name.
- R2: **Skill files.** A loaded skill lists the other files in its folder, and `use_skill` reads one by name.
- R3: **Confinement.** Only files inside that folder are read, links resolved, hidden files left out; a project skill folder that leads outside the workspace offers no files.
- R4: **Notice.** A chat turn that edited code through the edit tools, itself or in a subagent, with no test, typecheck or build passing afterwards, ends with a notice. Prose files do not count.
- R5: **Checks.** The usual test runners and the gate test and typecheck commands count as checks, in the foreground or as background jobs.
- R6: Untested code: `src/chat/tui.tsx`.
- R7: Untested code: `src/index.ts`.
- R8: Untested code: `src/tools/index.ts`.

## Out of scope

- Plugin hooks, commands and agents.
- Edits made by shell commands or MCP tools.
- Telling the model about the notice or making it run a check.

## Expected places

- src/chat/skills.ts
- src/chat/unchecked.ts
- src/chat/session.ts
- src/chat/tui.tsx
- src/loop/step.ts
- src/loop/task.ts
- src/tools/index.ts
- src/index.ts
- tests/skill-links-unchecked.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.
- A4: A test shows nothing outside a skill folder can be read.

## Risks

- A check run by a script the list does not know gives a needless notice.
- A passing check that does not cover the edited file silences the notice.