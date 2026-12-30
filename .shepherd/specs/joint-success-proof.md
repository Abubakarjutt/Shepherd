# joint-success-proof: test proof only counts breaks against a green baseline

Shepherd's test-proof stage breaks changed lines on purpose and checks that the suite fails — a caught mutant proves the changed block is exercised. Research on the joint success function (TestPrism — Li et al., 2026) counts a test only when it fails on an invalid implementation and passes on the real one: baseline agents reach 28% joint success against 59.67% judged by single-reference correctness alone, and test-centric generation with cross-validation (TCG, 2026) lifts Pass@1 by 6–25%. The stage already enforces the first half — a block is proven only when the suite fails on the broken code — but the second half lives only in the pipeline's precondition: the stage runs once the tests stage passed, never inside the stage, and the baseline is never recorded. A suite that turns red between the tests stage and proof, or a direct caller of the stage, can prove breaks against a red baseline. This spec closes that gap: the stage establishes its own green baseline before mutating, refuses to prove on red, and records the baseline state. Pure mechanics — no model calls.

## Goal

Make mutation proof self-contained: the suite must pass on the real code and fail on each mutant, the baseline is established inside the stage before any mutant, a red baseline refuses proof, and the baseline state is recorded in the stage's details.

## Requirements

- R1: testProofStage gains a baseline run before the mutation loop: when at least one block remains after exemptions, the suite runs once on the unmodified code; a failing or timed-out baseline returns error before any mutant is attempted, with a reason naming joint success — tests pass on the real code and fail on each mutant. The baseline run consumes no mutant budget.
- R2: a runner failure at baseline — the runner could not execute the suite — returns error with the runner's error as reason, mirroring the mutant path's runner-failure handling.
- R3: the stage's details carry the baseline state: "pass" when the baseline ran and was green, "skipped" when no blocks remained after exemptions and the suite never ran; the red-baseline error's details carry "fail".
- R4: the README's test-proof section explains that a break only counts against a green baseline and updates the cost sentence: one baseline run plus one extra test run per changed block.
- R5: Changes existing tests: `tests/test-proof.test.ts` — new tests pin the baseline semantics (red baseline errors before any mutant, hung baseline errors, green baseline proceeds and still proves a caught break, a no-block diff skips the baseline), and the existing verdicts stay unchanged.

## Out of scope

- src/gates/pipeline.ts
- Property-based test generation — generation stays agent-side; the advanced-tests stage already accepts declared fuzz/property/mutation commands.
- Mutant generation, block splitting and the mutant budget — mutate(), SWAPS, INERT, TRIES_PER_BLOCK and DEFAULT_MAX_MUTANTS stay exactly as they are.
- Per-test attribution — the suite-level kill criterion stays; a caught mutant proves a block, not individual tests.
- The spec parser, exemptions and every other gate stage.

## Expected places

- src/gates/stages/testProof.ts
- tests/test-proof.test.ts
- README.md

## Acceptance checks

- A1: A red baseline suite errors before any mutant is attempted — the source file is untouched and the reason names joint success.
- A2: A green baseline suite proceeds; a caught break still proves its block and details carry baseline "pass".
- A3: A hung baseline suite errors before mutants, and a diff with no remaining blocks skips the baseline and passes with details carrying baseline "skipped".
- A4: bun run test passes with the new baseline tests.

## Risks

- One extra suite run per gate execution — marginal against up to 24 mutant re-runs, and the stage is opt-in.
- A suite that is green at baseline but flaky can still prove a block — the baseline narrows the gap, it does not eliminate flakiness.
- Slow suites get a slower verdict: the baseline run adds one full suite execution before mutation begins.