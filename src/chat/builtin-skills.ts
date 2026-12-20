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
    description: "Use when reviewing code changes for correctness, clarity, and risk before merging.",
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
    description: "Use when adding or improving tests for code, matching the repo's framework.",
    content: `Add or improve tests for the requested code.

1. Read the target code and identify behavior worth testing (inputs, outputs, edge cases, errors).
2. Follow the repo's existing test framework and conventions — find existing tests and match their style.
3. Write tests that would fail on a bug and pass on correct code. Cover happy path, edge cases, and failures.
4. Run the tests and confirm they pass. Never weaken, skip, or rewrite tests to make them green.

Report what you tested and the actual test result.`,
  },
  {
    name: "refactor",
    description: "Use when improving code structure without changing behavior, verified by tests.",
    content: `Improve code structure without changing behavior.

1. Read the target code and identify the smell (duplication, long functions, unclear names, tight coupling).
2. Make the smallest change that improves structure. Preserve behavior exactly.
3. Run tests/typecheck after each change to confirm nothing broke.

If a refactor would change behavior, stop and ask — that is a feature change, not a refactor.`,
  },
  {
    name: "debug",
    description: "Use when investigating and fixing a bug systematically, from root cause, verified.",
    content: `Investigate and fix a bug systematically.

1. Reproduce: run the failing case and observe the actual error/behavior.
2. Localize: read the relevant code, form a hypothesis, and confirm it before changing anything.
3. Fix the root cause — do not patch symptoms or special-case the error.
4. Verify: re-run the failing case and the surrounding tests. Confirm the fix and no regressions.

Explain the root cause and what you changed. Never claim fixed without observing the fix.`,
  },
  {
    name: "document",
    description: "Use when adding or improving doc comments and docs, matching the repo's style.",
    content: `Add or improve documentation for the requested code.

1. Read the code and understand what it does, its inputs/outputs, and non-obvious behavior.
2. Add doc comments explaining why and the edge cases — not just restating the code.
3. Match the repo's existing documentation style and language.
4. Verify the code still compiles/typechecks after your changes.

Keep documentation accurate and concise. Remove stale comments you encounter. Never document behavior you have not verified in the code.`,
  },
  {
    name: "plan",
    description: "Use when breaking a task into a concrete, verifiable plan before writing code.",
    content: `Break a task into a concrete implementation plan before writing code.

1. Read the relevant code and understand the current state.
2. List the steps needed, each small and verifiable.
3. Note risks, dependencies, and what could break.
4. Present the plan and wait for approval before implementing.

The plan is complete when every step has a verifiable check and the user has approved it. Do not start editing until the plan is approved. Prefer the smallest change that solves the problem.`,
  },
  {
    name: "verify-app",
    description: "Use when you need to run the real software end-to-end before claiming it works.",
    content: `Give the work a way to run the REAL software before scaling — verification is the slowest, unskippable step.

## Process

1. Interview the repo: read package.json / Makefile / docker-compose / README / CI config to find how the app launches, what it exposes (CLI, server, tests), and what proves it works.
2. Generate a verification skill file at .shepherd/skills/verify-<app>.md with exactly four sections:
   - Launch: the exact command(s) that start the app or test suite.
   - Drive: the exact command(s) that exercise the changed behavior (a real request, a real run — not a mock of itself).
   - Evidence: what observable output proves success (exit code, specific line, artifact) and what proves failure.
   - Cleanup: how to stop what you started (process ids, containers, ports) — never leave the workspace dirty.
3. Execute the skill ONCE, end-to-end: launch → drive → capture evidence → cleanup. Report the actual observed output.
4. If any step fails, STOP and report the failure with the observed output — do not paper over it with a passing unit test alone.

## Red flags

- "The tests pass, so the app works" — a green unit test is not a running software.
- A verification skill with no evidence section: a dimension with no observable command is an aspiration, not a constraint.
- Cleaning up by killing processes you did not start.

## Verification

The run is complete only when you have observed: the launch command's output, the drive command's output, and the evidence check — all captured verbatim.`,
  },
  {
    name: "author-a-skill",
    description: "Use when writing or improving a skill: anatomy, anti-rationalization, and lint.",
    content: `Author a skill as a workflow, not an essay. The description is a TRIGGER (when to reach for it), not a summary.

## Anatomy (every section, in order)

1. Overview — what this skill does, in two sentences.
2. When to Use — the trigger: concrete situations that should load this skill; also when NOT to.
3. Process — numbered imperative steps. Each step produces an observable result.
4. Common Rationalizations — the exact lies the agent will tell to skip a step ("it's a one-liner", "tests can be backfilled later", "it works on my machine"), each answered with the rule that overrides it.
5. Red Flags — observable signs the skill is being gamed; each ends with an imperative STOP condition.
6. Verification — the checkable completion criterion: the command or artifact that proves done. Never a duration ("after N minutes", "sprint backlog") — time-based criteria are aspirations, not constraints.

## Rules

- Push constraints into deterministic structure (a command, a lint, a gate); prose is the last resort.
- Build the skill from an OBSERVED failure: pressure-case the exact rationalization you saw, not a generic one.
- Before editing a skill, read the newest retrospectives in \`.shepherd/retros/\` — a skill edit is built from an observed session failure, not a guess. \`shepherd retro\` writes them.
- Write model-neutrally: no workaround tuned to one model's failures — skills validated against one model make stronger models worse. Write the procedure, not the workaround.
- One skill, one job. A skill that does three things is three skills.

## Red flags → STOP

- The description summarizes the content instead of triggering on a situation → STOP, rewrite the description.
- A completion criterion with no command → STOP, add the command or cut the criterion.
- Prose explaining WHY a rule matters with no rule → STOP, state the rule first.

## Verification

Run \`shepherd lint-skills\` (or the lintSkill function) on the new skill: zero errors, and every builtin/workspace skill passes before commit.`,
  },
];
