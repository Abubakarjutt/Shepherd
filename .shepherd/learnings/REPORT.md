# Harness learnings report

Folded from .shepherd/learnings/findings.jsonl — 3 records, 2 resolves, 0 malformed lines skipped.

## Open findings

### 1. bug · tools/glob — Glob patterns with dot-prefixed path segments (e.g. ".shepherd/docs/*") return "no files matched" even when matching files exist, misleadingly suggesting the directory is empty.
- 1 occurrence · first 2026-12-28T19:19:15.900Z · last 2026-12-28T19:19:15.900Z
  - LF-a1cfec92aa05 (model, session 5a7e9f41-1449-48ac-afbc-dabaf2087d14, 2026-12-28T19:19:15.900Z): Expected glob(pattern=".shepherd/docs/*", path=".") to list the docset files. Got "no files matched \".shepherd/docs/*\"" while .shepherd/docs contains PRD.md, DESIGN.md, PLAN.md — proven by glob(path=".shepherd/docs", pattern="*") returning all three, and `ls -la .shepherd` showing the docs dir. Same failure at the parent level: glob(pattern=".shepherd/*", path=".") returned no matches despite ~90 files under .shepherd (specs/, learnings/, sessions/). A scoped `path` search works; only a dot segment inside the pattern fails. This misleads agents into believing dot-directory content (.shepherd docs/specs) doesn't exist.

## Recurrence watch

No recurrence — no fix has failed to stick.

## Resolved / won't fix (recent 20)

- LF-7a9f23fcaeb8 · resolved · 2026-12-28T11:04:25.262Z — docs now state the real dedupe scope: ids cover the timestamp, same-timestamp duplicates collapse, later re-records append new occurrences (recurrence counts them): recordFinding.ts header + description, learning.ts header/findingId/recordFinding comments (learning-docs-accuracy)
- LF-13f7f5eb6c44 · resolved · 2026-12-28T11:04:25.180Z — docs now describe collect/hook as turn-defect telemetry (failed turns plus completed-with-reason turns): README Other commands, --help learn entry, cmdLearn docstring, learning.ts header (learning-docs-accuracy)

## Telemetry summary

- by source: telemetry 0 · model 3 · user 0
- by kind: bug 2 · shortcoming 1 · gap 0

## Improvement

Each open finding is harness-improvement work: write a spec at .shepherd/specs/<id>.md and land it through the spec-first flow (spec PR → gate → merge → feature PR → gate → merge), then record the resolution with `shepherd learn resolve <id> --note "<what fixed it>"`. A recurrence after a resolve means the fix did not stick — re-open the spec.