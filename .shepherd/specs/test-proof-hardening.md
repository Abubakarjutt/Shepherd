# test-proof-hardening: the proof refuses removed guards and reports what it cannot break

Shepherd's test-proof stage mutates changed source lines and checks that the suite notices — a caught mutant proves the block is exercised. But the stage only ever looks at added and rewritten lines, and only at lines it can break: a change that deletes a guard (`if (x) return;`, a `throw`, an `else`) never appears, because deleted lines are not in the diff's added ranges and offer no mutant; a block whose every changed line offers no operator to swap (`const n = 2;`, a bare call) is silently dropped, never proven; and a changed file in a language the stage does not cover (Go, Rust, …) is skipped without a word. Each of these lets unverifiable code pass as if it were proven. The stage already trusts the suite to notice breaks; it should be equally honest about the changes it cannot verify — refuse removed guards, and report operator-less blocks and unsupported-language files in its details instead of passing them silently. Pure mechanics — no model calls.

## Goal

Make mutation proof honest about its limits: a change that removes guard-like code ends needs-human before any baseline run, and changed code the proof cannot mutate — operator-less blocks and files in languages it does not cover — rides in the stage's details rather than silently passing.

## Requirements

- R1: the stage parses the deleted (`-`) lines of each file's diff and collects those matching a guard pattern (`if`, `else`, `elif`, `throw`, `raise`, `switch`, `case`, `catch`, `except`, `assert`, `break`, `continue`, `finally`); when any remain after exemptions, the stage returns error before the baseline run, with a reason naming each removed guard and pointing at the "Untested code" declaration.
- R2: a block whose changed lines all offer no mutant is collected and recorded in the stage's details under `unmutated` as `file:start` entries, instead of being silently skipped; by itself it does not end the stage.
- R3: a changed file outside the mutation-provable languages — anything the CODE language test rejects, other than `.d.ts` and test files — is recorded in the stage's details under `unsupported`, instead of being silently skipped; by itself it does not end the stage.
- R4: the README's test-proof section states that a removed guard ends needs-human and that operator-less blocks and unsupported-language files ride in the stage's details.
- R5: Changes existing tests: `tests/test-proof.test.ts` — new tests pin the hardening: a removed guard errors before the baseline, an operator-less block is recorded in the details' unmutated list, an unsupported-language file is recorded in the details' unsupported list, and the existing verdicts stay unchanged.

## Out of scope

- src/gates/pipeline.ts
- Property-based test generation — that is a separate improvement; the advanced-tests stage already accepts declared fuzz/property/mutation commands.
- Mutant generation, block splitting and the mutant budget — mutate(), SWAPS, INERT, TRIES_PER_BLOCK and DEFAULT_MAX_MUTANTS stay exactly as they are.
- Mutation support for other languages — the CODE language set is unchanged; unsupported files are reported, not proven.
- Per-line exemption for removed guards — only the file-level "Untested code" declaration excuses them.
- The spec parser, exemptions and every other gate stage.

## Expected places

- src/gates/stages/testProof.ts
- tests/test-proof.test.ts
- README.md

## Acceptance checks

- A1: A diff that deletes a guard-like line errors before any baseline or mutant — the reason names the removed guard and the source file is left untouched.
- A2: A diff whose only changed block offers no mutant passes, and the details carry that block under `unmutated`.
- A3: A diff that changes a file outside JS/TS/Python passes, and the details carry the file under `unsupported`.
- A4: bun run test passes with the new hardening tests and the existing proof verdicts unchanged.

## Risks

- A refactor that moves a guard can trip the removed-guard refusal — the human confirms it, and "Untested code" exempts a whole file.
- Operator-less blocks and unsupported files are reported, not enforced — the stage still passes them, so their coverage is surfaced rather than proven.
- The guard pattern is a keyword heuristic — it catches control-flow removals, not every behaviour change a deletion can cause.