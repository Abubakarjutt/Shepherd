# chatgpt-provider: ChatGPT plans and the OpenAI API

Shepherd speaks OpenAI chat completions only, with an API key. Current OpenAI models call tools on the Responses API, and OpenAI lets local open-source tools sign a user in so their ChatGPT plan pays.

## Goal

A person can use their ChatGPT plan, or an OpenAI API key, as a provider.

## Requirements

- R1: **Responses.** `kind: openai-responses` uses the Responses API with the key in `OPENAI_API_KEY` or `apiKeyEnv`: streamed, tools, images, reasoning effort, typed errors.
- R2: **Reasoning.** Reasoning items are sent back with the tool results of the same turn.
- R3: **Sign-in.** `shepherd login chatgpt` signs in through the browser as OpenAI documents it (PKCE, loopback, dynamic registration), checks the ID token and keeps tokens in an owner-only file under the home directory.
- R4: **Use.** `kind: chatgpt` calls the Responses API with that sign-in, refreshing tokens as needed; `shepherd logout chatgpt` revokes and removes them.
- R5: **Fixed address.** A config file cannot set the address or key of a `chatgpt` provider.
- R6: **Models.** `/model` lists what the account or key can use; the default model of another provider is never sent to these.
- R7: Untested code: `src/index.ts`.

## Out of scope

- More than one ChatGPT account at a time.
- Claude or other consumer subscriptions.
- Web search and other hosted tools.

## Expected places

- src/providers/responses.ts
- src/providers/chatgpt.ts
- src/providers/index.ts
- src/providers/discovery.ts
- src/config/index.ts
- src/types.ts
- src/index.ts
- tests/chatgpt-provider.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.
- A4: Tests use a fake server only.

## Risks

- The sign-in route is a preview and can change.
- It cannot be tried end to end without a real account.