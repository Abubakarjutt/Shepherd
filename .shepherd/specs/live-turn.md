# live-turn: a long turn shows its work, and thinking and window can be set from chat

A local reasoning model ran for minutes with nothing on screen but "thinking…": tool rows appeared at turn end and its reasoning was dropped. Thinking level and context window could not be set from chat, and the window was assumed to be 200000 tokens.

## Goal

A running turn is visibly working, and the user controls how hard the model thinks.

## Requirements

- R1: **Live log.** Each tool row prints when its call finishes.
- R2: **Reasoning.** `reasoning_content` and `reasoning` stream deltas show dim while the model thinks, at most the last 10 rows, and never enter the message.
- R3: **Effort.** An openai-kind provider takes `reasoningEffort: low|medium|high|xhigh`, sent as `reasoning_effort`; `/think` shows or overrides it for the run.
- R4: **Window.** Without a configured `contextWindow`, chat uses the served model's window from startup; `/context <tokens>` shows or overrides it.
- R5: **Config.** The repo sets Splash to `medium`.

## Out of scope

- Thinking controls for Anthropic providers.
- Saving `/think` or `/context` to config.
- Starting or loading models on a server.

## Expected places

- src/types.ts
- src/config/index.ts
- src/providers/types.ts
- src/providers/openai.ts
- src/providers/index.ts
- src/chat/session.ts
- src/chat/tui.tsx
- tests/live-turn.test.ts
- tests/config.test.ts
- README.md
- .shepherd.yaml

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- A server that rejects `reasoning_effort` or a level fails the turn with its error; `/think default` removes an override but not a configured level.