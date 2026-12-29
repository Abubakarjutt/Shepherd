# Harness learnings report

Folded from .shepherd/learnings/findings.jsonl — 3 records, 3 resolves, 0 malformed lines skipped.

## Open findings

No open findings — every recorded issue is resolved or won't-fix.
## Recurrence watch

No recurrence — no fix has failed to stick.

## Resolved / won't fix (recent 20)

- LF-a1cfec92aa05 · resolved · 2026-12-29T08:13:40.239Z — Fixed by glob-dot-prefix (spec #177 → 5523470, feature #178 → 8ca6640): pattern-aware walker descent — a pattern whose literal segments name a skipped directory (e.g. ".shepherd/docs/*") unlocks it for glob and grep; generic scans stay quiet; both descriptions disclose .shepherd and the explicit-targeting exception; two new fixture tests pin the behavior (1600 pass local).
- LF-7a9f23fcaeb8 · resolved · 2026-12-28T11:04:25.262Z — docs now state the real dedupe scope: ids cover the timestamp, same-timestamp duplicates collapse, later re-records append new occurrences (recurrence counts them): recordFinding.ts header + description, learning.ts header/findingId/recordFinding comments (learning-docs-accuracy)
- LF-13f7f5eb6c44 · resolved · 2026-12-28T11:04:25.180Z — docs now describe collect/hook as turn-defect telemetry (failed turns plus completed-with-reason turns): README Other commands, --help learn entry, cmdLearn docstring, learning.ts header (learning-docs-accuracy)

## Telemetry summary

- by source: telemetry 0 · model 3 · user 0
- by kind: bug 2 · shortcoming 1 · gap 0

## Improvement

Each open finding is harness-improvement work: write a spec at .shepherd/specs/<id>.md and land it through the spec-first flow (spec PR → gate → merge → feature PR → gate → merge), then record the resolution with `shepherd learn resolve <id> --note "<what fixed it>"`. A recurrence after a resolve means the fix did not stick — re-open the spec.