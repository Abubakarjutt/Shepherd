# concise-screen: the chat screen prints only what is needed

The user found the screen too noisy: model reasoning, running commentary and long system messages.

## Goal

A screen with the tool log and the answer, and little else.

## Requirements

- R1: **No reasoning.** Reasoning text is not shown; the status line says the model is thinking. This replaces live-turn R2.
- R2: **Short stream.** While a reply streams, only the last 4 rows of the current step are drawn, dim; the finished reply is printed whole.
- R3: **Short messages.** The masthead states version, model and workspace; a saved rule is one line.
- R4: **Short replies.** The chat prompt asks for brief answers without narration between tool calls.

## Out of scope

- Cutting the finished reply.
- The to-do panel and tool rows.
- `/think`, which still sets the level.

## Expected places

- src/chat/tui.tsx
- src/chat/prompt.ts
- tests/tui-midturn.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- A model may ignore the request to be brief.