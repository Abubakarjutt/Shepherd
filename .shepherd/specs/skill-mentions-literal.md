# skill-mentions-literal: a skill file cannot attach files

The user decided that an @file written inside a skill stays literal, like command templates and server prompts.

## Goal

Running a skill attaches only the files named in the line the user typed.

## Requirements

- R1: **Literal skill text.** A skill turn passes the typed line as the mention source, so the skill body is never scanned.

## Out of scope

- What the agent reads with its own tools while following a skill.

## Expected places

- src/chat/tui.tsx
- tests/open-items.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- A skill that relied on @file to include a reference file now has to ask the agent to read it.