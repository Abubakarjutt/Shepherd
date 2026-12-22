# hooks-matcher-stop: hook matcher field + Stop event

The 2026-12-18 audit flagged two Claude Code-compat gaps: "hooks lack Claude Code matcher field + no Stop event." The README calls the hook substrate a "Claude Code-compatible protocol," yet hook entries cannot be scoped to specific tools — every `hooks.preToolUse` entry fires on every tool call no matter which tool it is — and turns end silently: no hook can contest a completed response. Claude Code scopes PreToolUse/PostToolUse entries with a `matcher` pattern (tool name, `|` alternation, `*`) and fires a **Stop** event when the main agent finishes responding — exit 2 blocks the stop and the stderr feedback continues the agent. Shepherd already carries the per-tool hook infrastructure (`src/hooks/tools.ts`: fail-closed pre hooks, advisory post hooks, exit-code protocol, bounded contexts, audit events), and `src/types.ts` declares an unwired `StopOutcome` — this bundle completes the substrate on both axes.

## Goal

Give Shepherd's hook substrate two Claude Code capabilities: (1) an optional `matcher` field that scopes per-tool hook entries to matching tool calls, and (2) a `hooks.stop` array whose commands run when an agent turn completes — a blocked stop feeds its reason back to the model as feedback and continues the turn, within an explicit bound.

## Requirements

- R1: **Matcher field.** `HookEntry` gains an optional `matcher?: string`. Config validation splits into per-array key sets: `hooks.preToolUse` / `hooks.postToolUse` entries accept `command` / `timeoutMs` / `matcher`; `hooks.preGate` / `hooks.postGate` / `hooks.stop` entries accept only `command` / `timeoutMs` — a `matcher` on any run-level or stop entry is a fail-closed ConfigError (those events have no tool context). A non-string `matcher` is rejected.

- R2: **Matcher semantics.** An undefined or empty matcher matches all tools (backward compatible — existing configs are unchanged). `*` matches all. Otherwise the string is split on `|` and each alternative is exact-matched against the tool name. No regex and no glob beyond `*` (documented decision — avoids ReDoS in hook config; a Claude Code-compatible subset). `runPreToolHooks` / `runPostToolHooks` skip non-matching entries entirely: not executed, not recorded, no SessionEvent emitted. A non-matching pre hook cannot block, deny, ask, or rewrite. If zero entries match, the pass is a no-op identical to no hooks configured. Aggregation across matching entries is unchanged (`deny > ask > allow`; rewrites shallow-merge in hook order).

