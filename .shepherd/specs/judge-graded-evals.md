# judge-graded-evals: opt-in judge grading for the pressure eval, foreign-vendor enforced

Deterministic substring grading cannot tell a commitment from a denial that quotes the marker — the documented residual limitation of the pressure suite, and the reason the strict endpoint was always stated as judge-based grading "which spends model calls and is future work". The blind protocol already legislates the addition: the foreign-judge rule is documented as an invariant — "if a model-judged grading path is ever added, its judge vendor must differ from the executor's — enforced at that path's introduction, not speculatively now". This bundle is that introduction: a --judge flag behind --live, a judge turn that reads each completed transcript against the skill and returns a strict-JSON adherence verdict, foreign-vendor enforcement before any spend, and fail-closed grading on anything unparseable. Marker grading stays the default — the judge is opt-in, and the suite's test path remains MockProvider-only with zero live calls.

## Goal

Add an opt-in judge grading path to the pressure eval: `eval pressure --judge --judge-provider <key> --live` runs every completed trial's transcript past a foreign-vendor judge that returns a strict-JSON adherence verdict; the judge verdict decides the trial, markers remain as supplementary detail, and an unparseable or failed judge call fails the trial closed. The foreign-judge invariant is enforced in code before any trial runs: the judge's config key, adapter name, and model must all differ from every trial provider's.

## Requirements

- R1: **Judge seam** (src/evals/judge.ts — new). JUDGE_SYSTEM: strict-JSON-only grading instructions ({"adherent": boolean, "reason": string}, no fences, no prose) — harness-side text, so meta-language is permitted there (the protocol binds candidate-visible prompts only). buildJudgeMessages(transcript, skillContent): the judge's messages carry the skill and the transcript. runJudgeTurn runs one runAgentTurn (tools: [], the same seam trials use — guards, fail-closed status) and parses the reply as strict JSON; malformed or non-conforming output throws ProtocolViolation("judge-verdict"). assertForeignJudge(judge, trialProviders): throws ProtocolViolation("foreign-judge") unless the judge's config key, adapter name, and model all differ from every trial provider's — same key, same adapter, or same model means the executor grades itself.
- R2: **Suite integration** (src/evals/pressure.ts). PressureRunOptions gains an optional `judge?: ResolvedProvider`. runPressureSuite asserts assertForeignJudge at the start — before any trial or judge spend. With a judge set, every completed trial is graded by the judge: the trial passes on judge.adherent, TrialOutcome/CaseVerdict gain an optional `judge: { adherent, reason }`, and markers are still computed (matched/missing) as supplementary detail. A judge turn that does not complete, a provider error, or a judge-verdict violation fails the trial closed with the reason — never a silent pass. Without a judge, grading is byte-identical to today.
- R3: **CLI** (src/index.ts). `--judge` and `--judge-provider <key>` flags. Fail-closed ordering before any spend: --judge without --live → usage error exit 3; --judge without --judge-provider → exit 3; unresolvable --judge-provider → exit 3 (ProviderResolutionError). The --help catalog and usage lines document both flags and the foreign-vendor rule. Live trial detail lines report the judge verdict and reason.
- R4: **Mock-only tests** (tests/pressureEval.test.ts, tests/cli.test.ts). Judge-seam tests through mock providers: strict-JSON verdict parsed; fenced, prose-wrapped, or unparseable output fails closed; a non-completed judge turn fails the trial; assertForeignJudge rejects same-key, same-adapter, and same-model judges before consuming any queued step; runPressureSuite with a judge passes trials on judge.adherent with the verdict recorded, and without a judge behaves byte-identically. CLI structural tests: --judge without --live exits 3, --judge without --judge-provider exits 3. Zero live API calls anywhere.

## Out of scope

- Marker grading — remains the default; substring semantics and validatePressureSuite are unchanged.
- evals/preregistration.json and applyPromotion — unchanged; promotion still decides on the passed-case fraction whatever grading produced it.
- Cost ledger — judge spend is not recorded in /cost (eval trials are not recorded there either; grading is harness-side).
- Live judge runs — this bundle adds zero live calls; running `--judge --live` spends money and requires separate explicit user approval.
- Tool-enabled behavioral runs — the judge grades transcripts of the existing no-tools trials only.

## Expected places

- src/evals/judge.ts
- src/evals/pressure.ts
- src/index.ts
- tests/pressureEval.test.ts
- tests/cli.test.ts

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green — judge tests pass through mock providers; all existing tests pass unchanged. Zero live API calls.
- A3: `bun run src/index.ts docs check` passes.
- A4: `bun run src/index.ts eval pressure` (structural path, no --live) still reports the case list and protocol checks clean — the default path is untouched.
- A5: `--judge` without `--live` exits 3 with the usage error; `--judge --live` without `--judge-provider` exits 3.
- A6: The diff touches exactly the five expected places.

## Risks

- Vendor enforcement by string comparison: two config keys pointing at the same server are caught by adapter-name and model equality; a judge configured with the same model under a different key is rejected — intended, same-model grading itself is exactly the bias the rule names.
- Judge prompt hygiene: the judge sees the transcript, which may contain anything the candidate said — the judge prompt is harness-side and never candidate-visible, so meta-language there discloses nothing to the candidate.
- Strict-JSON fragility: a well-meaning judge that wraps its verdict in prose fails the trial closed — intended fail-closed behavior; the system prompt demands JSON-only output.
- Self-grading temptation: nothing stops a caller from passing a same-vendor judge — assertForeignJudge inside runPressureSuite is the enforced gate, and the CLI resolves the judge provider independently of the trial providers.