# proof-per-block — each changed block must be proven, and configured checks always run

## Goal

A change ships only when its tests notice breaking each part of it, and when the project checks have run.

## Requirements

- R1: Proof per block — the test proof judges each changed block (a run of changed lines, split at top-level functions and classes), not each file. A block over the mutant limit is not proven. The default limit is 24.
- R2: Checks run unattended — the configured checks chat runs itself need no allow rule. A deny rule of the user still stops one.
- R3: No silent pass — `chat --print` exits non-zero when a turn changed code and the checks have not passed, including when they did not run.
- R4: Changes existing tests: `tests/test-proof.test.ts`. Its helper takes a source and a mutant limit.

## Out of scope

`enforcement: report-only`, which only controls auto-fixing. A failing verdict already blocks the merge.

## Expected places

- src/gates/stages/testProof.ts
- src/loop/step.ts
- src/chat/session.ts
- src/index.ts
- tests/test-proof.test.ts
- tests/chat-verify.test.ts
- README.md

## Acceptance checks

- `bun run typecheck`, `bun run lint` and `bun run test` pass.

## Risks

Large pull requests can exceed the mutant limit and need a person. Each extra mutant is one more test run.