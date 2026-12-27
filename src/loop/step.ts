/**
 * One agent turn = the inner tool-use loop. Mirrors claude-api guidance:
 *  - check stop_reason BEFORE running tools: refusal → never run that turn's
 *    tools; max_tokens with tool_use → input may be silently truncated, don't
 *    run, re-issue (cap 2 consecutive); pause_turn → append + re-send;
 *    tool_use → run; end_turn → done
 *  - execute ALL tool_use blocks and return ALL tool_result blocks in a SINGLE
 *    user message; failed tools come back as is_error results — never dropped
 *  - the client owns input validation (eager_input_streaming): unparseable or
 *    schema-invalid input becomes an INVALID_JSON / schema-error tool_result
 *    so the model can self-correct
 *  - permission policy gates every execution; denials are fed back as
 *    CorrectedError-style feedback; interactive runs (M5 chat) route `ask`
 *    decisions to the user through the approval seam
 *  - per-tool hooks (PreToolUse/PostToolUse) gate every call BEFORE the
 *    permission gate — fail-closed — and may rewrite input, demand approval,
 *    or annotate the result the model sees
 *  - connection drops re-issue the turn (cap 2 consecutive); typed API errors
 *    are not retried here — the SDK's maxRetries already handles transients
 *  - context-pressure seams: onUsage records provider-reported prompt size
 *    (measured tokens); onContextPressure runs between loop iterations after
 *    tool results are appended, so compaction can fire mid-turn
 *  - C1 mid-turn control seams: `interrupted` is checked at the top of every
 *    iteration (before the provider call) and before EVERY tool execution —
 *    remaining tool blocks get synthetic tool_results so history stays valid;
 *    `takeSteering` drains user-typed texts at the iteration top (after the
 *    interrupt check) into a single steering user message; `onThinking`
 *    forwards live thinking deltas (display-only)
 *  - C5 Stop event (hooks.stop): fires when the turn settles "completed" —
 *    a block feeds its reason back as model feedback and continues the turn,
 *    bounded by MAX_STOP_CONTINUATIONS; non-completed statuses never fire it
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { ApprovalRequest, HookDecisionResult, PermissionMode, PermissionRule, SessionEvent, ToolPolicy } from "../types";
import type { Provider } from "../providers";
import { ProviderError } from "../providers";
import type { ToolExecutor } from "../tools";
import { validateToolInput } from "../tools";
import type { ToolHookConfig } from "../hooks/tools";
import { runPreToolHooks, runPostToolHooks } from "../hooks/tools";
import type { StopHookConfig } from "../hooks/stop";
import { runStopHooks } from "../hooks/stop";
import { decisionFeedback, evaluatePermission } from "../permissions/policy";
import { type LoopGuards, toolCallFingerprint, usageTokens } from "./guards";
import { boundOutput, MAX_TOOL_RESULT_CHARS } from "../tools/output";
import { narrowRules, needsReview, type AutoMode } from "../permissions/autoMode";
import { runFailure } from "../chat/unchecked";
import * as history from "./history";

export type TurnStatus =
  | "completed" // model finished (end_turn / stop_sequence, or accepted truncated text-only turn)
  | "refused" // stop_reason refusal — tools were NOT executed
  | "guard-stop" // a loop guard fired (stuck / budget / wall clock)
  | "provider-error" // provider failed (auth / rate-limit / api / unexpected stop)
  | "retries-exhausted" // consecutive truncated / re-issued turns hit the cap
  | "interrupted" // C1: the user interrupted the turn at a safe boundary (Esc)
  | "plan-approved"; // C6: the user approved the plan mid-turn — the caller re-issues a full-toolset turn to execute

export interface AgentTurnOptions {
  provider: Provider;
  system: string;
  /** Conversation history — mutated in place as the turn progresses. */
  messages: Anthropic.Beta.BetaMessageParam[];
  tools: ToolExecutor[];
  permissions: readonly PermissionRule[];
  guards: LoopGuards;
  runId: string;
  sessionId: string;
  onEvent?: (event: SessionEvent) => void;
  /** Cap on consecutive truncated/re-issued turns (default 2). */
  maxConsecutiveRetries?: number;
  /** M5 interactive mode: permission `ask` decisions are routed to the user instead of degrading to deny. */
  interactive?: boolean;
  /** Permission mode (auto mode): with `interactive`, asks the mode covers are auto-approved instead. */
  permissionMode?: PermissionMode;
  /** Records every call, and judges them when the mode is "auto". */
  autoMode?: AutoMode;
  /** M5 approval seam: presented an ApprovalRequest, returns whether the user granted it. */
  approval?: (request: ApprovalRequest) => Promise<boolean>;
  /** M6 live display: provider streams assistant TEXT deltas through here as they arrive. */
  onDelta?: (text: string) => void;
  /** C1 live thinking display: provider streams THINKING deltas through here (display-only). */
  onThinking?: (text: string) => void;
  /**
   * C1 interrupt seam: returns whether the user has requested an interrupt.
   * Checked at the top of every iteration (before the provider call) and
   * before EVERY tool execution. Boundary-only — an in-flight tool is never
   * cancelled; pending tool blocks get synthetic tool_results so history stays
   * valid. Optional: loops behave identically without it.
   */
  interrupted?: () => boolean;
  /** Aborts with the interrupt, cancelling the model request and the command in flight. */
  signal?: AbortSignal;
  /** Where long tool results are saved; defaults to the root of a tool that has one. */
  workspaceRoot?: string;
  /**
   * C1 steering seam: returns texts the user typed mid-turn, draining the
   * queue. Drained at the top of every iteration AFTER the interrupt check
   * and BEFORE the provider call; all drained texts become ONE user message.
   * Optional: loops behave identically without it.
   */
  takeSteering?: () => string[];
  /**
   * C6 plan-approval seam: returns true once the user approved the plan during
   * a plan-mode turn (the exit_plan_mode tool flips the session's flag). Checked
   * at the top of every iteration AFTER the interrupt check and BEFORE the
   * steering drain — Esc still wins; a queued steering queue survives and starts
   * the execution turn instead of being lost. The caller (ChatSession.send)
   * consumes the "plan-approved" settle and re-issues the turn with the full
   * toolset. Optional: loops behave identically without it.
   */
  planApproved?: () => boolean;
  /** Per-tool hooks (PreToolUse/PostToolUse) — Claude Code-compatible; pre-tool-use is fail-closed. */
  toolHooks?: ToolHookConfig;
  /**
   * C5 Stop hooks (hooks.stop) — Claude Code-compatible: fire when the turn
   * settles "completed". A block feeds the reason back as model feedback and
   * continues the turn (bounded). Absent → the loop is unchanged. Only the
   * top-level session turns wire this; subagent delegates and the fix-loop
   * deliberately do not (SubagentStop is a separate event; gate verification
   * is the fix-loop's bound).
   */
  stopHooks?: StopHookConfig;
  /**
   * The checks the harness itself runs before the turn may finish: the commands
   * still owed, empty when nothing is. A failure goes back to the model.
   */
  pendingChecks?: () => readonly string[];
  /** Deterministic tool policy (docs-driven enforcement, R3): judged AFTER
   *  PreToolUse hooks (on the final merged input/resource) and BEFORE the
   *  permission gate. null = allow; a string = block reason fed back to the model. */
  toolPolicy?: ToolPolicy;
  /** Told about every tool that actually ran (not declined or blocked ones). */
  onExecuted?: (tool: string, input: unknown, content: string, isError: boolean) => void;
  /** Measured context tokens: provider-reported usage (input + cache tokens) after each step. */
  onUsage?: (usage: Anthropic.Beta.BetaUsage, info?: { discarded: boolean }) => void;
  /** The request did not fit: trim the history and return true to send the step again. */
  onOverflow?: () => Promise<boolean>;
  /** Mid-turn compaction seam: runs between loop iterations, after tool results are appended. */
  onContextPressure?: () => Promise<void>;
}

