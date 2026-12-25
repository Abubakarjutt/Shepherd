# auto-mode: a classifier answers the approval prompts

Claude Code's auto mode lets a second model judge risky actions instead of asking every time. Shepherd has only ask-each-time or bypass.

## Goal

In chat, `auto` mode runs safe work without prompts and blocks actions the person did not ask for.

## Requirements

- R1: **Mode.** `auto` is a fifth mode, cycled default, edits, plan, auto, bypass; unattended runs ignore it.
- R2: **Fixed answers.** Banned wrappers, protected paths and deny rules still deny; ask rules and `.shepherd.yaml` writes still prompt.
- R3: **No review.** Read-only tools, safe-list commands, allow rules and ordinary workspace edits run without the classifier.
- R4: **Review.** Other commands, `web_fetch`, `task`, MCP and plugin tools, and writes to files that run code or steer agents go to the classifier.
- R5: **Broad rules.** Allow rules covering all commands, an interpreter, a package runner or a command wrapper are ignored in auto mode.
- R6: **Input.** The classifier sees what the person typed, their answers, approved plans, refusals and earlier tool calls.
- R7: **Stripped.** It never sees assistant text, tool results, expanded `@file`, skill, command or MCP prompt text, summaries or harness prompts.
- R8: **Stages.** A quick ALLOW or BLOCK check runs first; only a non-ALLOW answer gets a second, reasoned check.
- R9: **No verdict.** A failed, unreadable or oversized check asks the person; the action never runs unreviewed.
- R10: **Blocks.** A blocked call returns the reason to the agent; 3 in a row or 20 in all pauses the classifier and asks the person.
- R11: **Rules.** `autoMode` (provider, model, environment, allow, softDeny, hardDeny) is read from the user's own config or `--config`, never the project's.
- R12: **Resume.** The typed record survives resume and fork; after resume or rewind, earlier permissions lapse and restrictions stand.
- R13: **Sessions.** Tool calls cannot write `.shepherd/sessions/`.
- R14: **Visible.** Blocks show on screen; `/permissions` shows the classifier model, pause state and recent blocks; its tokens count in `/cost`.
- R15: Changes existing tests: `tests/permissions.test.ts`.
- R16: Untested code: `src/chat/tui.tsx`.
- R17: Untested code: `src/index.ts`.

## Out of scope

- Auto mode for `--print` and `shepherd task`.
- Screening tool results for prompt injection.
- Starting in auto mode by default.
- Measuring the classifier's accuracy on a live model.

## Expected places

- src/permissions/autoMode.ts
- src/permissions/policy.ts
- src/types.ts
- src/config/index.ts
- src/loop/step.ts
- src/loop/task.ts
- src/chat/session.ts
- src/chat/persistence.ts
- src/chat/tui.tsx
- src/chat/view.ts
- src/index.ts
- tests/auto-mode.test.ts
- tests/permissions.test.ts
- README.md
- .shepherd/docs/DESIGN.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green, with no live model calls.
- A3: `bun run src/index.ts docs check` passes.
- A4: A test shows `@file` contents and assistant text never reach the classifier.
- A5: A test shows a blocked command does not run.

## Risks

- A model judges the action, so it can be wrong; this is weaker than reading each prompt yourself.
- Edits inside the workspace and the repo's test commands run unreviewed, so planted code can run.
- A small local model may judge poorly.