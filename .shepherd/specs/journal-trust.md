# journal-trust: cross-checking the findings journal against session logs

The learning loop records findings from three sources — telemetry (live hook + `collect` backfill), model (`record_finding`), and manual (`learn record`) — but the journal itself is never checked: entries claim a provenance (sessionId, evidence) and nothing verifies that the claimed provenance actually exists in the session logs. Research on agent journal trustworthiness (Agent journals & retrospectives, 2026) shows that journals carrying entries without supporting evidence lose trust — readers discount supported findings along with the unsupported ones. This spec adds a deterministic audit: cross-reference every finding against the session log it claims, flag entries whose support is absent or whose log is missing, and surface the result through `shepherd learn audit` and a "Journal trust" section in the deterministic report. No model calls — the audit is pure cross-referencing.

## Goal

Give the harness journal a trustworthiness signal: deterministically cross-check every finding against the session log it claims as provenance, flag entries that are unsupported or unverifiable, and surface the result through `shepherd learn audit` and the deterministic report.

## Requirements

- R1: **auditJournal(cwd)** — in src/loop/learning.ts, cross-reference every finding record in the journal (resolve events carry no session claim and are skipped). A record whose source is "user" or that lacks a sessionId is EXEMPT — manual records are backed by the person's own CLI invocation. For a session-attributed record the claimed log is `.shepherd/sessions/<sessionId>.jsonl`, the path built directly (never through sessionFile, which throws): a sessionId that does not match /^[A-Za-z0-9][A-Za-z0-9_-]*$/ or a log file that is missing or unreadable flags `session-missing` — unverifiable. A telemetry record derives the turn status from its summary ("turn ended: completed with a settle reason" → completed; "turn ended: <status>" where <status> is a known turn status → that status; anything else → `summary-mismatch` — contradicted) and is supported by a `turn.end` marker in the claimed session whose `at` exactly matches the record timestamp and whose `status` equals the derived status — absent, `no-turn-marker` — contradicted. A model record is supported by a `record_finding` tool_use block in a `message` event of the claimed session — ANY block whose kind matches exactly and whose component/summary/evidence compare as trimmed strings (the tool trims before recording; the journal stores the trimmed values) — no match, `no-tool-call` — contradicted. The audit never throws: malformed journal lines and malformed session lines are skipped. It returns an exported `AuditResult` { total, checked, supported, unverifiable, contradicted, exempt, flags } where checked = supported + unverifiable + contradicted and total = checked + exempt; each flag is an exported `AuditFlag` { id, source, reason, detail } with reason one of the exported `AuditFlagReason` union "session-missing" | "summary-mismatch" | "no-turn-marker" | "no-tool-call".
- R2: **CLI `shepherd learn audit`** — src/index.ts runs the audit and prints a summary line (`journal trust: N records — N supported · N unverifiable · N contradicted · N exempt`); a journal with zero records prints `journal trust: no findings recorded` instead. Then one line per flag (`<id> · <source> · <reason> — <detail>`); when there are no flags, one line — `no session-attributed findings to verify` when no record was session-attributed, otherwise `all session-attributed findings verify against their session logs`. Exit 0 — the audit is informational and does not gate. The usage line becomes `shepherd learn [collect|audit|list|search|record|resolve|procedure]`, and the learn help text gains the audit description while preserving every asserted phrase verbatim.
- R3: **Report section** — renderReport adds a "## Journal trust" section between "## Telemetry summary" and "## Improvement": a bullet summary line, then one line per flag, or the clean line when there are no flags (`no session-attributed findings to verify` when no record was session-attributed, otherwise `all session-attributed findings verify against their session logs`). The section is deterministic (same journal + same session logs → same report); the existing empty-journal early return is unchanged — no trust section.
- R4: **Docs** — README.md documents `learn audit` beside the existing learn commands; no heading loses its content.
- R5: **Tests** — the audit (supported telemetry via an exact turn.end marker, supported model via an any-matching tool_use block, session-missing, malformed sessionId, summary-mismatch, no-turn-marker, no-tool-call, user/no-session exemptions, malformed session lines tolerated), the CLI subcommand (summary + flag output, exit 0, usage line), and the report section (presence, determinism, clean line, empty journal unchanged) are covered by NEW test blocks in tests/learning.test.ts reusing the existing freshDir/writeSessionLog/runCli helpers; zero live API calls.
- R6: **Changes to existing tests:** none — the existing report and help assertions use toContain and the new section and help additions preserve every asserted phrase; no existing test line changes.

## Out of scope

- Auditing the procedures journal — procedures.jsonl gets the same treatment in a later iteration.
- Automatic remediation: the audit flags, it never edits, deletes, or resolves journal entries.
- Gate integration: the audit changes no gate verdict — it is a trust signal for the person and the report.
- Semantic verification of evidence text — the cross-check is structural (marker presence, tool-call field match).
- Tracking session logs in git — logs stay local-only; a fresh clone renders session-attributed findings unverifiable, and the report says so honestly.
- Changes to record_finding, record_procedure, retrieval, known-issues injection, or the live telemetry hook.

## Expected places

- src/loop/learning.ts
- src/index.ts
- tests/learning.test.ts
- README.md

## Acceptance checks

- A1: auditJournal supports telemetry records against an exact turn.end marker (status derived from the summary), supports model records against any record_finding tool_use block in the claimed session (trimmed field comparison), exempts user and session-less records, flags missing/unreadable/malformed session claims as session-missing, never throws on malformed journal or session lines, and buckets unverifiable separately from contradicted.
- A2: `shepherd learn audit` prints the summary line and one line per flag (or the clean line) and exits 0; an unknown subcommand still exits with the usage error; the usage line and help text list audit and preserve "(record_finding), and manual records" and "procedure <record|list|search>" verbatim.
- A3: renderReport includes "## Journal trust" with the audit result and flags; the same journal + same session logs render identically twice; an empty journal keeps the existing empty-state report with no trust section.
- A4: README documents `learn audit` beside the existing learn commands.
- A5: `bun run test`, `bun run typecheck`, `bun run lint` pass with the new test blocks; no existing test changes.

## Risks

- Session logs are local-only and not versioned: a fresh clone renders every session-attributed finding unverifiable (session-missing) — the audit separates unverifiable from contradicted, so a missing clone never masquerades as fabrication.
- The structural cross-check cannot catch subtly wrong evidence (a real tool call whose fields were paraphrased after recording) — the match is against the tool input as logged, and the journal is append-only, so logged input is immutable.
- A hand-edited journal entry can be flagged contradicted (no matching tool call) — that is the tamper signal working as intended; the flag names the reason so a person can judge.
- The audit reads every claimed session file on every report render; session logs are few and small, and the work is deterministic and local, so cost stays negligible.