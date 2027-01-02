# chat-screen-render-tests

## Goal

The chat screen's nine test files all exercise pure helpers — none mounts the ChatApp screen itself, so the wiring that turns a session into a rendered terminal frame (brand header, model · provider line, input prompt) has no automated coverage. Add rendering tests: ink-testing-library mounts ChatApp with the MockProvider seam and asserts the first frame shows the brand header, the model · provider line, and the input prompt.

## Requirements

- R1: Add ink-testing-library 4.0.0 as a devDependency — package.json and bun.lock carry the change.
- R2: Add tests/tui-render.test.ts: mounts ChatApp with React.createElement (no JSX — tsconfig typechecks tests/**/*.ts only) using a MockProvider-backed ChatSession, an empty bridge, and the props launchChat uses; each test unmounts after asserting.
- R3: The initial frame carries the brand line ("✻ shepherd"), the model · provider line ("claude-opus-5-5 · mock"), and the cwd path.
- R4: The initial frame carries "/help for commands" and the "❯" input prompt.
- R5: A persisted=true mount omits "history not saved" from the frame; the non-persistent mount shows it.
- R6: Verification: `bun run test`, `bun run typecheck`, `bun run lint` pass with the new tests included.

## Out of scope

- Keyboard-driven input behavior (typing, sending, slash commands) — the nine pure-helper suites cover the helpers; rendering tests stay on mount.
- Streaming rendering, setup-panel rendering, provider-switching UI, theme-palette assertions.
- Any change to src/chat/tui.tsx or src/chat/session.ts — mounting uses the existing exported ChatApp and MockProvider seam.
- Changing the test runner or tsconfig.

## Expected places

- package.json
- bun.lock
- tests/tui-render.test.ts

## Acceptance checks

- A1: `bun run test` passes with the new rendering tests included; the suite grows by the mount tests.
- A2: `bun run typecheck` (tsc --noEmit) passes — the test file is plain .ts inside the typecheck include.
- A3: `bun run lint` passes.
- A4: Frames assert the brand line, the model · provider line, the cwd path, "/help for commands" and "❯"; the persisted mount omits "history not saved".

## Risks

- Risk 1 (dual React): mounting ChatApp under ink-testing-library fails with "Invalid hook call" when react resolves from two node_modules copies — cross-directory absolute imports caused this while probing; the test lives inside the repo so every import resolves one node_modules (verified with a worktree probe that rendered the frame).
- Risk 2 (unmaintained dep): ink-testing-library 4.0.0 is pinned (last publish 2024-05-22), zero runtime dependencies, peer only @types/react >=18 — compatible with ink 8.0.0 / React 19.3.1; a future ink upgrade may require re-pinning.
- Risk 3 (mount side effects): ChatApp reads stdin through ink hooks and installs the bridge on mount; the render seam supplies fake stdin/stdout and the MockProvider queue stays empty, so no provider step runs during mount — no hangs, and each test unmounts to avoid leaking instances.