# docs-audit-fixes: make the code keep the promises the documents make

A whole-repo audit against README.md, docs/design.md and the specs found paths where the gate could pass, or a permission rail could be crossed, contrary to what those documents promise, plus stale documentation.

## Goal

Close the code gaps where the documented behaviour is unambiguous, and correct or mark the documentation where the code is right or a feature was never built.

## Requirements

- R1: **Permission rails** hold for every command in a chained line; safe-list commands lose auto-approval when an argument writes or executes; tool calls never write the grant store, override store or git internals, and editing the config asks.
- R2: **No false pass**: overrides are read before checkout code runs and honor only listed approvers; tracked files are secret-scanned; committed coverage reports are ignored and table output is read from the lines column; code files never classify as docs; anti-gaming covers renames, package scripts and new workflows; the diff parser keeps every added line; a truncated AI review routes to a human; the fix loop uses the run's sandbox; a task run counts mandated-stage failures.
- R3: **Integrations**: LSP uses Content-Length framing; the Anthropic base URL applies; dangling symlinks cannot escape the workspace; web_fetch blocks further private forms; a PreToolUse rewrite applies without a decision; plugins cannot take built-in tool names.
- R4: **Chat**: every tool_use keeps a result; Esc stops auto-continue; steering expands mentions; /model carries the context window.
- R5: **Documents** state what is built and what is not.

## Out of scope

- Sensitive-area routing, loading config from the base ref, committing fix-loop edits, overrides in CI, SQLite storage.
- Conflicts between specs that need a product decision: empty assistant messages (turn-self-heal R1/R2) and mention expansion in command templates.

## Expected places

- README.md
- docs/design.md
- docs/design.md
- README.md
- src/chat/session.ts
- src/chat/taskRunner.ts
- src/chat/tui.tsx
- src/docs/enforce.ts
- src/gates/diff.ts
- src/gates/proveTest.ts
- src/gates/selection.ts
- src/gates/stages/aireview.ts
- src/gates/stages/coverage.ts
- src/gates/stages/security.ts
- src/hooks/tools.ts
- src/index.ts
- src/loop/fixLoop.ts
- src/loop/step.ts
- src/lsp/client.ts
- src/permissions/policy.ts
- src/plugins/index.ts
- src/providers/anthropic.ts
- src/tools/index.ts
- src/tools/webFetch.ts
- tests/audit-permissions.test.ts
- tests/coverage.test.ts
- tests/lsp.test.ts
- tests/step.test.ts

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green, including tests/audit-permissions.test.ts.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- Stricter rails: some chained or flagged commands that were auto-approved now ask, or are denied unattended.
- Stricter gate: tracked build output is now secret-scanned, and large diffs route to a human.