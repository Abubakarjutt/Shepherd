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
 *  - connection drops re-issue the turn (cap 2 consecutive); typed API errors
 *    are not retried here — the SDK's maxRetries already handles transients
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { ApprovalRequest, PermissionMode, PermissionRule, SessionEvent } from "../types";
import type { Provider } from "../providers";
import { ProviderError } from "../providers";
import type { ToolExecutor } from "../tools";
import { validateToolInput } from "../tools";
import { decisionFeedback, evaluatePermission } from "../permissions/policy";
import { LoopGuards, toolCallFingerprint } from "./guards";
import * as history from "./history";

export type TurnStatus =
  | "completed" // model finished (end_turn / stop_sequence, or accepted truncated text-only turn)
  | "refused" // stop_reason refusal — tools were NOT executed
  | "guard-stop" // a loop guard fired (stuck / budget / wall clock)
  | "provider-error" // provider failed (auth / rate-limit / api / unexpected stop)
  | "retries-exhausted"; // consecutive truncated / re-issued turns hit the cap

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
  /** M5 approval seam: presented an ApprovalRequest, returns whether the user granted it. */
  approval?: (request: ApprovalRequest) => Promise<boolean>;
  /** M6 live display: provider streams assistant TEXT deltas through here as they arrive. */
  onDelta?: (text: string) => void;
}

export interface AgentTurnResult {
  status: TurnStatus;
  reason?: string;
  steps: number;
  toolCalls: number;
}

const now = (): string => new Date().toISOString();

