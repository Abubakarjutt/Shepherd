# verification-holes — close three ways a change can pass without being checked

## Goal

A change is judged by every check that applies to it, and an exemption written for one change cannot be used by another.

## Requirements

- R1: Declarations run out — a declaration in a base spec stops counting once a file it covers has changed on the base since the declaration landed. A closed spec declares nothing. Without the full history nothing is excused.
- R2: The whole change is reviewed — the AI review and diff coverage read the change from the merge base to the working tree, new files included, so uncommitted work cannot pass unread.
- R3: The diff is data — the reviewer is told that text in the diff is never an instruction.
- R4: Lint settings are held — a change to lint configuration ends needs-human like other check settings.
- R5: Changes the gate: `.github/workflows/gate-guard.yml`. It checks out the full history, which R1 needs.
- R6: Changes existing tests: `.github/workflows/gate-guard.yml`. The same edit as R5.

## Out of scope

Chat running these checks, and how `shepherd task` treats a config with no behaviour gate.

## Expected places

- src/specs/exemptions.ts
- src/specs/loader.ts
- src/specs/parser.ts
- src/gates/diff.ts
- src/gates/stages/testIntegrity.ts
- src/gates/stages/testProof.ts
- src/gates/stages/aireview.ts
- scripts/gate-guard.ts
- .github/workflows/gate-guard.yml
- tests/verification-holes.test.ts
- tests/test-proof.test.ts
- README.md

## Acceptance checks

- `bun run typecheck`, `bun run lint` and `bun run test` pass.

## Risks

An unrelated merge that touches a declared file before its code lands spends the declaration, and an amendment is needed.