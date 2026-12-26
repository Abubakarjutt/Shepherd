# loop-efficiency: spend fewer tokens and steps per task

See `research/analysis/harness-principles.md`, rows 1 to 3.

## Goal

A long turn re-reads less at full price, keeps less noise in context, and loses no output.

## Requirements

- R1: **History is cached.** Anthropic requests ask for caching of the conversation as well as the system prompt.
- R2: **One bound.** Every tool result, from any tool including MCP, is bounded where the loop records it.
- R3: **Head and tail.** A bounded result keeps its start and its end and says how much was cut.
- R4: **Nothing is lost.** The full text of a cut result is saved under `.shepherd/tool-output/`, which git ignores, and the result names the file so the model can read it.
- R5: **Timeouts keep output.** A command that times out returns what it had printed.
- R6: **Parallel reads.** Consecutive calls in one step to tools that only read, and that need no approval or hook, run together. Results keep the order of the calls.

## Out of scope

- Server-side context editing.
- Running commands or edits in parallel.

## Expected places

- src/providers/anthropic.ts
- src/loop/step.ts
- src/tools/index.ts
- src/tools/output.ts
- src/tools/webFetch.ts
- tests/loop-efficiency.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.

## Risks

- A cache write costs more than a plain read of the same tokens; a turn of one step pays it for nothing.
- Saved output can hold secrets the command printed; it stays on this machine and is never committed.