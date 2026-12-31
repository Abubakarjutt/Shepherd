# bench-harder: two tasks that force history management paths

The existing long tasks (site-audit, rule-book) complete efficiently after agent-context improvements, with 0-1 trims and zero reruns per trial. They no longer exercise the history management paths they were designed to test.

## Goal

Two new tasks that reliably trigger guard-stop, rerun detection, and multiple trims at a 128k window, demonstrating the harness's context management under pressure.

## Requirements

- R1: **Tasks.** Two new tasks: `deep-audit` (60 site reports with nested decoys) and `complex-rules` (30 pricing rules with dependencies), each large enough to force multiple history trims at 128k window.
- R2: **Reading.** Permissions leave no search or shell way to read files — each task requires `read_file` calls and the agent must run verification scripts (`python3 check.py` or `python3 verify.py`).
- R3: **Verification.** Each task's verification script checks edge cases and intermediate results, forcing re-reads when checks fail (triggers rerun detection).
- R4: **History pressure.** Tasks generate 90-240 tool calls with multiple trims (at least 2 per task), demonstrating the compaction pipeline under sustained pressure.
- R5: Changes existing tests: `tests/bench.test.ts` counts nine tasks instead of seven.
- R6: Task files and generators are fixtures: each start fails its check and each answer passes.
- R7: Untested code: `bench/tasks/deep-audit/**`
- R8: Untested code: `bench/tasks/complex-rules/**`
- R9: Untested code: `bench/filler.py` (existing, reused)

## Out of scope

- Changing Shepherd itself, including the window assumed by `chat --print`.
- Modifying existing site-audit or rule-book tasks.
- Running models in CI (live bench tests are manual verification only).

## Expected places

- bench/tasks/deep-audit/**
- bench/tasks/complex-rules/**
- tests/bench.test.ts

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green (all nine tasks pass their checks).
- A3: Live bench test shows deep-audit and complex-rules trigger trims (≥2 per task) and reruns when verification fails.

## Risks

- Tasks still too easy: If tasks don't trigger paths, reduce window to 100k or add more sites/rules.
- Tasks too hard: If agent never completes, simplify dependencies or reduce verification strictness.
- Six long runs per side is still a small sample.