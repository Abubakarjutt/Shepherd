# ai-review-provider

## Goal

The ai-review gate resolves its provider from the config's defaultProvider, so a repository whose chat runs on a local model cannot also run hosted AI review in CI — both wants fight over one key. Give aiReview its own provider selector: the stage reads an optional per-stage provider name, resolves that named provider when it is set and falls back to the default provider when it is absent, and the repository config points aiReview at a hosted anthropic provider with an explicit model while defaultProvider stays splash so local chat keeps its free local model. The gate workflow exposes the hosted key at job level so CI can reach the API; a missing key fails closed to needs-human, never to a silent pass.

## Requirements

- R1: Add an optional `provider?: string` field to the aiReview gate config type and parse it with reqString (non-string or empty raises ConfigError) in src/config/index.ts, with "provider" added to the allowed aiReview keys.
- R2: The ai-review stage resolves the named provider via resolveProviderEntry when config.gates.aiReview.provider is set, and resolveProvider (defaultProvider) when it is absent — backward compatible, no existing call site changes behaviour.
- R3: The repository .shepherd.yaml gains an anthropic provider entry (apiKeyEnv ANTHROPIC_API_KEY, model claude-opus-5-5) and gates.aiReview { enabled: true, provider: "anthropic" }; defaultProvider stays splash for local chat. The anthropic entry carries an explicit model so the repo defaultModel (a Splash id) never leaks into AnthropicProvider.
- R4: The gate workflow exposes ANTHROPIC_API_KEY at job level from secrets.ANTHROPIC_API_KEY and its header comment no longer claims zero model spend — aiReview now makes hosted provider API calls in CI.
- R5: Changes the gate: `.github/workflows/shepherd-gate.yml` — job-level env gains ANTHROPIC_API_KEY from the repository secret so the hosted review provider can be reached in CI.
- R6: Changes existing tests: `.github/workflows/shepherd-gate.yml` — the workflow is a test setting under test-integrity's SETTINGS regex, and its env block changes in lockstep with R4.
- R7: Add regression tests: the config parses the provider field and rejects a non-string; the stage resolves the named provider (its failure names the named entry's key env, not the default provider's) and reports a missing named provider as "not present in providers".

## Out of scope

- Changing how chat resolves providers — defaultProvider splash stays for the interactive surface.
- Changing the aiReview verdict mapping, criteria defaults, or the mock-provider test seam.
- Adding a second hosted provider (openai) to the repository config — the selector makes that a config-only change later.
- Requiring the secret in the feature PR itself — the gate reads .shepherd.yaml from the base ref, so the feature PR self-gates with aiReview disabled.

## Expected places

- src/types.ts
- src/config/index.ts
- src/gates/stages/aireview.ts
- .shepherd.yaml
- .github/workflows/shepherd-gate.yml
- tests/config.test.ts
- tests/aireview.test.ts

## Acceptance checks

- A1: Config parses gates.aiReview.provider as a string; a non-string or empty value raises ConfigError naming the path.
- A2: The ai-review stage uses resolveProviderEntry for the named provider; with no provider field it behaves exactly as before.
- A3: A missing named provider errors with "not present in providers"; a missing key env errors naming the entry's apiKeyEnv variable.
- A4: .shepherd.yaml keeps defaultProvider splash, enables aiReview with provider anthropic, and the anthropic entry carries model claude-opus-5-5.
- A5: Existing tests pass; new tests cover provider parsing, named-provider selection, and the two failure paths.

## Risks

- Risk 1 (model leak): resolveProviderEntry falls back to config.defaultModel when the entry carries no model — "local/qwen4" (a Splash id) would be sent to the Anthropic API. Fixed by pinning model claude-opus-5-5 in the anthropic entry.
- Risk 2 (fail-closed blocking): once aiReview is enabled on main, every later PR gate resolves the hosted provider; without the ANTHROPIC_API_KEY secret the stage errors and routes to needs-human (BLOCKED). The secret must be set before the next PR lands; the feature PR itself self-gates with the base config (aiReview disabled) and passes without it.
- Risk 3 (spend): aiReview makes hosted API calls on every gated PR. Scoped to the default review criteria and report-only enforcement; the user decides spend.