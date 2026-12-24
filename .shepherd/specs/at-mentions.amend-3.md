# at-mentions: amendment 3 — skill files stay literal

A skill file from a repository the user did not write could name a file to attach. Only the line the user typed is scanned on a skill turn.

## Requirements

- R4: **Fail-closed seam in `ChatSession.send()`** — amended a third time. Expansion sits exactly where C3's `validateImageBlocks` sits: before history push, before checkpoint capture, before guards/compaction — `MentionError` (new, same shape as `AttachmentError`) on the first unresolvable token means no message pushed, no checkpoint captured, provider never called. Because the seam is session-level, text that passes through `send()` expands: TUI typed turns, mid-turn steering, print mode, and the task runner's goal. Subagent delegates are excluded by construction — the task tool builds `childMessages` directly (src/loop/task.ts), never through `send()`, and its prompts are agent-authored. Custom command turns, skill turns, MCP prompt turns and continuation prompts pass the typed line (or nothing, for continuations) as the mention source, so their content is never scanned.