export interface AgentTurnResult {
  status: TurnStatus;
  reason?: string;
  steps: number;
  toolCalls: number;
  /**
   * Assistant text blocks appended during this turn, joined with "\n\n" —
   * identical to the pre-compaction textSince(mark) read, but immune to
   * compaction shifting history indices (TUI/print render this instead).
   */
  replyText: string;
  /** Chat only: set when code was edited and nothing checked it afterwards. */
  unchecked?: string;
  /** A required check after an edit failed or did not run. */
  checksFailed?: boolean;
  /**
   * New-work tokens this turn consumed (input + cache-creation + output;
   * cache_read excluded — same formula as the loop guards). Counted even for
   * the step that tripped a guard, so cross-turn budgets (task runner) see
   * every token spent.
   */
  tokensUsed: number;
}

const now = (): string => new Date().toISOString();

/**
 * C5: bounded stop-hook continuations per turn — belt-and-suspenders on top
 * of the token/wall/stuck guards. A hook that keeps blocking past the cap
 * settles the turn honestly instead of looping forever.
 */
const MAX_STOP_CONTINUATIONS = 3;
/** Times the harness runs the checks in one turn: the first, and two after fixes. */
const MAX_CHECK_ROUNDS = 3;

const RESTARTED_NOTE = "\n[the connection failed — the reply starts again]\n";

/** Sleep that the user's stop cuts short. */
const pause = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });

/** Tools that change nothing, so consecutive calls to them may run together. */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "read_file", "glob", "grep", "find_code", "file_api", "trace_calls", "repo_map", "web_fetch",
]);

/** Self-heal backoff for rate-limit re-issues: the n-th retry waits n × this many ms (1s, then 2s). */
const RATE_LIMIT_BACKOFF_MS = 1000;

