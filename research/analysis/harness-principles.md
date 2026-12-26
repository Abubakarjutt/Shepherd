# Harness design principles: OpenCode, Codex CLI, Crush and Shepherd

Read against the clones in `research/repos/` (all dated 2026-12-15) and Shepherd at `4880a25`, on 2026-12-26. The other notes in this folder are feature inventories; this one asks which rules make a harness loop cheap and hard to break, and where Shepherd does not follow them. "Notes" marks a claim carried over from those inventories without re-reading the source.

## Verdicts

| # | Principle | OpenCode | Codex | Crush | Shepherd before | Plan |
|---|---|---|---|---|---|---|
| 1 | Cache the growing history, not only the system prompt | `cache-policy.ts` marks tools, system and messages | `prompt_cache_key` per session | cache markers on tools, last system and recent messages | Anthropic: system prompt only | loop-efficiency |
| 2 | Bound every tool result in one place, keep head and tail, keep the full text | `tool-output.ts`: 2000 lines / 50 KiB, full output to a file | `TruncationPolicy` | `capToolResults`, spill directory | Per tool; `run_command` drops the head for good; MCP results unbounded | loop-efficiency |
| 3 | Run independent read-only calls together | fibers (notes) | `supports_parallel_tool_calls` | `NewParallelAgentTool` | One at a time | loop-efficiency |
| 4 | A full context window is recoverable | `ContextOverflow` compacts and retries | `ContextWindowExceeded` handling | auto-summarize (notes) | Turn ends with `provider-error` | loop-recovery |
| 5 | Retry what is transient and wait as long as the server asks | `model-retry.ts`: 503/529, retry-after | `responses_retry.rs`: retry-after | retryable errors (notes) | Connection and 429 only, fixed 1s and 2s | loop-recovery |
| 6 | Time out on silence, not on length | chunk timeout | `stream_idle_timeout` | not checked | 10 minute cap on the whole request | loop-recovery |
| 7 | Persist each step as it happens | reload from durable history each step (notes) | JSONL rollout (notes) | rows written mid-turn (notes) | Written when the turn ends; a crash loses the turn | loop-recovery |
| 8 | Never replay thinking over an edited history | not checked | not applicable | not checked | Mid-turn trimming leaves this turn's thinking in place | loop-recovery |
| 9 | Do not overwrite what the model has not seen | not checked | patch context must match | `filetracker`: read first, reject if changed since | No check | tool-discipline |
| 10 | Tolerate harmless edit mismatches | retries ignoring quote and trailing space variants | `seek_sequence.rs` | whitespace-normalized fallback | Exact match only | tool-discipline |
| 11 | Put compiler errors in the edit result | formatter only | no | `getDiagnostics` in edit and write | Model must ask with `lsp_diagnostics` | tool-discipline |
| 12 | A stop request reaches work in flight | fiber interrupt (notes) | `CancellationToken` (notes) | context cancel (notes) | Waits for the model call or command to finish | tool-discipline |

`crush.md` in this folder says Crush does not inject diagnostics after edits. The source does (`internal/agent/tools/edit.go`, `write.go`).

## Where Shepherd is already level or ahead

- **Gates.** None of the three requires tests to pass; all leave that to hooks or the model. Shepherd's verification pipeline is the part to keep.
- **Loop guards.** Repeated-call detection, token and time budgets, and the "same result as before" note match or exceed Crush's loop detection.
- **Compaction.** Clear, then summarize with a verbatim tail, then truncate, was assembled from all three.
- **Permissions.** Ordered rules, unattended `ask` becoming deny, and feedback on denial follow OpenCode.

## Seen and not planned

- Event-sourced SQLite sessions, client and server split, many wire protocols: size without a matching problem here.
- OS sandbox for chat commands (Codex): Shepherd has Seatbelt and Docker for gates. Turning it on for chat changes what commands can do and needs its own decision.
- Keeping reasoning across turns: Shepherd strips it so a history can move between providers. It costs one cache rewrite of the last turn.
- Post-edit formatter (OpenCode): a `PostToolUse` hook already does this.