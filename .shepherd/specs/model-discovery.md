# model-discovery: pick from the models a local server actually serves

The user's chat failed with a 404 because the configured model was no longer served, and /model could only switch between configured providers, one fixed model each.

## Goal

Chat shows what each OpenAI-compatible server serves and switches to any of it.

## Requirements

- R1: **Listing.** `/model` asks every OpenAI-compatible provider for `GET {baseUrl}/models` (3 s timeout) and lists the models, numbered; an unreachable server is reported and does not block the others.
- R2: **Selection.** `/model` accepts a number, a model id, `<provider> <model>` or a provider name, and uses the server's context window when it reports one.
- R3: **Startup warning.** Chat says so when the configured model is not served or its server is unreachable.
- R4: **Config.** The repo's config names a served Splash model and adds an Ollama provider.

## Out of scope

- Loading or downloading models.
- Model selection in print mode, the task runner and the gate.
- Scanning for servers that are not in the config.

## Expected places

- src/providers/discovery.ts
- src/providers/index.ts
- src/chat/models.ts
- src/chat/tui.tsx
- src/index.ts
- tests/model-discovery.test.ts
- tests/config.test.ts
- .shepherd.yaml
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- A listed model may not support tool calls or may be an embedding model; the server does not say in this listing.