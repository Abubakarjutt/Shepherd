# at-mentions: amendment 2 — only typed text is scanned

A server's prompt reply or a model-written checklist could name a file the read rules deny. Neither was typed by the user.

## Requirements

- R4: **Fail-closed seam in `ChatSession.send()`** — amended again. Expansion sits exactly where C3's `validateImageBlocks` sits: before history push, before checkpoint capture, before guards/compaction — `MentionError` (new, same shape as `AttachmentError`) on the first unresolvable token means no message pushed, no checkpoint captured, provider never called. Because the seam is session-level, text that passes through `send()` expands: TUI typed turns, mid-turn steering, skill messages, print mode, and the task runner's goal. Subagent delegates are excluded by construction — the task tool builds `childMessages` directly (src/loop/task.ts), never through `send()`, and its prompts are agent-authored. Custom command turns, MCP prompt turns and continuation prompts pass the typed line (or nothing, for continuations) as the mention source, so their content is never scanned.