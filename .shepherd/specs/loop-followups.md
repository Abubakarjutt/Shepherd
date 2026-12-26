# loop-followups — subagents stop and recover, retries do not stack, saved output expires

## Goal

Close the gaps left by the harness loop bundles: Esc reaches everything the turn started, a subagent survives a full window, a failing Anthropic request is not retried twice over, and saved tool output does not pile up.

## Requirements

- R1: Subagent stop — an interrupt cancels a running subagent: its model request, its command and its remaining steps.
- R2: Subagent overflow — when the server says a subagent request does not fit, its old tool results are cleared, signed thinking is removed, and the step is sent once more.
- R3: One layer of retries — the loop does not re-send an Anthropic request the SDK has already retried (rate limit, connection failure, 5xx status). Failures the SDK does not retry, such as an overload reported inside the stream, are still re-sent.
- R4: Side calls — an interrupt also cancels the history summary and the auto-mode safety check. A cancelled summary leaves the history as it was, and a cancelled check neither runs the tool nor asks the user.
- R5: Saved output — saving a long tool output removes saved outputs older than 7 days, and the new file is readable by its owner only.

## Out of scope

Stopping MCP, web and hook calls in flight. Proactive clearing inside subagents.

## Expected places

- src/loop/task.ts
- src/loop/step.ts
- src/permissions/autoMode.ts
- src/chat/session.ts
- src/providers/types.ts
- src/providers/anthropic.ts
- src/tools/output.ts
- tests/loop-followups.test.ts
- README.md

## Acceptance checks

- `bun run typecheck` is clean.
- `bun run test` passes, with a test for each requirement.

## Risks

Fewer retries on Anthropic than before: the SDK makes 3 attempts where the stacked layers made up to 9.