# bench-long: two long tasks that reach the history limits

The five benchmark tasks finish in under 20 tool calls, so they cannot show a difference in how history is kept or trimmed.

## Goal

The benchmark has tasks whose reading does not fit comfortably in the window, graded by how much is right.

## Requirements

- R1: **Tasks.** Two generated tasks, an audit of 45 reports and 24 pricing rules, each large enough that history is trimmed at a 128k window.
- R2: **Reading.** Their permissions leave no search or shell way to read the files, so each is opened with read_file.
- R3: **Score.** A check may report how many items are right, and the runner records it with the number of trims.
- R4: **Window.** The runner gives Shepherd the context window the server reports.
- R5: Changes existing tests: `tests/bench.test.ts` counts seven tasks, includes the trim count and checks the permissions.
- R6: Task files and generators are fixtures: each start fails its check and each answer passes.
- R7: Untested code: `bench/run.ts`.
- R8: Untested code: `bench/filler.py`.
- R9: Untested code: `bench/tasks/**`.

## Out of scope

- Changing Shepherd itself, including the window assumed by `chat --print`.

## Expected places

- bench/**
- tests/bench.test.ts
- .gitignore

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: Each long task has been run against a local model.

## Risks

- Switching off search makes these tasks less like real work.
- Six long runs per side is still a small sample.