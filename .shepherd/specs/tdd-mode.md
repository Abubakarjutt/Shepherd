# TDD Mode

## Goal

Implement Test-Driven Development (TDD) workflow enforcement in Shepherd: write tests BEFORE code, write code to pass those tests, and on test failure fix the code (never modify the tests).

## Requirements

- R1: Add a `tdd` config section with an `enabled` boolean flag, following the `docs` config pattern
- R2: Add a `tddMandate` function in src/chat/prompt.ts that generates TDD workflow instructions when enabled
- R3: The TDD mandate must instruct: "Write tests FIRST, then write code to pass them. If a test fails, fix the code — never modify the test."
- R4: Integrate the TDD mandate into the chat system prompt (alongside docsMandate when both are enabled)
- R5: The TDD mandate should include pinned markers "TDD" and "tests-first" that tests can assert presence/absence
- R6: Add config validation for the `tdd` section in src/config/index.ts
- R7: Add the `tdd` key to TOP_LEVEL_KEYS in src/config/index.ts
- R8: Add tests for TDD mandate presence/absence based on config
- R9: The TDD mandate should be additive to the existing "test-driven" language in docsMandate (not replace it)

## Out of scope

- Tool-level enforcement (detecting test-first vs code-first via file write order) — this is prompt-based guidance
- Automatic test generation or test suite validation
- Modifying the test-integrity gate (already prevents test weakening)
- Changing the task runner or gate pipeline

## Expected places

- src/types.ts
- src/config/index.ts
- src/chat/prompt.ts
- src/chat/session.ts
- tests/config.test.ts
- tests/tdd-mandate.test.ts

## Acceptance checks

- A1: Config with `tdd: { enabled: true }` loads without error
- A2: Config with `tdd: { enabled: false }` loads without error
- A3: Config with invalid tdd keys throws ConfigError
- A4: tddMandate returns null when tdd is undefined or disabled
- A5: tddMandate returns mandate text when tdd is enabled
- A6: Mandate text contains "TDD" and "tests-first" markers
- A7: Mandate is integrated into chat system prompt when enabled
- A8: All existing tests pass

## Risks

- **R1 risk**: Adding a new top-level config key could break existing configs if not validated properly — mitigation: strict validation following existing patterns
- **R2 risk**: TDD mandate could conflict with docsMandate's "test-driven" language — mitigation: make TDD mandate additive, not replacing
- **R3 risk**: Prompt-based enforcement relies on model compliance — mitigation: this is guidance, not hard enforcement; test-integrity gate already prevents test weakening mechanically