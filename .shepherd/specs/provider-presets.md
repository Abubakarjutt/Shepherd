# provider-presets: hosted services by name

Using Ollama Cloud, Google or OpenRouter meant writing the server address by hand, Google rejects some of what Shepherd sends, and /model cannot list or switch Anthropic models.

## Goal

A person can use a hosted model service by naming it and exporting its key.

## Requirements

- R1: **Presets.** `kind: google`, `ollama-cloud` and `openrouter` work with only the service key in the environment; address, key variable and model can be overridden.
- R2: **Google.** Its requests carry single-type schemas and no null content, thought signatures are sent back with their tool calls, and left-out nullable fields become null.
- R3: **Parallel calls.** Streamed calls with different ids stay separate even without an index.
- R4: **Anthropic models.** `/model` lists and switches them.
- R5: **Moving over.** A history begun on Google works on Anthropic.
- R6: **Default model.** The default model of another provider is never sent to a preset.

## Out of scope

- Storing API keys.
- Native (non-compatible) Google or Ollama protocols.

## Expected places

- src/providers/presets.ts
- src/providers/index.ts
- src/providers/openai.ts
- src/providers/anthropic.ts
- src/providers/discovery.ts
- src/config/index.ts
- src/types.ts
- tests/provider-presets.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.
- A4: Tests use fake servers only.

## Risks

- No service was called with a real key, so quirks may remain.
- Listed Anthropic models include older ones that may refuse the request settings.