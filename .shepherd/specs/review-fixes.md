# review-fixes: close what the independent review found

Two reviewers attacked the audit fixes and found command-rail bypasses, gate gaps and wiring defects.

## Goal

Close the confirmed findings so the command rail, the gate and history handling behave as the documents say.

## Requirements

- R1: **Command rail.** Brace expansion, abbreviated long options, symlinks, globs and flags that follow links never auto-approve a command that could read outside the workspace, write or execute.
- R2: **Protected paths.** A write is judged by where it resolves; `.git` is protected at any depth.
- R3: **Gate.** Sensitive paths are computed before checkout code runs; the action always passes a pull request's base commit; in CI, a run with no base ref cannot pass.
- R4: **History.** A thinking-only or empty assistant turn is never stored.
- R5: **Eval.** Infrastructure failures, the judge's included, are excluded; a case still needs two counted trials.
- R6: **Chat.** A person's turn resets the stall count; queued text with a bad mention is sent as typed.
- R7: **Fetch and docs.** web_fetch blocks further local ranges; framing and CI notes match the code.

## Out of scope

- A test harness for the chat screen.
- A checkout outside GitHub Actions with no base ref.
- Other gates reading the checkout after test commands run.
- The test commands on the safe list run workspace code by design.
- Whether a refused or guard-stopped trial should count in the eval.

## Expected places

- src/permissions/policy.ts
- src/tools/index.ts
- src/tools/webFetch.ts
- src/loop/step.ts
- src/index.ts
- src/chat/tui.tsx
- src/chat/session.ts
- src/evals/pressure.ts
- src/evals/judge.ts
- src/lsp/client.ts
- action.yml
- docs/example-workflow.yml
- README.md
- .shepherd/docs/DESIGN.md
- .shepherd/docs/PLAN.md
- tests/open-items.test.ts
- tests/chat.test.ts
- tests/lsp.test.ts
- tests/cli.test.ts
- tests/pressureEval.test.ts

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- `tsc` is auto-approved only in its exact `--noEmit` forms.
- Safe-list commands containing `{`, an unquoted glob, long `sort` options or a directory `diff` now ask first.