# glob-dot-prefix: glob and grep reach skipped directories when the pattern explicitly targets them

The harness's second dogfood run of the learning loop (session 5a7e9f41, 2026-12-28) recorded LF-a1cfec92aa05 (bug): root-level glob patterns whose literal segments name a dot-prefixed directory the walker skips — e.g. ".shepherd/docs/*" — return "no files matched" even when matching files exist, misleadingly suggesting the directory is empty. Verified cause: walkWorkspaceFiles skips any directory whose bare name is in SCAN_SKIP_DIRS (node_modules, .git, dist, build, coverage, .shepherd — .shepherd entered the set in 7175c1a when the tools landed), so a root scan never reaches anything under .shepherd and the pattern has nothing to match. Bun.Glob itself is not at fault: literal dot segments match fine (".shepherd/docs/*" vs ".shepherd/docs/PRD.md" → true). The tool descriptions also omit .shepherd from their disclosed skip lists — a docs-vs-behavior mismatch — and grep shares the same walker (its glob filter is applied after the scan), so it carries the identical twin defect. A scoped path (path=".shepherd/docs") works because the walk starts inside the directory, but that workaround is undiscoverable from the root-level failure. This spec makes explicit targeting work for both tools while generic scans stay quiet.

## Goal

The glob tool and the grep tool search inside a skipped directory when their pattern (glob: the pattern; grep: the glob filter) explicitly names that directory as a literal path segment — ".shepherd/docs/*" from the workspace root lists the files under .shepherd/docs, and grep with glob filter ".shepherd/*.md" searches .shepherd contents. Generic scans ("**/*.ts", unfiltered grep) remain quiet: skipped directories stay skipped, so session transcripts, run rollouts and index files never pollute normal results or crowd the scan budget. Both descriptions disclose the full skip set including .shepherd and state the explicit-targeting exception. Every output string, ordering rule, cap and symlink rule is unchanged.

## Requirements

- R1: **Pattern-aware walker** (src/tools/index.ts). walkWorkspaceFiles gains an optional set of explicitly-targeted directory names; a directory whose bare name is in SCAN_SKIP_DIRS is descended into only when that name is in the set. With no explicit targeting (the default) the walk is exactly as before. Unlocking is by directory name at any depth — the same granularity as the existing skip check — and the pattern matcher still filters the results.
- R2: **Glob derives targeting from its pattern** (src/tools/index.ts). The literal segments of the pattern — segments containing none of * ? [ ] { — whose names are in SCAN_SKIP_DIRS unlock that name for the walk. ".shepherd/docs/*" unlocks .shepherd; "**/*.ts" and "src/*.md" unlock nothing. The file-target branch (no walker) is untouched.
- R3: **Grep derives targeting from its glob filter** (src/tools/index.ts). When a non-empty glob filter is present, its literal segments unlock skip names the same way before the scan runs; grep without a filter scans exactly as before and stays quiet about .shepherd. The filter's post-scan keep/match logic is unchanged.
- R4: **Descriptions disclose the full skip set and the exception** (src/tools/index.ts). The glob and grep descriptions list node_modules, .git, dist, build, coverage and .shepherd as skipped, and state that a pattern explicitly targeting inside a skipped directory (glob: a literal segment naming it, e.g. ".shepherd/docs/*"; grep: the glob filter, e.g. ".shepherd/*.md") does search it. The rest of both descriptions is unchanged.
- R5: **New tests pin the fix** (tests/tools.test.ts). Fixture-only tests: an explicit dot-target glob from the workspace root lists the files under .shepherd; an explicit grep glob filter finds matches inside .shepherd; a generic glob and an unfiltered grep still return nothing under .shepherd; both descriptions carry the new wording. No existing test is edited — the 'no files matched' message and every pinned output string are untouched.
- R6: **No behavior changes anywhere else.** Result sorting, the MAX_GLOB_RESULTS truncation note, the MAX_SCAN_FILES cap and scan-capped note, the grep deadline, binary/oversized skips, symlink rules, file-target matching, and every output string are unchanged.

## Out of scope

- Removing .shepherd (or any other directory) from SCAN_SKIP_DIRS wholesale — session transcripts, run rollouts and index files would then pollute generic scans and crowd the MAX_SCAN_FILES budget.
- The code-index skip set in src/index/store.ts — indexing harness state as code is not wanted, and its "matches the tools' SCAN_SKIP_DIRS" comment stays accurate because the set itself is unchanged.
- Bun.Glob dotfile matching semantics (dot:false) — the matcher already handles literal dot segments and ** crossing dot directories; untouched.
- README or --help changes — neither documents the skip set.
- Changing the 'no files matched' message or adding hints to it — it stays exactly as-is (pinned by an existing test); honesty is carried by the descriptions instead.

## Expected places

- src/tools/index.ts
- tests/tools.test.ts

## Acceptance checks

- A1: In a fixture workspace with files under .shepherd/docs, glob(pattern=".shepherd/docs/*", path=null) lists those files, and the scoped-path form (path=".shepherd/docs", pattern="*") keeps working.
- A2: grep with glob filter ".shepherd/*.md" finds matches inside .shepherd files, and grep without a filter finds nothing under .shepherd.
- A3: Generic scans stay quiet: "**/*.ts" from the root and an unfiltered grep return no paths under .shepherd in the fixture.
- A4: Both tool descriptions mention .shepherd among the skipped directories and state the explicit-targeting exception.
- A5: bun run test, bun run typecheck and bun run lint all pass; the diff touches only the two Expected places and edits no existing test.

## Risks

- Explicitly-targeted scans of .shepherd include session/run files; cost is bounded by MAX_SCAN_FILES, the 1MB/binary skips and the grep deadline, and generic scans stay quiet so day-to-day noise is unchanged.
- Name-based unlocking descends into same-named directories at any depth (e.g. a pattern naming .shepherd unlocks every .shepherd directory); the matcher still filters results, so correctness is preserved at the cost of extra walk work in rare cases.
- The descriptions are model-visible; no test pins description text today and the new wording is a superset of the old claims, but the explicit-targeting examples are what keep models from re-hitting the misleading empty result.
- Brace/character-class segments (e.g. "{.shepherd,dist}/**") do not unlock by design — the literal-only rule is conservative and documented by the description's "explicitly targets" wording.