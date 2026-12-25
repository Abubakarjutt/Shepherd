# task-bench: five tasks that show whether the agent finishes work

Shepherd had tests for its parts and nothing that showed whether the agent completes a task, so changes landed without evidence that they helped.

## Goal

The same five tasks can be run before and after a change, and graded without trusting the agent.

## Requirements

- R1: **Tasks.** Five tasks, each with a starting tree, a prompt, a reference answer and a check the agent never sees; each check fails on the start and passes on the answer.
- R2: **Runner.** One command runs every task several times through `shepherd chat --print` against a named provider and model, and records pass or fail, turn status, tool calls, repeated commands and time.
- R3: **Confinement.** The agent runs with tools pre-approved and can write only inside a temporary folder.
- R4: **Comparison.** The runner can grade another checkout of Shepherd on the same tasks.
- R5: Untested code: `bench/run.ts`.
- R6: Untested code: `bench/tasks/**` is task fixtures, some deliberately broken; `tests/bench.test.ts` checks that each start fails and each answer passes.
- R7: Changes existing tests: `tests/bench.test.ts` skips grading only where `python3` is missing, as in the gate's container; CI's test job and dev machines run it.

## Out of scope

- Running models in CI.
- Platforms other than macOS for the runner.

## Expected places

- bench/**
- tests/bench.test.ts
- .gitignore

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: One real run against a local model records a result.

## Risks

- Five tasks and a few trials are a small sample.
- The agent can read files outside the temporary folder.