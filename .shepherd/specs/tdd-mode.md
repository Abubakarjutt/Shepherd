# TDD Mode

## Goal

Implement Test-Driven Development (TDD) workflow enforcement in Shepherd: write tests BEFORE code, write code to pass those tests, and on test failure fix the code (never modify the tests).

## Requirements

- **R1**: Add a `tdd` config section with an `enabled` boolean flag, following the `docs` config pattern
- **R2**: Add a `tddMandate` function in src/chat/prompt.ts that generates TDD workflow instructions when enabled
- **R3**: The TDD mandate must instruct: "Write tests FIRST, then write code to pass them. If a test fails, fix the code — never modify the test."
- **R4**: Integrate the TDD mandate into the chat system prompt (alongside docsMandate when both are enabled)
- **R5**: The TDD mandate should include pinned markers "TDD" and "tests-first" that tests can assert presence/absence
- **R6**: Add config validation for the `tdd` section in src/config/index.ts
- **R7**: Add the `tdd` key to TOP_LEVEL_KEYS in src/config/index.ts
- **R8**: Add tests for TDD mandate presence/absence based on config
- **R9**: The TDD mandate should be additive to the existing "test-driven" language in docsMandate (not replace it)

## Out of scope

- Tool-level enforcement (detecting test-first vs code-first via file write order) — this is prompt-based guidance
- Automatic test generation or test suite validation
- Modifying the test-integrity gate (already prevents test weakening)
- Changing the task runner or gate pipeline

## Expected places

- src/types.ts: Add TddConfig interface and add `tdd?: TddConfig` to ShepherdConfig
- src/config/index.ts: Add TDD_KEYS set, validate tdd section, add "tdd" to TOP_LEVEL_KEYS
- src/chat/prompt.ts: Add tddMandate function, integrate into prompt assembly
- tests/config.test.ts: Add tests for TDD config validation
- tests/chat.test.ts or tests/prompt.test.ts: Add tests for TDD mandate presence/absence

## Acceptance checks

- Config with `tdd: { enabled: true }` loads without error
- Config with `tdd: { enabled: false }` loads without error
- Config with invalid tdd keys throws ConfigError
- tddMandate returns null when tdd is undefined or disabled
- tddMandate returns mandate text when tdd is enabled
- Mandate text contains "TDD" and "tests-first" markers
- Mandate is integrated into chat system prompt when enabled
- All existing tests pass (1696+ pass)

## Risks

- **R1 risk**: Adding a new top-level config key could break existing configs if not validated properly — mitigation: strict validation following existing patterns
- **R2 risk**: TDD mandate could conflict with docsMandate's "test-driven" language — mitigation: make TDD mandate additive, not replacing
- **R3 risk**: Prompt-based enforcement relies on model compliance — mitigation: this is guidance, not hard enforcement; test-integrity gate already prevents test weakening mechanically