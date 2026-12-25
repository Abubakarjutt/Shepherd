# agent-context: give the model what it needs between steps

In 27 real sessions the model was not told where it was, lost its own reasoning after every step, repeated commands that returned the same output, and had older results cleared early.

## Goal

The model knows its environment, keeps its plan within a turn, is told when it is repeating itself, and keeps more of what it has read.

## Requirements

- R1: **Environment.** The chat system prompt states the working directory, platform, date, and git branch and uncommitted count.
- R2: **Reasoning.** On OpenAI-compatible servers, reasoning received in a turn is sent back under the same field for the rest of that turn, and is dropped from history when the turn ends.
- R3: **Repeats.** When a call returns the same result as its previous run with no edit between, the result says so; the existing stop limit is unchanged.
- R4: **Trimming.** Clearing starts at 70% of the window and keeps recent results up to 15% of it, at most 20,000 tokens and never fewer than three; with no room left it keeps three.
- R5: Changes existing tests: `tests/live-turn.test.ts`.
- R6: Untested code: `src/providers/openai.ts`.
- R7: Untested code: `src/chat/session.ts`.

## Out of scope

- Reasoning replay for the Anthropic and Responses providers, which have their own.
- Changing loop limits or the summary threshold.

## Expected places

- src/chat/prompt.ts
- src/chat/session.ts
- src/chat/compaction.ts
- src/providers/openai.ts
- src/loop/guards.ts
- src/loop/step.ts
- bench/run.ts
- tests/agent-context.test.ts
- tests/live-turn.test.ts

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: The five-task benchmark is run again and compared with the run before the change.

## Risks

- A server that rejects a reasoning field it sent itself would fail the next step.
- Reasoning within a turn fills the window sooner.