export async function runAgentTurn(options: AgentTurnOptions): Promise<AgentTurnResult> {
  const {
    provider, system, messages, tools, permissions, guards, runId, sessionId, onEvent,
    interactive, permissionMode, approval, onDelta,
  } = options;
  const maxRetries = options.maxConsecutiveRetries ?? 2;
  const toolDefs: Anthropic.Beta.BetaTool[] = tools.map((t) => t.definition);
  let steps = 0;
  let toolCalls = 0;
  let consecutiveRetries = 0;

  for (;;) {
    const wall = guards.checkWallClock();
    if (!wall.ok) return { status: "guard-stop", reason: wall.reason, steps, toolCalls };

    steps++;
    onEvent?.({ type: "model.step", runId, sessionId, at: now() });

    let message: Anthropic.Beta.BetaMessage;
    try {
      ({ message } = await provider.step({
        system,
        messages,
        tools: toolDefs,
        ...(onDelta !== undefined ? { onDelta } : {}),
      }));
    } catch (err) {
      // Connection drops may be re-issued (cap 2 consecutive); typed errors surface as provider-error.
      if (err instanceof ProviderError && err.kind === "connection" && consecutiveRetries < maxRetries) {
        consecutiveRetries++;
        continue;
      }
      const kind = err instanceof ProviderError ? err.kind : "unknown";
      return {
        status: "provider-error",
        reason: `provider error (${kind}): ${err instanceof Error ? err.message : String(err)}`,
        steps,
        toolCalls,
      };
    }

    const usageCheck = guards.noteUsage(message.usage);
    if (!usageCheck.ok) return { status: "guard-stop", reason: usageCheck.reason, steps, toolCalls };

    const toolUses = message.content.filter(
      (b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use",
    );

    switch (message.stop_reason) {
      case "refusal":
        // Never run tools from a refused turn.
        return {
          status: "refused",
          reason: "model refused this turn (stop_reason: refusal) — tools were not executed",
          steps,
          toolCalls,
        };

      case "max_tokens": {
        if (toolUses.length > 0) {
          // Tool inputs may be silently truncated — don't execute; re-issue the turn.
          if (consecutiveRetries >= maxRetries) {
            return {
              status: "retries-exhausted",
              reason: `turn truncated by max_tokens ${maxRetries + 1} times in a row`,
              steps,
              toolCalls,
            };
          }
          consecutiveRetries++;
          history.appendAssistantTurn(messages, message);
          history.appendFeedback(
            messages,
            "Your previous response was truncated by the max_tokens limit before tool inputs completed. Continue, but break your work into smaller tool calls.",
          );
          continue;
        }
        // Text-only truncation: nothing was executed — accept the turn as-is.
        history.appendAssistantTurn(messages, message);
        return { status: "completed", reason: "final response truncated by max_tokens (no tools executed)", steps, toolCalls };
      }

      case "pause_turn": {
        // Server paused (e.g. long generation): append the assistant turn and re-send.
        history.appendAssistantTurn(messages, message);
        if (consecutiveRetries >= maxRetries) {
          return { status: "retries-exhausted", reason: `pause_turn re-issues hit the cap (${maxRetries})`, steps, toolCalls };
        }
        consecutiveRetries++;
        continue;
      }

      case "tool_use": {
        history.appendAssistantTurn(messages, message);
        consecutiveRetries = 0; // a successful tool-executing turn resets the consecutive counter
        const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
        for (const block of toolUses) {
          const guard = guards.noteToolCall(toolCallFingerprint(block.name, block.input));
          if (!guard.ok) {
            // Guard fired mid-turn: stop now. Collected results are dropped —
            // the assistant turn has no tool_results, but the loop ends here,
            // so the conversation is never re-sent in this state.
            return { status: "guard-stop", reason: guard.reason, steps, toolCalls };
          }
          toolCalls++;
          results.push(
            await executeToolCall(block, tools, permissions, runId, onEvent, {
              interactive: interactive === true,
              mode: permissionMode,
              approval,
            }),
          );
        }
        // ALL tool results for this turn go in a SINGLE user message.
        history.appendToolResults(messages, results);
        continue;
      }

      case "end_turn":
      case "stop_sequence": {
        history.appendAssistantTurn(messages, message);
        return { status: "completed", steps, toolCalls };
      }

      default: {
        // compaction / model_context_window_exceeded / anything unexpected.
        return {
          status: "provider-error",
          reason: `model stopped unexpectedly (stop_reason: ${String(message.stop_reason)})`,
          steps,
          toolCalls,
        };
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
  execCtx?: { interactive: boolean; mode?: PermissionMode; approval?: (request: ApprovalRequest) => Promise<boolean> },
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

  const resource = toolResource(block.name, block.input);
  // Emit the call with a display summary (command/path) BEFORE the gate — the
  // TUI renders what the agent is attempting, including denied attempts.
  onEvent?.({
    type: "tool.call",
    runId,
    tool: block.name,
    ...(resource !== "" ? { inputSummary: truncateSummary(resource) } : {}),
    at: now(),
  });

  // Permission gate before execution (policy-as-config; unattended ask→deny,
  // interactive ask→user via the approval seam).
  const decision = evaluatePermission(permissions, block.name, resource, {
    interactive: execCtx?.interactive === true,
    mode: execCtx?.mode,
  });
  if (decision.effect === "ask" && execCtx?.approval !== undefined) {
    // M5 interactive seam: the user decides. Granted → execute; declined → feedback.
    const granted = await execCtx.approval({
      tool: block.name,
      resource,
      reason:
        decision.rule !== undefined
          ? "a configured permission rule requires approval for this action"
          : "this command is not in the safe-command list and no config rule matched — user approval requested",
    });
    if (!granted) {
      onEvent?.({ type: "tool.result", runId, tool: block.name, ok: false, at: now() });
      return errorResult(
        block.id,
        "the user declined this action. Do not retry it; find another way within policy, or stop and explain why the task cannot proceed.",
      );
    }
  } else if (decision.effect !== "allow") {
    const feedback = decisionFeedback(decision);
    onEvent?.({ type: "tool.result", runId, tool: block.name, ok: false, at: now() });
    // Denials are fed back as CorrectedError-style feedback.
    return errorResult(block.id, feedback);
  }

  try {
    const result = await tool.execute(block.input);
    onEvent?.({ type: "tool.result", runId, tool: block.name, ok: !result.isError, at: now() });
    const base = { tool_use_id: block.id, type: "tool_result" as const, content: result.content };
    return result.isError === true ? { ...base, is_error: true } : base;
  } catch (err) {
    // Unexpected tool failures come back as is_error results too — the model
    // gets a chance to correct; failed tools are never dropped.
    onEvent?.({ type: "tool.result", runId, tool: block.name, ok: false, at: now() });
    return errorResult(block.id, err instanceof Error ? err.message : String(err));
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

/** The resource a permission rule matches against: file path, command string, or search pattern. */
function toolResource(name: string, input: unknown): string {
  if (typeof input !== "object" || input === null) return "";
  const rec = input as Record<string, unknown>;
  if (name === "run_command") return typeof rec["command"] === "string" ? rec["command"] : "";
  if (name === "glob" || name === "grep") return typeof rec["pattern"] === "string" ? rec["pattern"] : "";
  return typeof rec["path"] === "string" ? rec["path"] : "";
}