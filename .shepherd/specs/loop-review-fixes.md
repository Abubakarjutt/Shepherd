# loop-review-fixes — saved output cannot be redirected, and the other review findings

## Goal

Fix what a review of the harness loop bundles found, the security hole first: a repository that ships a symlink where tool output is saved could make Shepherd delete and overwrite files outside the workspace.

## Requirements

- R1: Symlink — long output is saved only when `.shepherd` and `.shepherd/tool-output` are real directories; no file there is written through a link or overwritten.
- R2: Same output — saving the same output twice gives the same file name, so a repeated call is still recognised.
- R3: Read back — long output is saved in plan mode too, and a line too long for one read is wrapped in the saved file.
- R4: Retries — an Anthropic server error reported inside a stream and a dropped stream are sent again, and a reply restarted after partial text says so.
- R5: Subagents — overflow recovery works with three or fewer large results, and a subagent edit reports the errors it left.
- R6: Read before overwrite — overwriting needs the whole file read, and reading again after the conversation is cleared, rewound or compacted.
- R7: Small defects — a loose-match deletion of whole lines leaves no blank line, a failed request leaves no idle timer, and diagnostics calls do not run in parallel.

## Out of scope

Symlinks elsewhere under `.shepherd` (session logs, checkpoints).

## Expected places

- src/tools/output.ts
- src/tools/tracker.ts
- src/tools/index.ts
- src/loop/step.ts
- src/loop/task.ts
- src/chat/session.ts
- src/providers/anthropic.ts
- src/providers/openai.ts
- src/providers/responses.ts
- tests/review-fixes.test.ts
- README.md

## Acceptance checks

- `bun run typecheck` is clean.
- `bun run test` passes, with a test for each requirement.

## Risks

`write_file` now refuses a file the model has only partly read, so it has to read the rest or use `edit_file`.