export async function runAgentTurn(options: AgentTurnOptions): Promise<AgentTurnResult> {
  const {
    provider, system, messages, tools, permissions, guards, runId, sessionId, onEvent,
    interactive, permissionMode, autoMode, approval, onDelta, onThinking, interrupted, takeSteering, planApproved,
    toolHooks, toolPolicy, stopHooks, pendingChecks, onUsage, onContextPressure, onOverflow, onExecuted, signal,
  } = options;
  const maxRetries = options.maxConsecutiveRetries ?? 2;
  const toolDefs: Anthropic.Beta.BetaTool[] = tools.map((t) => t.definition);
  const workspaceRoot = options.workspaceRoot ?? tools.find((t) => t.root !== undefined)?.root;
  let steps = 0;
  let toolCalls = 0;
  let consecutiveRetries = 0;
  /** The current step was already trimmed and re-sent. */
  let trimmed = false;
  const trimAndRetry = async (): Promise<boolean> => {
    if (trimmed || onOverflow === undefined) return false;
    trimmed = true;
    return onOverflow();
  };
  let turnTokens = 0;
  const replyParts: string[] = [];
  /** Append an assistant turn AND accumulate its text blocks for replyText. */
  const appendAssistant = (message: Anthropic.Beta.BetaMessage): void => {
    // Nothing but thinking would be stored as an empty turn, which the API rejects.
    const stored = message.content.some(
      (b) => b.type !== "thinking" && b.type !== "redacted_thinking" && !(b.type === "text" && b.text === ""),
    );
    if (stored) history.appendAssistantTurn(messages, message);
    for (const b of message.content) {
      if (b.type === "text") replyParts.push(b.text);
    }
  };
  /** Terminal return: status/reason + counters + the turn's accumulated reply text. */
  const settle = (status: TurnStatus, reason?: string): AgentTurnResult => ({
    status,
    ...(reason !== undefined ? { reason } : {}),
    steps,
    toolCalls,
    replyText: replyParts.join("\n\n"),
    tokensUsed: turnTokens,
  });
  /**
   * C5 Stop event: runs the configured stop hooks when the turn is about to
   * settle "completed". A block feeds its reason back as model feedback and
   * continues the turn (bounded by MAX_STOP_CONTINUATIONS); past the cap the
   * turn settles honestly without running the hooks again. Returns the settle
   * result, or undefined to continue the loop.
   */
  let stopContinuations = 0;
  /** One tool call, the model's or the harness's own. */
  const run = (block: Anthropic.Beta.BetaToolUseBlock, emit: typeof onEvent, rules = permissions) =>
    executeToolCall(block, tools, rules, runId, emit, {
      interactive: interactive === true,
      mode: permissionMode,
      autoMode,
      approval,
      ...(toolHooks !== undefined ? { toolHooks } : {}),
      ...(toolPolicy !== undefined ? { toolPolicy } : {}),
      ...(onExecuted !== undefined ? { onExecuted } : {}),
      sessionId,
      ...(signal !== undefined ? { signal } : {}),
    });
  let checkRounds = 0;
  /** Run what is owed; true when a failure was handed back to the model. */
  const runOwedChecks = async (): Promise<boolean> => {
    if (checkRounds >= MAX_CHECK_ROUNDS) return false;
    const owed = pendingChecks?.() ?? [];
    if (owed.length === 0) return false;
    checkRounds++;
    const failures: string[] = [];
    for (const command of owed) {
      if (interrupted?.() === true) return false;
      // Same path as a model's call: permissions, approval, hooks and events apply.
      const result = await run(
        { type: "tool_use", id: `check_${String(checkRounds)}`, name: "run_command", input: { command, timeout_ms: null } },
        (event) => onEvent?.(event.type === "tool.call" ? { ...event, check: true } : event),
        // The project's own check needs no rule; the user's later rules still win.
        [{ action: "run_command", resource: command, effect: "allow" }, ...permissions],
      );
      const output = String(result.content);
      // Anything else means it did not run (denied, declined): nothing to report back.
      if (runFailure(output) !== undefined) failures.push(`$ ${command}\n${output}`);
    }
    if (failures.length === 0) return false;
    history.appendFeedback(
      messages,
      `This is Shepherd, the program running this session, not the user. It ran the project's checks on your changes and they did not pass:\n\n${failures.join("\n\n")}\n\nFix the cause without weakening or skipping the checks. What the user told you still applies: if a fix needs something they ruled out, such as editing a file they excluded, or they already accepted this failure, change nothing and say briefly that the check fails and why. Your reply is read by the user, so address them as "you".`,
    );
    return true;
  };
  const settleCompleted = async (reason?: string): Promise<AgentTurnResult | undefined> => {
    if (await runOwedChecks()) return undefined;
    if (interrupted?.() === true) return settle("interrupted", "the user interrupted the checks");
    if (stopHooks !== undefined) {
      if (stopContinuations >= MAX_STOP_CONTINUATIONS) {
        const capNote = `Stop hook blocked completion ${String(MAX_STOP_CONTINUATIONS)} times — continuation cap reached, completing anyway`;
        return settle("completed", reason !== undefined ? `${reason}; ${capNote}` : capNote);
      }
      const stop = await runStopHooks({ sessionId, stopHookActive: stopContinuations > 0 }, stopHooks);
      emitHookEvents(onEvent, runId, "stop", stop.results);
      if (stop.blocked) {
        stopContinuations++;
        history.appendFeedback(
          messages,
          `A Stop hook blocked this response from completing:\n${stop.blockReason ?? "Stop hook blocked completion"}\nContinue working and address the feedback; finish only when it is satisfied.`,
        );
        return undefined;
      }
    }
    return settle("completed", reason);
  };

  for (;;) {
    const wall = guards.checkWallClock();
    if (!wall.ok) return settle("guard-stop", wall.reason);

    // C1 interrupt seam: checked at the top of every iteration, before the
    // provider call. Esc wins over steering — a pending steering queue
    // survives the interrupt and starts the next turn instead of being lost.
    // Boundary-only: history is complete here (tool results were appended at
    // the end of the previous iteration), so settling is always valid.
    if (interrupted?.() === true) {
      return settle("interrupted", "the user interrupted the turn at the next safe boundary");
    }

    // C6 plan-approval seam: checked AFTER the interrupt check (Esc wins) and
    // BEFORE the steering drain (queued steering survives into the execution
    // turn). The exit_plan_mode tool flips the session's flag when the user
    // approves; settling here lets send() re-issue the turn with the full
    // toolset instead of continuing the read-only loop.
    if (planApproved?.() === true) {
      return settle("plan-approved", "the user approved the plan — execution continues in a follow-up turn with the full toolset");
    }

    // C1 steering seam: drained AFTER the interrupt check and BEFORE the
    // provider call — queued texts become ONE user message the model sees on
    // this step (same single-message shape as tool results).
    const steering = takeSteering?.() ?? [];
    if (steering.length > 0) history.appendSteering(messages, steering);

    steps++;
    onEvent?.({ type: "model.step", runId, sessionId, at: now() });

    let message: Anthropic.Beta.BetaMessage;
    /** Text of this attempt has reached the screen. */
    let shown = false;
    try {
      ({ message } = await provider.step({
        system,
        messages,
        tools: toolDefs,
        ...(onDelta !== undefined ? { onDelta: (text: string) => {
          shown = true;
          onDelta(text);
        } } : {}),
        ...(onThinking !== undefined ? { onThinking } : {}),
        ...(signal !== undefined ? { signal } : {}),
      }));
    } catch (err) {
      // The user's stop surfaces as whatever the provider throws for an aborted request.
      if (signal?.aborted === true) return settle("interrupted", "the user interrupted the model call");
      // Connection drops may be re-issued (cap 2 consecutive); typed errors surface as provider-error.
      if (err instanceof ProviderError && !err.retried && err.kind === "connection" && consecutiveRetries < maxRetries) {
        consecutiveRetries++;
        if (shown) onDelta?.(RESTARTED_NOTE);
        continue;
      }
      if (err instanceof ProviderError && err.overflow && (await trimAndRetry())) continue;
      // Self-heal: rate-limit and server errors are transient — re-issue with linear
      // backoff (1s, then 2s) under the same consecutive cap. Authentication,
      // api, and unknown errors stay fail-closed: a bad key does not heal.
      if (err instanceof ProviderError && !err.retried && (err.kind === "rate-limit" || err.retryable) && consecutiveRetries < maxRetries) {
        consecutiveRetries++;
        const wait = Math.max(err.retryAfterMs ?? 0, RATE_LIMIT_BACKOFF_MS * consecutiveRetries);
        await pause(wait, signal);
        if (shown) onDelta?.(RESTARTED_NOTE);
        continue;
      }
      const kind = err instanceof ProviderError ? err.kind : "unknown";
      return settle("provider-error", `provider error (${kind}): ${err instanceof Error ? err.message : String(err)}`);
    }

    // Count the step's tokens BEFORE the guard check — a guard-tripping step
    // still spent them, and cross-turn budgets must see that spend.
    turnTokens += usageTokens(message.usage);
    const usageCheck = guards.noteUsage(message.usage);
    if (!usageCheck.ok) {
      // A tripping step is still billed, though it never enters history.
      onUsage?.(message.usage, { discarded: true });
      return settle("guard-stop", usageCheck.reason);
    }
    onUsage?.(message.usage);

    const toolUses = message.content.filter(
      (b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use",
    );

    // The reply was cut off by the window itself: trim, and ask again without it.
    if ((message.stop_reason as string) === "model_context_window_exceeded" && (await trimAndRetry())) continue;
    trimmed = false;

    switch (message.stop_reason) {
      case "refusal":
        // Never run tools from a refused turn.
        return settle("refused", "model refused this turn (stop_reason: refusal) — tools were not executed");

      case "max_tokens": {
        if (toolUses.length > 0) {
          // Tool inputs may be silently truncated — don't execute; re-issue the turn.
          if (consecutiveRetries >= maxRetries) {
            return settle("retries-exhausted", `turn truncated by max_tokens ${maxRetries + 1} times in a row`);
          }
          consecutiveRetries++;
          appendAssistant(message);
          // Every tool_use needs a matching result or the next request is rejected.
          history.appendToolResults(
            messages,
            toolUses.map((pending) => ({
              tool_use_id: pending.id,
              type: "tool_result",
              is_error: true,
              content:
                "Your previous response was truncated by the max_tokens limit before tool inputs completed. This tool was not run. Continue, but break your work into smaller tool calls.",
            })),
          );
          continue;
        }
        // Text-only truncation: nothing was executed — accept the turn as-is.
        // (C5 stop hooks still fire here: a truncated response is a completion.)
        appendAssistant(message);
        const truncatedSettle = await settleCompleted("final response truncated by max_tokens (no tools executed)");
        if (truncatedSettle !== undefined) return truncatedSettle;
        continue;
      }

      case "pause_turn": {
        // Server paused (e.g. long generation): append the assistant turn and re-send.
        appendAssistant(message);
        if (consecutiveRetries >= maxRetries) {
          return settle("retries-exhausted", `pause_turn re-issues hit the cap (${maxRetries})`);
        }
        consecutiveRetries++;
        continue;
      }

      case "tool_use": {
        appendAssistant(message);
        consecutiveRetries = 0; // a successful tool-executing turn resets the consecutive counter
        const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
        // A call may share a batch only when nothing can stop to ask or observe it.
        const unattended =
          permissionMode !== "auto" && (toolHooks?.pre ?? []).length === 0 && (toolHooks?.post ?? []).length === 0;
        const together = (block: Anthropic.Beta.BetaToolUseBlock): boolean =>
          unattended &&
          READ_ONLY_TOOLS.has(block.name) &&
          evaluatePermission(permissions, block.name, toolResource(block.name, block.input), {
            interactive: interactive === true,
            mode: permissionMode,
            cwd: workspaceRoot,
          }).effect === "allow";
        let next = 0;
        while (next < toolUses.length) {
          // C1 interrupt seam: checked before EVERY tool execution. An
          // in-flight command is killed through the signal; at the between-blocks
          // boundary the remaining blocks get synthetic tool_results — every
          // tool_use has a matching result, so history stays valid for the
          // next model call (guard-stop does the same).
          if (interrupted?.() === true) {
            for (const pending of toolUses.slice(next)) {
              results.push({
                tool_use_id: pending.id,
                type: "tool_result",
                content: "Interrupted by the user before execution — this tool was not run.",
              });
            }
            history.appendToolResults(messages, results);
            return settle("interrupted", "the user interrupted the turn before pending tools executed");
          }
          // One call, or the run of read-only calls that starts here.
          const batch: Array<{ block: Anthropic.Beta.BetaToolUseBlock; fingerprint: string }> = [];
          let stuck: string | undefined;
          for (const block of toolUses.slice(next)) {
            const shares = together(block);
            if (batch.length > 0 && (!shares || interrupted?.() === true)) break;
            const fingerprint = toolCallFingerprint(block.name, block.input);
            const guard = guards.noteToolCall(fingerprint);
            if (!guard.ok) {
              stuck = guard.reason;
              break;
            }
            batch.push({ block, fingerprint });
            if (!shares) break;
          }
          next += batch.length;
          toolCalls += batch.length;
          // Events are held per call and released in order: a screen pairs each result with the call before it.
          const held: SessionEvent[][] = batch.map(() => []);
          const executed = await Promise.all(
            batch.map(({ block }, i) =>
              run(block, batch.length === 1 ? onEvent : (event) => held[i]?.push(event)),
            ),
          );
          for (const event of held.flat()) onEvent?.(event);
          for (const [i, result] of executed.entries()) {
            const call = batch[i];
            if (call === undefined) continue;
            const bounded =
              typeof result.content === "string"
                ? { ...result, content: boundOutput(result.content, MAX_TOOL_RESULT_CHARS, workspaceRoot) }
                : result;
            results.push(guards.noteResult(call.block.name, call.fingerprint, bounded));
          }
          if (stuck !== undefined) {
            // Guard fired mid-turn: stop now. Chat sessions send this history
            // again, so every unrun tool_use still gets its result.
            for (const pending of toolUses.slice(next)) {
              results.push({
                tool_use_id: pending.id,
                type: "tool_result",
                is_error: true,
                content: "The turn was stopped by a loop guard — this tool was not run.",
              });
            }
            history.appendToolResults(messages, results);
            return settle("guard-stop", stuck);
          }
        }
        // ALL tool results for this turn go in a SINGLE user message.
        history.appendToolResults(messages, results);
        // Mid-turn compaction seam (M6): runs between loop iterations, after
        // the tool results are appended — a long turn can't overflow the
        // window mid-flight.
        if (onContextPressure !== undefined) await onContextPressure();
        continue;
      }

      case "end_turn":
      case "stop_sequence": {
        // Self-heal: the model said nothing — no text block anywhere in the
        // turn, INCLUDING this message (replyParts only accumulates appended
        // turns). Nudge once (under the same consecutive cap) WITHOUT appending
        // the empty assistant message; an empty-content turn never enters
        // history. Cap exhausted → append + settle honestly with the reason.
        const messageHasText = message.content.some((b) => b.type === "text");
        if (replyParts.length === 0 && !messageHasText && consecutiveRetries < maxRetries) {
          consecutiveRetries++;
          history.appendFeedback(
            messages,
            "Your previous response was empty — the turn produced no reply text. Respond now with the actual answer or next step.",
          );
          continue;
        }
        // A turn with no text (nothing, or thinking only) never enters history:
        // the API rejects an empty assistant message once it is no longer last.
        appendAssistant(message);
        if (replyParts.length === 0) {
          const emptySettle = await settleCompleted(`model returned an empty response ${maxRetries + 1} times in a row`);
          if (emptySettle !== undefined) return emptySettle;
          continue;
        }
        // C5 Stop event: fires here — a block feeds the reason back and
        // continues the turn (bounded); every continuation is a normal loop
        // iteration, so the token/wall/stuck guards still apply.
        const stopSettle = await settleCompleted();
        if (stopSettle !== undefined) return stopSettle;
        continue;
      }

      default: {
        // compaction / model_context_window_exceeded / anything unexpected.
        return settle("provider-error", `model stopped unexpectedly (stop_reason: ${String(message.stop_reason)})`);
      }
    }
  }
}

// ── Tool execution ──────────────────────────────────────────────────────

async function executeToolCall(
  block: Anthropic.Beta.BetaToolUseBlock,
  tools: ToolExecutor[],
  permissions: readonly PermissionRule[],
  runId: string,
  onEvent?: (event: SessionEvent) => void,
  execCtx?: {
    interactive: boolean;
    mode?: PermissionMode;
    autoMode?: AutoMode | undefined;
    approval?: (request: ApprovalRequest) => Promise<boolean>;
    /** Per-tool hook config (cwd + sandbox come from the caller's execution context). */
    toolHooks?: ToolHookConfig;
    /** Deterministic tool policy (docs-driven enforcement) — judged after hooks, before the permission gate. */
    toolPolicy?: ToolPolicy;
    /** Session id handed to hooks via stdin. */
    sessionId: string;
    onExecuted?: AgentTurnOptions["onExecuted"];
    signal?: AbortSignal;
  },
): Promise<Anthropic.Beta.BetaToolResultBlockParam> {
  const tool = tools.find((t) => t.name === block.name);
  if (tool === undefined) {
    onEvent?.({ type: "tool.result", runId, tool: block.name, ok: false, at: now() });
    return errorResult(block.id, `unknown tool '${block.name}' — available tools: ${tools.map((t) => t.name).join(", ")}`);
  }

  // Client owns validation: strict tools + eager_input_streaming means the
  // SDK's tolerant parser can return silently-truncated input instead of throwing.
  const validationError = validateToolInput(tool.definition.input_schema, block.input);
  if (validationError !== null) {
    onEvent?.({ type: "tool.result", runId, tool: block.name, ok: false, at: now() });
    if (validationError.startsWith("INVALID_JSON")) {
      return {
        tool_use_id: block.id,
        type: "tool_result",
        is_error: true,
        content: JSON.stringify({ INVALID_JSON: block.input }),
      };
    }
    return errorResult(block.id, validationError);
  }

  let resource = toolResource(block.name, block.input);
  // Emit the call with a display summary (command/path) BEFORE the gate — the
  // TUI renders what the agent is attempting, including denied attempts.
  onEvent?.({
    type: "tool.call",
    runId,
    tool: block.name,
    ...(resource !== "" ? { inputSummary: truncateSummary(resource) } : {}),
    at: now(),
  });

  // ── PreToolUse hooks (fail-closed, Claude Code-compatible) ─────────────
  // They run BEFORE the permission gate: a hook deny short-circuits the call,
  // and rewrites merge into the input that executes AND that the gate matches.
  let input = block.input;
  /** The person already said yes to this call. */
  let consented = false;
  let preContext: string | undefined;
  const toolHooks = execCtx?.toolHooks;
  if (toolHooks !== undefined && (toolHooks.pre ?? []).length > 0) {
    const pre = await runPreToolHooks(
      {
        toolName: block.name,
        toolInput: block.input,
        cwd: toolHooks.cwd,
        ...(execCtx?.sessionId !== undefined ? { sessionId: execCtx.sessionId } : {}),
      },
      toolHooks,
    );
    emitHookEvents(onEvent, runId, "pre-tool-use", pre.results);
    if (pre.shouldBlock) {
      onEvent?.({ type: "tool.result", runId, tool: block.name, ok: false, at: now() });
      return errorResult(block.id, `blocked by PreToolUse hook: ${pre.reason ?? "denied"}`);
    }
    // Rewrites: shallow-merge over the model's input, re-validate against the
    // tool schema, and recompute the permission resource — the gate must match
    // what ACTUALLY executes, not what the model asked for.
    if (pre.updatedInput !== undefined) {
      const merged = {
        ...(block.input as Record<string, unknown>),
        ...(pre.updatedInput as Record<string, unknown>),
      };
      const rewriteError = validateToolInput(tool.definition.input_schema, merged);
      if (rewriteError !== null) {
        onEvent?.({ type: "tool.result", runId, tool: block.name, ok: false, at: now() });
        return errorResult(block.id, `blocked by PreToolUse hook: updatedInput failed validation — ${rewriteError}`);
      }
      input = merged;
      resource = toolResource(block.name, input);
    }
    if (pre.decision === "ask") {
      if (execCtx?.approval !== undefined) {
        const granted = await execCtx.approval({
          tool: block.name,
          resource,
          reason: pre.reason ?? "a PreToolUse hook requires user approval for this action",
        });
        consented = granted;
        if (!granted) {
          execCtx.autoMode?.heard({ kind: "declined", tool: block.name, input: resource });
          onEvent?.({ type: "tool.result", runId, tool: block.name, ok: false, at: now() });
          return errorResult(
            block.id,
            "the user declined this action (a PreToolUse hook required approval). Do not retry it; find another way within policy, or stop and explain why the task cannot proceed.",
          );
        }
      } else {
        // Unattended run: ask degrades to deny — fail-closed, never a silent pass.
        onEvent?.({ type: "tool.result", runId, tool: block.name, ok: false, at: now() });
        return errorResult(
          block.id,
          `blocked by PreToolUse hook: ${pre.reason ?? "hook requires user approval, but this run has no approval seam"}`,
        );
      }
    }
    if (pre.additionalContext !== undefined) preContext = pre.additionalContext;
  }

  // ── Tool policy (docs-driven enforcement, R3) ──────────────────────────
  // Judged AFTER PreToolUse hooks — rewrites merged into `input` and `resource`
  // recomputed above, so the policy sees the final form — and BEFORE the
  // permission gate. A blocked call comes back as an is_error result with the
  // same denial-feedback pattern the permission gate uses.
  const policy = execCtx?.toolPolicy;
  if (policy !== undefined) {
    const policyBlock = policy.judge(block.name, resource);
    if (policyBlock !== null) {
      onEvent?.({ type: "tool.result", runId, tool: block.name, ok: false, at: now() });
      return errorResult(block.id, policyBlock);
    }
  }

  // Permission gate before execution (policy-as-config; unattended ask→deny,
  // interactive ask→user via the approval seam).
  const auto = execCtx?.autoMode;
  // Auto mode needs someone to fall back to, so it exists only in interactive runs.
  const reviewing =
    auto !== undefined && execCtx?.mode === "auto" && execCtx.interactive && execCtx.approval !== undefined;
  const rules = reviewing ? narrowRules(permissions) : permissions;
  const decision = evaluatePermission(rules, block.name, resource, {
    interactive: execCtx?.interactive === true,
    mode: execCtx?.mode,
    cwd: tool.root,
  });
  let ask: string | null = null;
  /** The classifier's yes, which stands in for the person's. */
  let cleared = false;
  if (decision.effect === "ask") {
    ask =
      decision.rule !== undefined
        ? "a configured permission rule requires approval for this action"
        : "this command is not in the safe-command list and no config rule matched — user approval requested";
  }
  if (
    reviewing &&
    !consented &&
    needsReview(rules, decision, {
      tool: block.name,
      resource,
      root: tool.root ?? process.cwd(),
      external: auto.isExternal(block.name),
    })
  ) {
    const verdict = await auto.review(block.name, input, execCtx.signal);
    if (execCtx.signal?.aborted === true) {
      onEvent?.({ type: "tool.result", runId, tool: block.name, ok: false, at: now() });
      return errorResult(block.id, "stopped by the user before it ran");
    }
    if (verdict.kind === "allow") {
      ask = null;
      cleared = true;
    } else {
      onEvent?.({ type: "auto.held", runId, tool: block.name, verdict: verdict.kind, reason: verdict.reason, at: now() });
      if (verdict.kind === "block") {
        auto.sawCall(block.name, input);
        onEvent?.({ type: "tool.result", runId, tool: block.name, ok: false, at: now() });
        return errorResult(
          block.id,
          `blocked by auto mode: ${verdict.reason}. Do not work around this. Take a safer route, or tell the user what you wanted to do and why.`,
        );
      }
      ask = verdict.reason;
    }
  }
  auto?.sawCall(block.name, input);
  if (ask !== null && execCtx?.approval !== undefined) {
    // M5 interactive seam: the user decides. Granted → execute; declined → feedback.
    const granted = await execCtx.approval({ tool: block.name, resource, reason: ask });
    if (!granted) {
      auto?.heard({ kind: "declined", tool: block.name, input: resource });
      onEvent?.({ type: "tool.result", runId, tool: block.name, ok: false, at: now() });
      return errorResult(
        block.id,
        "the user declined this action. Do not retry it; find another way within policy, or stop and explain why the task cannot proceed.",
      );
    }
    auto?.approved();
  } else if (decision.effect !== "allow" && !cleared) {
    const feedback = decisionFeedback(decision);
    onEvent?.({ type: "tool.result", runId, tool: block.name, ok: false, at: now() });
    // Denials are fed back as CorrectedError-style feedback.
    return errorResult(block.id, feedback);
  }

  try {
    const result = await tool.execute(input, execCtx?.signal);
    execCtx?.onExecuted?.(block.name, input, result.content, result.isError === true);
    const exit = block.name === "run_command" ? runFailure(result.content) : undefined;
    onEvent?.({ type: "tool.result", runId, tool: block.name, ok: !result.isError, ...(exit !== undefined ? { exit } : {}), at: now() });
    return await withPostHooks(block, input, result.content, result.isError === true, preContext, execCtx, runId, onEvent);
  } catch (err) {
    // Unexpected tool failures come back as is_error results too — the model
    // gets a chance to correct; failed tools are never dropped. Post hooks run
    // on BOTH paths (advisory: they annotate, never undo).
    onEvent?.({ type: "tool.result", runId, tool: block.name, ok: false, at: now() });
    return await withPostHooks(
      block,
      input,
      err instanceof Error ? err.message : String(err),
      true,
      preContext,
      execCtx,
      runId,
      onEvent,
    );
  }
}

/**
 * Shape the final tool_result, annotating it with hook context:
 *  - pre-tool-use `additionalContext` (what the hook wanted the model to know)
 *  - post-tool-use `additionalContexts` + `feedbackMessage` (advisory)
 * Hooks see the RAW tool output; annotations are appended for the model.
 */
async function withPostHooks(
  block: Anthropic.Beta.BetaToolUseBlock,
  input: unknown,
  content: string,
  isError: boolean,
  preContext: string | undefined,
  execCtx: { sessionId: string; toolHooks?: ToolHookConfig } | undefined,
  runId: string,
  onEvent?: (event: SessionEvent) => void,
): Promise<Anthropic.Beta.BetaToolResultBlockParam> {
  let annotated =
    preContext !== undefined ? `${content}\n\n[pre-tool-use context]\n${preContext}` : content;
  const toolHooks = execCtx?.toolHooks;
  if (toolHooks !== undefined && (toolHooks.post ?? []).length > 0) {
    const post = await runPostToolHooks(
      {
        toolName: block.name,
        toolInput: input,
        // Context field names are camelCase; runPostToolHooks maps them to
        // the tool_response / tool_error stdin fields itself.
        ...(isError ? { toolError: content } : { toolResponse: content }),
        cwd: toolHooks.cwd,
        ...(execCtx?.sessionId !== undefined ? { sessionId: execCtx.sessionId } : {}),
      },
      toolHooks,
    );
    emitHookEvents(onEvent, runId, "post-tool-use", post.results);
    for (const ctx of post.additionalContexts ?? []) {
      annotated += `\n\n[post-tool-use context]\n${ctx}`;
    }
    if (post.feedbackMessage !== undefined) {
      annotated += `\n\n[post-tool-use feedback]\n${post.feedbackMessage}`;
    }
  }
  const base = { tool_use_id: block.id, type: "tool_result" as const, content: annotated };
  return isError ? { ...base, is_error: true } : base;
}

/**
 * Record each hook outcome as a hook SessionEvent (audit trail). ToolHookResult
 * (pre/post-tool-use) and StopHookResult (C5) are both structurally assignable
 * here — their decision unions are subsets of the SessionEvent hook union.
 */
interface HookEventResult {
  command: string;
  decision: HookDecisionResult | "ask" | "block";
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  outputExcerpt?: string;
  error?: string;
}

function emitHookEvents(
  onEvent: ((event: SessionEvent) => void) | undefined,
  runId: string,
  event: "pre-tool-use" | "post-tool-use" | "stop",
  results: HookEventResult[],
): void {
  for (const r of results) {
    const excerpt = r.outputExcerpt !== undefined ? r.outputExcerpt : r.error;
    onEvent?.({
      type: "hook",
      runId,
      event,
      command: r.command,
      decision: r.decision,
      exitCode: r.exitCode,
      durationMs: r.durationMs,
      ...(excerpt !== undefined ? { outputExcerpt: excerpt } : {}),
      at: now(),
    });
  }
}

function errorResult(toolUseId: string, message: string): Anthropic.Beta.BetaToolResultBlockParam {
  return { tool_use_id: toolUseId, type: "tool_result", is_error: true, content: message };
}

/** Display summary for tool.call events (M5 TUI): one line, truncated. */
function truncateSummary(resource: string): string {
  const oneLine = resource.replace(/\s+/g, " ").trim();
  return oneLine.length > 160 ? `${oneLine.slice(0, 157)}...` : oneLine;
}

/** The resource a permission rule matches against: file path, command string, search pattern, task description, or fetch URL. */
function toolResource(name: string, input: unknown): string {
  if (typeof input !== "object" || input === null) return "";
  const rec = input as Record<string, unknown>;
  if (name === "run_command") return typeof rec["command"] === "string" ? rec["command"] : "";
  if (name === "glob" || name === "grep") return typeof rec["pattern"] === "string" ? rec["pattern"] : "";
  if (name === "task") return typeof rec["description"] === "string" ? rec["description"] : "";
  if (name === "web_fetch") return typeof rec["url"] === "string" ? rec["url"] : "";
  // D2 (R6): lsp_diagnostics → comma-joined requested paths, strings only.
  // toolResource also runs on raw pre-validation input (display + hooks), so
  // non-string elements are filtered instead of trusted. No policy change:
  // the tool default-allows like file tools; the plan-mode allowlist is unchanged.
  if (name === "lsp_diagnostics") {
    const paths = rec["paths"];
    return Array.isArray(paths) ? paths.filter((p): p is string => typeof p === "string").join(", ") : "";
  }
  return typeof rec["path"] === "string" ? rec["path"] : "";
}