# at-mentions: amendment 1 — command templates stay literal

A custom command template's `@file` references stay literal (custom-slash-commands, README). Only the line the user typed is scanned for mentions on a command turn.

## Requirements

- R4: **Fail-closed seam in `ChatSession.send()`** — amended. Expansion sits exactly where C3's `validateImageBlocks` sits: before history push, before checkpoint capture, before guards/compaction — `MentionError` (new, same shape as `AttachmentError`) on the first unresolvable token means no message pushed, no checkpoint captured, provider never called. Because the seam is session-level, text that passes through `send()` expands: TUI typed turns, mid-turn steering, skill messages, MCP-rendered prompts, print mode, and the task runner's goal/continuation prompts. Subagent delegates are excluded by construction — the task tool builds `childMessages` directly (src/loop/task.ts), never through `send()`, and its prompts are agent-authored. Exception: a custom command turn passes the typed line as the mention source, so the template is never scanned.