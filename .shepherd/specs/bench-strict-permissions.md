# bench-strict-permissions: deny the search and index tools in the four long tasks

The four long bench tasks (site-audit, rule-book, deep-audit, complex-rules) exist to
exercise history management under a large prompt window: the agent may read files only
through read_file, one file at a time, so reading does not fit comfortably in the window
and the task forces trim and repeat paths. The spec bench-harder states this in its
requirement R2: "Permissions leave no search or shell way to read files". The permissions
of these tasks deny grep and the task tool and deny shell reads, but they do not deny the
agent's indexing tools glob, find_code and file_api. An agent can still use those tools to
enumerate and read files across many paths at once, which defeats the task design. This
change denies glob, find_code and file_api in each of the four long tasks so read_file is
the only way to read files, honoring bench-harder R2 in all four tasks rather than only
blocking search and shell.

## Goal

Make read_file the only way to read files in the four long bench tasks by denying the
glob, find_code and file_api tools, so bench-harder R2 (no search or shell way to read)
holds for site-audit, rule-book, deep-audit and complex-rules alike.

## Requirements

- R1: deep-audit permissions.json gains three resourceless deny rules, actions glob, find_code and file_api, appended to the existing array.
- R2: complex-rules permissions.json gains the same three resourceless deny rules, actions glob, find_code and file_api, appended to the existing array.
- R3: site-audit permissions.json gains the same three resourceless deny rules, actions glob, find_code and file_api, appended to the existing array.
- R4: rule-book permissions.json gains the same three resourceless deny rules, actions glob, find_code and file_api, appended to the existing array.
- R5: No existing rule in any of the four files changes; only the three new rules are added.
- R6: Changes existing tests: `tests/bench.test.ts` — the read_file-only test gains assertions that each of glob, find_code and file_api is denied for all four tasks.
- R7: The four permissions.json files remain valid JSON and parse via parsePermissionRules without throwing.

## Out of scope

- Modifying task fixtures (generate.py, check.py, verify.py, prompt.txt, filler.py).
- Changing bench/run.ts or the task discovery.
- Changing the number of tasks or any other task's permissions.

## Expected places

- bench/tasks/deep-audit/permissions.json
- bench/tasks/complex-rules/permissions.json
- bench/tasks/site-audit/permissions.json
- bench/tasks/rule-book/permissions.json
- tests/bench.test.ts

## Acceptance checks

- A1: `bun run test` passes with the new assertions confirming glob, find_code and file_api are denied for all four long tasks.
- A2: A live bench run of the four long tasks still completes after the stricter permissions, confirming read_file alone suffices.

## Risks

- The agent may complete a long task more slowly with only read_file, raising the turn count and time; this is the intended behavior and the tasks are designed for it.
- If a task's reference answer or check relies on an indexing tool, the change would break it; the checks read files through read_file and python3 verify.py, so they are unaffected.