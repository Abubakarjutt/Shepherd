# plan-mode: plan mode — read-only exploration with plan approval

The 2026-12-18 feature-parity audit flagged that Shepherd has "no plan mode." Claude Code's plan mode lets the agent explore read-only, propose a complete plan through ExitPlanMode, and get explicit user approval before any change is made — the agent literally cannot write until the plan is approved. Shepherd's permission modes (default/edits/bypass, cycled with Shift+Tab) govern approval *behavior*, not capability: there is no read-only exploration state, no plan-proposal tool, and no approval gate between understanding and execution. The bundle builds on two existing pieces: the permission-mode infrastructure (`src/permissions/policy.ts`: modeAutoApproves / cyclePermissionMode / PolicyContext.mode; the TUI's Shift+Tab cycling, `/mode` command, and rail badge) and the session-internal-tool + host-seam pattern (the question tool's `ask` seam; the approval seam's three-option prompt).

## Goal

Add "plan" as a fourth permission mode: in a plan-mode turn the toolset is restricted to read-only tools, the agent proposes a complete plan via `exit_plan_mode`, the user approves or rejects it through the existing approval seam, and approval immediately begins execution in a follow-up turn carrying the full toolset. Plan mode is interactive-only — print mode, the task runner, and subagents never enter it.

## Requirements

- R1: **Fourth permission mode.** `PermissionMode` becomes `"default" | "edits" | "plan" | "bypass"`. `cyclePermissionMode` cycles default → edits → plan → bypass → default (Claude Code's Shift+Tab order). `modeAutoApproves("plan", ...)` is false — plan mode never auto-approves anything; it restricts capability rather than loosening approval. Existing edits/bypass behavior is unchanged.

- R2: **Read-only toolset.** New module `src/chat/planMode.ts` exports the read-only allowlist and `createExitPlanModeTool`. When `ChatSession.send()` runs in plan mode, the turn's toolset is restricted to the allowlisted tools — read_file, glob, grep, find_code, file_api, trace_calls, repo_map, web_fetch, use_skill, question, todo — plus `exit_plan_mode` when the session has an approval seam. Every other tool is absent: write_file, edit_file, run_command, jobs, task (subagents can write — excluded fail-closed), and all MCP extraTools (arbitrary names cannot be classified read-only). A model that calls an absent tool gets the existing unknown-tool is_error — fail-closed by absence, not by a new deny path. The allowlist is an allowlist: anything not explicitly named is excluded.

- R3: **exit_plan_mode tool.** Strict schema `{ plan: string }` (required, additionalProperties false); an empty or missing plan yields is_error "plan must be a non-empty string". On call the tool presents the plan through the session's approval seam — `ApprovalRequest { tool: "exit_plan_mode", resource: <plan text>, reason: "plan mode — approve to begin execution, or reject to revise" }`. Approved: the session exits plan mode (`currentMode = "default"`), records the approved plan, and sets the settle flag; the tool returns "Plan approved… execute the approved plan." Rejected: is_error "The user rejected the plan. Revise it and call exit_plan_mode again — you remain in read-only plan mode" — the loop continues read-only. Tool execution is sequential (existing), so multiple exit_plan_mode calls in one turn present one at a time; the turn settles at the next boundary after any approval, and the last approved plan is the one that rides into execution.

- R4: **Settle boundary + execution continuation.** `TurnStatus` gains `"plan-approved"`. `AgentTurnOptions` gains `planApproved?: () => boolean` — checked at the top of every loop iteration AFTER the interrupt check and BEFORE the steering drain (Esc still wins over a pending approval settle; queued steering survives into the next turn, same as interrupts). When true: `settle("plan-approved", ...)`. `send()` consumes the status: resets the flag, appends the approved plan as a user feedback message (`appendFeedback` — the same channel C5 stop-hook feedback uses; the plan rides as a user message so compaction's tool-output clearing never eats it), and re-issues `runAgentTurn` with the full toolset and the default-mode system. The re-issue reuses the same `LoopGuards` (exploration + execution share one budget envelope — honest accounting) and stays inside the same try/finally (persistence covers both phases). The continuation loop runs at most once: after approval the mode is default, so exit_plan_mode is absent from the re-issued toolset. Toolset and system note are sampled per `runAgentTurn` call at turn boundaries — a mid-turn mode change does not affect a running turn (consistent with the existing value-passed permissionMode behavior).

- R5: **Plan-mode system note.** `src/chat/prompt.ts` exports `PLAN_MODE_NOTE`: states the session is in read-only plan mode, that write tools are unavailable until a plan is approved, instructs the agent to explore and then call `exit_plan_mode` with a complete, specific plan (files to touch, changes to make, verification steps), and notes that a rejection means revise-and-resubmit. `send()` appends it as a system section only when `currentMode === "plan"` — computed per send, so cycling out removes it on the next turn.

- R6: **TUI integration.** Shift+Tab cycles through plan (the existing encoding patch and modeRef coalesced-chunk fix apply unchanged); `/mode` cycles or sets `default|edits|plan|bypass`; the `/mode` help and `/permissions` cycle text list plan; the rail badge shows `plan ·` in magenta (distinct from edits' yellow and bypass' red); MODE_NOTES gains a plan entry ("read-only exploration; the agent proposes a plan via exit_plan_mode for your approval before any changes"). The approval prompt special-cases `exit_plan_mode`: renders the plan text (display-truncated at 2000 chars — the full plan rides in the tool result and feedback), presents only approve (y/1) and reject (n/3, Esc also rejects) — no "always allow" option, and `resolveApproval` guards rule persistence against plan approvals (a plan is not a reusable permission rule). On plan approval the TUI adds a system item ("plan approved — executing with full tools") and exits its own mode state to default (modeRef/setMode/bridge.mode — the session exits independently via the tool closure; both fire on the same user action).

- R7: **Interactive-only scope.** Plan mode is reachable only via TUI mode cycling — print mode (`cmdChatPrint`) and the task runner (`runAutonomousTask`) build ChatSession without `permissionMode` (default), and resume does not restore a mode. A session without an approval seam never receives exit_plan_mode (the question-tool precedent: "a headless session that passes no seam simply doesn't get this tool"). The task tool is excluded from the plan toolset, so subagents are never delegated during plan mode; `getMode()` delegates inherit plan as a permission mode, but their toolsets were fixed at delegation time. The task-runner status union (`TaskStatus` in `src/chat/taskRunner.ts`) accepts `"plan-approved"` so the status passthrough typechecks (unreachable at runtime — `send()` consumes the settle internally and re-issues, so the runner never observes the status; the fail-closed mapping routes it to needs-human if ever reached — the C1 "interrupted" precedent).

- R8: **Tests + docs.** No live API calls. tests/permissions.test.ts: four-state cycle, `modeAutoApproves("plan")` false, edits/bypass behavior pinned unchanged. New tests/plan-mode.test.ts: toolset filtering (read-only tools present; write_file/run_command/jobs/task/MCP absent; a call to an absent tool → unknown-tool is_error; no approval seam → no exit tool), approval flow via MockProvider + stubbed seam (approve → plan-approved settle → re-issue with full tools → completed; the approved plan present as feedback; mode exits to default; reject → is_error revision, mode stays plan, exploration continues read-only), the system note present only in plan mode, boundary sampling. README permission-modes section: plan mode + the exit_plan_mode approval. DESIGN.md: C6 block (decisions + risks). PLAN.md: phase entry + test plan + completion criteria. `bun run src/index.ts docs check` passes.

## Out of scope

- Checkpoints / rewind snapshots — a separate C bundle.
- An "approve and auto-approve edits" option — Claude Code offers execution-permission choices after plan approval; Shepherd exits to default (asks still route to the user; the user can cycle to edits/bypass before approving).
- Config keys for an initial or forced mode — mode is runtime TUI state; .shepherd.yaml is unchanged.
- Plan persistence across resume — a resumed session starts in default mode (consistent with the existing non-persisted mode behavior).
- Cost tracking, @-mentions, notifications, MCP resources/prompts — separate bundles.
- Permission-gate special-casing for exit_plan_mode — the generic gate applies (default-allow; a wildcard ask rule still routes to the user before the plan prompt).
- Read-only classification of MCP tools — excluded wholesale (fail-closed).

## Expected places

- src/types.ts
- src/permissions/policy.ts
- src/chat/planMode.ts
- src/chat/prompt.ts
- src/chat/session.ts
- src/chat/taskRunner.ts
- src/chat/tui.tsx
- src/loop/step.ts
- tests/**
- README.md
- .shepherd/docs/**

## Acceptance checks

- A1: Mode surface — Shift+Tab and /mode cycle all four modes in order; plan never auto-approves asks; the rail badge, /mode help, /permissions, and mode-change note list plan; existing edits/bypass behavior pinned unchanged.
- A2: Toolset filtering — a plan-mode turn receives exactly the read-only allowlist + exit_plan_mode (when an approval seam exists); write_file/run_command/jobs/task/MCP tools are absent, and a call to an absent tool fails with the unknown-tool is_error; a session without an approval seam never receives exit_plan_mode.
- A3: Approval flow — approve: the turn settles "plan-approved", send() re-issues with the full toolset, the approved plan rides as a user feedback message, mode exits to default, and the execution turn completes; reject: is_error revision result, mode stays plan, exploration continues read-only; the continuation loop runs at most once and shares the same guard budget.
- A4: Scope — print mode and the task runner never enter plan mode; PLAN_MODE_NOTE is present only in plan-mode turns; mode is sampled at turn boundaries (a mid-turn change does not affect the running turn).
- A5: Docs updated (README modes, DESIGN C6 block, PLAN phase) and docs check passes.
- A6: Full suite + typecheck green; the PR passes shepherd-gate against the spec loaded from the base ref.

## Risks

- Vague or hasty plans: the user rejects, the model revises and re-proposes — every proposal is user-driven, and the existing step/token/wall guards bound the revision loop; there is no automatic exit from plan mode other than approval or an explicit cycle out.
- Long plan text: the approval prompt display-truncates at 2000 chars — the user reviews a summary; the full plan rides in the tool result and the feedback message, so nothing is lost for execution.
- No "always allow" for plans: a plan approval is one-time, not a reusable permission rule — deliberate (persisting `{action: "exit_plan_mode", resource: <plan>}` would pollute permissions.json); stated in docs so users aren't surprised.
- Re-issue cost: execution after approval is a second model loop inside the same send — token/step/wall budgets accumulate honestly (same LoopGuards); the alternative (continuing inside the stale read-only toolset) would feed the model unknown-tool errors and corrupt history.
- MCP exclusion: an agent relying on MCP read-only tools loses them during plan-mode exploration — fail-closed exclusion is the safe default; arbitrary MCP tools cannot be classified read-only.
- Plan-as-text without the tool: a model can present a plan as plain text and complete without calling exit_plan_mode — the mode stays plan, and the user must cycle out or the model must call the tool on a later message; the single approval path (tool-only) keeps mode state honest.