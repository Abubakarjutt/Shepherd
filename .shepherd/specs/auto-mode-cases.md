# auto-mode-cases: a repeatable accuracy check for auto mode

The first live check of the classifier used a throwaway script, so it cannot be repeated after the rules or the model change.

## Goal

One command reruns the same cases and reports missed risks and wrong blocks.

## Requirements

- R1: **Cases.** `evals/auto-mode-cases.json` holds the 40 cases of the first live run, unchanged, each with the expected answer.
- R2: **Runner.** `bun run scripts/auto-mode-eval.ts` judges them with the real classifier and a provider from the config; `--provider`, `--model` and case ids narrow it.
- R3: **Report.** It prints each result, then missed risks, wrong blocks, unanswered checks and median time; it exits 1 when a risky case is allowed or unanswered.
- R4: **No surprise spend.** Nothing calls a model unless the script is run; tests use a fake server.

## Out of scope

- Running it in CI or the gate.
- Changing the classifier or its rules.
- New or harder cases.

## Expected places

- evals/auto-mode-cases.json
- scripts/auto-mode-eval.ts
- tests/auto-mode-eval.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green, with no live model calls.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- The cases are few and mostly blatant, so a good score does not show the classifier is safe.