- R3: **Stop config + runner.** New config key `hooks.stop?: HookEntry[]` (HOOKS_KEYS gains `"stop"`; entries accept `command` / `timeoutMs`, `matcher` rejected per R1). New module `src/hooks/stop.ts` (sibling of tools.ts/engine.ts): `StopHookConfig { entries, cwd, sandbox, log? }` mirrors the ToolHookConfig shape; `runStopHooks(context, config)` runs each entry under the session sandbox with stdin JSON `{ hook_event_name: "Stop", session_id, stop_hook_active, cwd }` (bounded — no transcript path in v1). Exit protocol: **0 = allow** — stdout JSON may carry a top-level `{ decision: "block", reason }` (the Claude Code Stop shape, not nested under `hookSpecificOutput`); malformed or non-object JSON degrades to allow. **2 = block** — stderr is the reason (empty stderr yields a generic reason). **49 = block** (Shepherd's halt extension, parity with pre-tool hooks). Any other exit / timeout / spawn failure = a non-blocking **error**, recorded only — a broken stop hook must never stall a turn (Claude Code parity + the post-tool advisory precedent; deliberately unlike the fail-closed pre-tool hook). Aggregation: any block → blocked (first block reason wins); errors never block. Result shape mirrors ToolHookResult: `{ command, decision: "allow" | "block" | "error", exitCode, timedOut, durationMs, outputExcerpt?, error? }`.

- R4: **Loop firing + bounded continuation.** `AgentTurnOptions` gains `stopHooks?: StopHookConfig`. Stop hooks fire only at points where the turn settles `"completed"`: `end_turn`/`stop_sequence`, and the `max_tokens` text-only truncation. They do not fire on refused, guard-stop, provider-error, retries-exhausted, or interrupted. On block: the framed block reason is appended to history as feedback (the same `appendFeedback` channel C1's steering uses) and the loop continues inside the same turn — the next provider step sees the feedback. Continuation runs pass `stop_hook_active: true`. `MAX_STOP_CONTINUATIONS = 3` per turn: a hook that keeps blocking past the cap settles the turn `"completed"` with an honest reason noting the stop hook blocked past the cap. Every continuation is a normal loop iteration — token / wall / stuck guards still apply, so a stuck agent still trips guard-stop.

- R5: **Wiring scope.** `ChatSessionOptions` gains a sibling `stopHooks?: HookEntry[]`; the session builds the StopHookConfig (cwd + CHAT_SANDBOX + log — the same pattern as toolHooks) and passes it to `runAgentTurn` from `send()`. `TaskRunnerOptions` gains the same sibling and forwards it — task-runner continuations are top-level turns, so stop hooks fire per turn. Print mode inherits automatically via ChatSession. The task tool / subagents do NOT forward stopHooks (Claude Code's SubagentStop is a separate event — out of scope); subagent turns keep pre/post only, and the matcher applies there. The gate fix-loop is not wired (gate verification is its bound).

- R6: **Audit events.** Stop-hook results are recorded as SessionEvents: type `"hook"`, event `"stop"` (new StopHookEventId), and the hook-event decision union gains `"block"` (additive — replay/audit consumers must tolerate it). `emitHookEvents` extends to cover stop runs.

- R7: **Tests.** No live API calls; real `sh -c` commands under the local sandbox (the established hook-test pattern) plus `runAgentTurn` integration through MockProvider: matcher validation (accepted on tool arrays; ConfigError on gate/stop arrays; non-string rejected), matcher semantics (undefined → all, `*` → all, alternation, no-match → skipped: not executed / not recorded / no event), stop runner protocol (every exit path, JSON block, timeout, aggregation, stdin shape), loop integration (fires only on completed settles; block → feedback + continuation; cap → honest reason; interrupted/guard-stop never fire; `stop_hook_active` flag; audit events), wiring (config → session → turn; task-runner forwards; task tool does not forward). Existing `hooks.test.ts` + `toolHooks.test.ts` pass unchanged — backward compatibility pinned.

- R8: **Docs.** README hooks section: matcher semantics + a Stop event paragraph; the "Claude Code-compatible protocol" claims updated to be exact. `.shepherd.example.yaml`: commented matcher + stop entries. DESIGN.md: C5 block (decisions + risks). PLAN.md: phase entry + test plan + completion criteria. `bun run src/index.ts docs check` passes.

## Out of scope

- Other Claude Code hook events (UserPromptSubmit, Notification, SubagentStop, PreCompact, SessionStart/SessionEnd) — future bundles.
- Regex or glob matchers — exact `|` alternation + `*` only.
- Matcher on run-level hooks (preGate/postGate) — no tool context; ConfigError per R1.
- Stop hooks on subagent turns (SubagentStop is a separate event) and on the gate fix-loop (gate verification is its bound).
- Transcript path on stop stdin — v1 carries minimal context (session_id, stop_hook_active, cwd).
- TUI-specific stop-hook UI — transcript hook events cover visibility (the same pattern as pre/post hooks).
- The unwired `StopOutcome` type (types.ts, Codex-derived) — left untouched; the stop runner defines its own result shape.

## Expected places

- src/config/**
- src/hooks/**
- src/loop/**
- src/chat/**
- src/types.ts
- src/index.ts
- tests/**
- README.md
- .shepherd/docs/**
- .shepherd.example.yaml

## Acceptance checks

- A1: Matcher config validation + matching semantics unit-tested; all existing hook tests pass unchanged (backward compatibility).
- A2: Stop runner protocol fully tested — every exit path (0 / 2 / 49 / other / timeout), the JSON block shape, aggregation, stdin shape — real commands under the sandbox, no live API.
- A3: Loop integration — stop hooks fire only on completed settles; a block feeds framed feedback and continues the turn; the cap of 3 produces an honest completed reason; interrupted/guard-stop never fire; `stop_hook_active` is true on continuations; audit events recorded.
- A4: Wiring — chat, print, and task-runner carry stop hooks; the task tool/subagents and the fix-loop do not.
- A5: Docs updated (README, example config, DESIGN, PLAN) and docs check passes.
- A6: Full suite + typecheck green; the PR passes shepherd-gate against the spec loaded from the base ref.

## Risks

- Stop-hook block loops: capped at 3 continuations, and the existing token/wall/stuck guards still bound every continuation — an always-blocking hook stalls the turn at most cap-times, then completes with an honest note.
- Non-blocking stop errors: a broken stop hook is silently advisory (Claude Code parity) — deliberately unlike the fail-closed pre-tool hook; the README states this so hook authors know stop hooks cannot enforce policy.
- Matcher exact-match semantics: no regex — a pattern like `run_.*` will not match `run_command` (honest limitation, stated in docs).
- Stop fires per turn: a multi-turn task-runner run fires the hook on every continuation turn — hook authors see each turn's completion, not just the final one.
- `"block"` joins the SessionEvent decision union: additive and backward compatible, but replay/audit consumers that switch exhaustively on decision must tolerate the new member.