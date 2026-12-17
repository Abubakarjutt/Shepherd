/**
 * Built-in skills — the harness's out-of-the-box capabilities, embedded so they
 * are available in every workspace (no `.shepherd/skills/` needed) and ship with
 * the package (the `files` field bundles `src`). Workspace / Claude-Code skills
 * override these by name. Each is a focused workflow guide in the skill format:
 * name, one-line description, markdown body.
 */

export interface BuiltinSkill {
  name: string;
  description: string;
  content: string;
}

export const BUILTIN_SKILLS: ReadonlyArray<BuiltinSkill> = [
  {
    name: "review",
    description: "Review code changes for correctness, clarity, and risk before merging.",
    content: `Review the current changes (or a specified diff) before merging.

1. Read the diff and understand what changed and why.
2. Check correctness: logic errors, edge cases, broken assumptions.
3. Check clarity: naming, structure, dead code, consistency with the repo's style.
4. Check risk: side effects, missing tests, security or performance concerns.
5. Report findings grouped by severity (blocker / should-fix / nit), citing file:line.

Do not change code during a review unless asked — report, then wait for direction.`,
  },
  {
    name: "test",
    description: "Add or improve tests for the requested code, matching the repo's framework.",
    content: `Add or improve tests for the requested code.

1. Read the target code and identify behavior worth testing (inputs, outputs, edge cases, errors).
2. Follow the repo's existing test framework and conventions — find existing tests and match their style.
3. Write tests that would fail on a bug and pass on correct code. Cover happy path, edge cases, and failures.
4. Run the tests and confirm they pass. Never weaken, skip, or rewrite tests to make them green.

Report what you tested and the actual test result.`,
  },
  {
    name: "refactor",
    description: "Improve code structure without changing behavior, verified by tests.",
    content: `Improve code structure without changing behavior.

1. Read the target code and identify the smell (duplication, long functions, unclear names, tight coupling).
2. Make the smallest change that improves structure. Preserve behavior exactly.
3. Run tests/typecheck after each change to confirm nothing broke.

If a refactor would change behavior, stop and ask — that is a feature change, not a refactor.`,
  },
  {
    name: "debug",
    description: "Investigate and fix a bug systematically, from root cause, verified.",
    content: `Investigate and fix a bug systematically.

1. Reproduce: run the failing case and observe the actual error/behavior.
2. Localize: read the relevant code, form a hypothesis, and confirm it before changing anything.
3. Fix the root cause — do not patch symptoms or special-case the error.
4. Verify: re-run the failing case and the surrounding tests. Confirm the fix and no regressions.

Explain the root cause and what you changed. Never claim fixed without observing the fix.`,
  },
  {
    name: "document",
    description: "Add or improve doc comments and docs, matching the repo's style.",
    content: `Add or improve documentation for the requested code.

1. Read the code and understand what it does, its inputs/outputs, and non-obvious behavior.
2. Add doc comments explaining why and the edge cases — not just restating the code.
3. Match the repo's existing documentation style and language.
4. Verify the code still compiles/typechecks after your changes.

Keep documentation accurate and concise. Remove stale comments you encounter.`,
  },
  {
    name: "plan",
    description: "Break a task into a concrete, verifiable plan before writing code.",
    content: `Break a task into a concrete implementation plan before writing code.

1. Read the relevant code and understand the current state.
2. List the steps needed, each small and verifiable.
3. Note risks, dependencies, and what could break.
4. Present the plan and wait for approval before implementing.

Do not start editing until the plan is approved. Prefer the smallest change that solves the problem.`,
  },
];