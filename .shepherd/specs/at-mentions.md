# at-mentions: @-mentions — attach workspace files by @path (C10)

Claude Code lets a human point at files directly in a prompt: typing `@src/foo.ts` attaches that file's contents to the message. Shepherd's chat currently offers no such seam — the model sees file contents only when the agent decides to read them with tools, or when the human pastes text. This bundle adds @-mentions: whitespace-delimited `@path` tokens in a human-typed turn are resolved against the workspace (the same confinement rules every file tool enforces) and their contents ride in the user message, framed as `[file: <relpath>]` sections. Resolution is strict and fail-closed — an unresolvable token fails the turn loudly before any mutation — and the interactive TUI gains completion hints and Tab completion for the token being typed.

## Goal

Give `shepherd chat`, `shepherd chat --print`, and `shepherd task` @-mention semantics: any `@path` token in the human-typed text resolves to a workspace file whose contents are appended to the message the provider sees. Mentions fail closed (loud error, untouched history), never guess, and the TUI completes the token being typed from git-visible files.

## Requirements

- R1: **Mention syntax — strict and literal.** A mention is a whitespace-delimited token starting with `@` followed by at least one character (`parseMentions` in the new `src/chat/mentions.ts`). Bare `@`, `@` mid-token (`email@host`), and empty tokens are not mentions. Tokens are taken literally: no punctuation stripping, no space-containing paths (stated limitation — a path with spaces cannot be mentioned). The same rule governs every surface; there is no escape syntax.
- R2: **Resolution — workspace-confined, never throws.** `resolveMention(token, cwd)` returns `{ok:true, absPath, relPath, content}` or `{ok:false, error}`. Paths resolve through `resolveWorkspacePath` (src/tools/index.ts — the single confinement rule every file tool shares: absolute paths rejected, lexical escapes rejected, symlink canonicalization). The target must be a regular file (directories fail), must fit `MENTION_MAX_BYTES` (1,000,000 — the scan-cap precedent; size errors reuse `formatBytes` from images.ts), and must be text (a NUL byte fails: mentions carry text only). `relPath` is workspace-relative for display.
- R3: **Expansion — typed text preserved, contents framed.** `expandMentions(text, cwd)` returns the text unchanged (byte-identical) when it carries no mentions; otherwise the typed text first, then one blank line, then `[file: <relPath>]\n<content>` sections joined by blank lines — first-occurrence order, deduplicated by resolved path (`@foo` and `./foo` attach once). Content rides verbatim.
- R4: **Fail-closed seam in `ChatSession.send()`.** Expansion sits exactly where C3's `validateImageBlocks` sits: before history push, before checkpoint capture, before guards/compaction — `MentionError` (new, same shape as `AttachmentError`) on the first unresolvable token means no message pushed, no checkpoint captured, provider never called. Because the seam is session-level, every text that passes through `send()` expands uniformly: TUI typed turns, mid-turn steering, skill messages, MCP-rendered prompts, print mode, and the task runner's goal/continuation prompts. Subagent delegates are excluded by construction — the task tool builds `childMessages` directly (src/loop/task.ts), never through `send()`, and its prompts are agent-authored.
- R5: **Per-surface error handling.** TUI: `MentionError` surfaces through the existing runTurn catch as an error item (the typed text stays echoed). Print (`cmdChatPrint`): catches `MentionError` around `session.send`, logs `mention error: <message>`, exits with the config-error code. Task runner: catches `MentionError` around `session.send` and returns a needs-human result naming the failing token — the session stays resumable for inspection.
- R6: **TUI completion — hints + Tab for the token being typed.** When the input's last whitespace-delimited token starts with `@` (idle only, same gate as slash hints — never during a turn or a question), the hint slot shows up to 6 workspace file candidates prefix-matched against the token. Candidates come from `listMentionCandidates(cwd)`: `git ls-files --cached --others --exclude-standard` when the workspace is inside a git repo (non-zero exit or missing git falls through), otherwise a bounded recursive walk (noise dirs skipped, 500-file cap, sorted) — ignored files never hint. Tab replaces the last token with the first candidate (slash-command Tab behavior unchanged; the two hint sets are mutually exclusive by construction). The candidate list is cached per mention episode and cleared at turn start (files may change during a turn).
- R7: **Semantics pins.** No new config keys. No SessionEvent or persistence changes — the expanded text is plain message content and round-trips verbatim through JSONL (resume rehydrates what the provider saw; no re-expansion). The plan-mode allowlist is unchanged. Cost accounting is unchanged (C8 measures provider usage — expanded tokens ride naturally). `/help` gains one line about @-mentions.

## Out of scope

- Space-containing paths / quoted mentions — stated limitation (R1).
- Punctuation stripping and escape syntax — tokens are literal (R1).
- Directory mentions, absolute-path mentions, home (`~`) expansion — files only, workspace-relative (R2).
- Mention hints during a turn (steering) — idle-only gate (R6); steering text still expands on submit (R4).
- Subagent delegate expansion — agent-authored prompts, excluded by construction (R4).
- Transcript annotation of the expansion — the echo shows typed text; the provider sees the expanded text.
- Embedded-tab (coalesced-chunk) mention completion — lone Tab only (R6).
- @-mentions of URLs, people, or symbols — files only.

## Expected places

- `src/chat/mentions.ts`
- `src/chat/session.ts`
- `src/chat/tui.tsx`
- `src/chat/taskRunner.ts`
- `src/index.ts`
- `tests/at-mentions.test.ts`
- `README.md`
- `.shepherd/docs/DESIGN.md`
- `.shepherd/docs/PLAN.md`

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green including new tests/at-mentions.test.ts — pure helpers (parseMentions syntax cases, lastAtToken, resolveMention ok/error paths: missing, directory, binary, oversized, lexical escape, absolute path, symlink escape; expandMentions byte-identical without mentions, framing, order + dedup, first-violation MentionError; listMentionCandidates git fixture: tracked + untracked listed, ignored excluded, non-git walk fallback skips noise dirs), session seam (expanded text in history and the provider receives it, MentionError leaves history untouched and the provider uncalled, attachments + mentions combined — images still ride ahead), task runner (goal with an unresolvable mention → needs-human naming the token), zero live API calls (MockProvider + tmpdir fixtures only).
- A3: `bun run src/index.ts docs check` passes.
- A4: README documents @-mentions under chat commands (syntax, limits, completion); DESIGN.md and PLAN.md carry the C10 block (every docs heading keeps ≥1 non-empty content line).
- A5: Zero live API calls in new tests — MockProvider and deterministic tmpdir/git fixtures only.
- A6: Expansion rides `session.send()` on all three surfaces (chat/print/task); subagent delegates untouched; plan-mode allowlist unchanged; no new config keys; no SessionEvent/persistence changes.

## Risks

- Strict-syntax false positives: prose carrying `@token` (e.g. "contact @support") fails the turn loudly — recoverable by rephrasing; the error names the offending token.
- Oversized mentions near the cap: content can pressure context — the 1 MB cap bounds it and compaction handles the rest.
- Hint staleness: files created mid-session may miss from hints until the next turn start — hints are convenience; resolution (R2) is authoritative and never stale.
- Skill bodies / MCP templates carrying `@token`: uniform strict expansion applies — an unresolvable token fails the turn visibly rather than half-expanding.