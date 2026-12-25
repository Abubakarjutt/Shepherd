# tui-setup: set up providers from chat

Adding a service meant editing YAML and exporting a key before starting chat, and chat would not start without one.

## Goal

A person can add a model service from inside chat and use it at once.

## Requirements

- R1: **Panel.** `/setup` offers the ChatGPT sign-in, the OpenAI, Anthropic, Google, Ollama Cloud and OpenRouter keys, and another OpenAI-compatible server by address.
- R2: **Secret field.** A typed key is masked and reaches no history, session log, model request text or config file.
- R3: **Saving.** Keys are kept in an owner-only file under the home directory; the entry is added to `~/.shepherd.yaml` without rewriting the rest, and only if the result still loads.
- R4: **Binding.** A saved key is sent only to the address it was saved for; an environment variable wins over it.
- R5: **At once.** The service is added to the running chat and its models are offered; `/setup remove` forgets a key.
- R6: **Starting.** Chat opens when the default provider cannot be used, and adds the providers of `~/.shepherd.yaml` to a project config.
- R7: Untested code: `src/chat/tui.tsx`.
- R8: Untested code: `src/index.ts`.

## Out of scope

- Encrypting the key file or using the system keychain.
- Changing the default provider.
- Using saved keys in the gate differently from environment keys.

## Expected places

- src/providers/keys.ts
- src/providers/setup.ts
- src/providers/index.ts
- src/chat/setup-panel.ts
- src/chat/tui.tsx
- src/index.ts
- tests/tui-setup.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.
- A4: A run of the real screen shows the key never appears on it.

## Risks

- The key file is readable by anything that runs as the user.
- A project config now sees the person's providers in chat.