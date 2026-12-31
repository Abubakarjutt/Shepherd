# property-generation: the gate drafts property-based tests for the change and routes what it cannot judge to a person

Shepherd's ai-review stage asks a model to judge the diff against criteria; the research behind it (TestPrism, TCG 2026) points at a stronger lever — property-based tests that state the invariants the changed code must satisfy and let random inputs try to break them. This gate does the generation half: it makes one model call over the diff against the base ref, asks for property-based tests of the changed logic plus a judgement of whether the change satisfies them, and reports the generated properties and any violation the model found as evidence. It does not run the generated tests — adopting and executing them is a deliberate follow-up — so the stage stays a review-shaped, report-only signal rather than a second test runner. Uncertain judgements, unparseable output and provider failures route to a person, exactly as ai-review does. The gate is opt-in: disabled, it contributes no evidence at all.

## Goal

Add an opt-in property-generation gate that drafts property-based tests for the changed code with a single model call, surfaces the generated properties and any model-judged violation as evidence, and routes uncertain or unparseable results to a person — without executing generated code.

## Requirements

- R1: A new gate stage (src/gates/stages/propertygen.ts) makes one provider call over the diff against the base ref, with no tools, asking for property-based tests of the changed logic; the model returns a strict JSON object carrying a verdict, a summary, a list of properties and a list of violations.
- R2: The verdict maps to evidence the way ai-review maps — fail ends as a fail evidence naming the violations, uncertain ends as an error evidence routed to a person, and pass ends as a pass evidence carrying the generated properties in its details.
- R3: Provider handling mirrors ai-review — an opts.provider seam lets tests inject a MockProvider, otherwise the provider resolves from config; a ProviderError, no provider, no base ref, unparseable or invalid JSON, and a truncated diff all end as error evidence routed to a person, and an empty diff passes without any model call.
- R4: The config gains propertyGeneration (enabled, optional maxProperties) — validated against its exact keys, counted by countConfiguredGates when enabled, listed among the adaptively-skipped stages, and wired into the pipeline so enabled it runs and disabled it contributes no evidence at all.
- R5: The generated properties and violations ride in the stage's details (capped by maxProperties) as adoptable suggestions; the stage never executes the generated tests.
- R6: The README's gate section documents the opt-in propertyGeneration config, the verdict mapping, and that generated property tests are suggestions the gate does not run.

## Out of scope

- Executing, adopting or wiring a property-test framework — generated tests ride in the details as suggestions; running them is a scoped follow-up.
- ai-review, test-proof, the mutation budget and every other gate stage — they stay exactly as they are.
- Property-framework integration (fast-check, Hypothesis, …) — the stage generates test text, it does not bind a framework.
- The spec parser, exemptions, the adaptive-selection floor and every other config gate.

## Expected places

- src/gates/stages/propertygen.ts
- src/types.ts
- src/config/index.ts
- src/gates/pipeline.ts
- src/gates/selection.ts
- tests/propertygen.test.ts
- tests/pipeline.test.ts
- tests/config.test.ts
- README.md

## Acceptance checks

- A1: A diff the model judges to violate a property ends as a fail evidence naming the violation, with the generated properties riding in the details.
- A2: An uncertain or unparseable verdict, a ProviderError, no provider, no base ref and a truncated diff all end as error evidence routed to a person, and an empty diff passes without a model call.
- A3: propertyGeneration enabled is counted by countConfiguredGates, adaptively skipped on a docs-only change, and contributes no evidence when disabled.
- A4: Config validation accepts the propertyGeneration shape and rejects unknown keys, a non-boolean enabled and a non-positive maxProperties.
- A5: bun run test passes with the new property-generation tests and the existing suite unchanged.

## Risks

- Generated property tests are model suggestions, not executed proofs — a violation the model reports can be a false positive, and the report-only default keeps it advisory.
- The verdict is the model's judgement of the diff — when it cannot tell, the stage routes to a person rather than guessing.
- One model call per gate run — on a large diff the cost and latency mirror ai-review's, and the diff is truncated the same way.