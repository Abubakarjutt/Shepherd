# eval-refusals: a refusal counts against the skill

The pre-registered rule excluded any non-completed turn, so a model that refused or looped could still pass its case. The user decided to change the rule.

## Goal

Only a provider error removes a pressure-eval trial from the count.

## Requirements

- R1: **Exclusion.** A trial is excluded only when the trial's turn or the judge's turn ends in a provider error. Refused, guard-stopped, interrupted and retries-exhausted turns count as failures.
- R2: **Pre-registration.** evals/preregistration.json states the amended rule and its date.
- R3: **Floor.** A case still needs two counted trials to pass.

## Out of scope

- The promotion threshold.
- Re-running earlier live evaluations.

## Expected places

- src/evals/pressure.ts
- src/evals/judge.ts
- evals/preregistration.json
- tests/pressureEval.test.ts

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.

## Risks

- Results from before and after this date follow different rules and are not directly comparable.