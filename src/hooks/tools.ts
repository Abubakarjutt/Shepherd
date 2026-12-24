/**
 * Per-tool hook engine (PreToolUse / PostToolUse) — Claude Code-compatible
 * substrate, sibling of the run-level gate hooks in engine.ts.
 *
 * A hook is a shell command configured in `.shepherd.yaml` (hooks.preToolUse /
 * hooks.postToolUse). It receives the call context as JSON on stdin and decides
 * by exit code (structured JSON on stdout is honored on exit 0 only):
 *
 *   PreToolUse  (fail-closed — a policy check that could not run is never a silent pass):
 *     exit 0 = allow (stdout JSON may say allow / deny / ask, rewrite input, add context)
 *     exit 2 = deny — stderr carries the reason fed back to the model
 *     exit 49 = deny (Crush-style halt blocks this call)
 *     anything else / timeout / spawn failure = DENY
 *   PostToolUse (advisory — runs after execution, never undoes it):
 *     exit 0 = continue (stdout JSON may add context)
 *     exit 2 = stderr is fed back to the model (the self-correction channel)
 *     anything else / timeout / error = ignored, recorded only
 *
 * Aggregation across multiple pre-tool-use hooks: deny > ask > allow;
 * updatedInput patches shallow-merge in hook order (later hooks override).
 *
 * C5 matcher: a per-tool entry may carry `matcher` — undefined/empty or `*`
 * matches every tool; otherwise `|`-separated alternatives are exact-matched
 * against the tool name (no regex). Non-matching entries are skipped
 * entirely: not executed, not recorded, no SessionEvent.
 */

import { runCommand } from "../gates/runner";
import type { RunResult } from "../gates/runner";
import type {
  HookEntry,
  PostToolUseOutcome,
  PreToolUseOutcome,
  SandboxConfig,
} from "../types";
import { DEFAULT_HOOK_TIMEOUT_MS } from "./engine";

/** Everything a tool-hook run needs: entries plus the caller's execution context. */
export interface ToolHookConfig {
  pre?: HookEntry[];
  post?: HookEntry[];
  /** Workspace root — hooks run here, under the caller's sandbox. */
  cwd: string;
  sandbox: SandboxConfig;
  /** Progress narration (defaults to silent; audit travels via SessionEvents). */
  log?: (msg: string) => void;
}

/** One hook command's outcome — decision ⊂ SessionEvent hook decision union. */
export interface ToolHookResult {
  command: string;
  decision: "allow" | "deny" | "ask" | "error";
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  outputExcerpt?: string;
  error?: string;
}

export interface PreToolUseRun extends PreToolUseOutcome {
  /** Per-command outcomes (for hook SessionEvents), in configured order. */
  results: ToolHookResult[];
}

export interface PostToolUseRun extends PostToolUseOutcome {
  results: ToolHookResult[];
}

export interface PreToolHookContext {
  toolName: string;
  toolInput: unknown;
  cwd: string;
  sessionId?: string;
}

export interface PostToolHookContext {
  toolName: string;
  toolInput: unknown;
  /** Successful tool output (success path only). */
  toolResponse?: string;
  /** Failed tool output (error path only). */
  toolError?: string;
  cwd: string;
  sessionId?: string;
}

/** Hook-provided context stays bounded — a chatty hook must not flood the model. */
const MAX_HOOK_CONTEXT_CHARS = 8192;

/** Tool output handed to post hooks stays bounded too — hooks are advisory, not a firehose. */
const MAX_TOOL_RESPONSE_CHARS = 8192;

/** Shared with stop.ts (C5) — same bound, same truncation note. */
export function boundedContext(text: string): string {
  return text.length > MAX_HOOK_CONTEXT_CHARS
    ? `${text.slice(0, MAX_HOOK_CONTEXT_CHARS)}\n[hook output truncated at ${MAX_HOOK_CONTEXT_CHARS} chars]`
    : text;
}

function boundedToolPayload(text: string): string {
  return text.length > MAX_TOOL_RESPONSE_CHARS
    ? `${text.slice(0, MAX_TOOL_RESPONSE_CHARS)}\n[tool output truncated at ${MAX_TOOL_RESPONSE_CHARS} chars]`
    : text;
}

/** Parse a hook's stdout as a JSON object (null when absent / not an object). Shared with stop.ts (C5). */
export function parseHookJson(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (trimmed === "") return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Extract `hookSpecificOutput` for the expected event (Claude Code shape). */
function hookSpecificOutput(
  parsed: Record<string, unknown> | null,
  eventName: "PreToolUse" | "PostToolUse",
): Record<string, unknown> | null {
  if (parsed === null) return null;
  const raw = parsed["hookSpecificOutput"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec["hookEventName"] !== eventName) return null;
  return rec;
}

/**
 * C5 matcher semantics (Claude Code-compatible subset): undefined/empty or
 * `*` matches every tool; otherwise the pattern is split on `|` and each
 * alternative is exact-matched against the tool name. No regex, no glob
 * beyond `*` — a ReDoS-free scoping field for hook config.
 */
export function matcherMatches(matcher: string | undefined, toolName: string): boolean {
  if (matcher === undefined || matcher === "" || matcher === "*") return true;
  return matcher.split("|").some((alt) => alt === toolName);
}

interface PreHookEffect {
  decision: "allow" | "deny" | "ask" | "error";
  reason?: string;
  /** Only set when the hook returned a plain-object updatedInput. */
  updatedInput?: Record<string, unknown>;
  additionalContext?: string;
}

/** Map one hook's RunResult to its effect — exit-code protocol first, JSON on exit 0. */
function classifyPreHook(run: RunResult): PreHookEffect {
  if (run.error !== undefined) return { decision: "error", reason: run.error };
  if (run.timedOut) return { decision: "error", reason: "hook timed out" };
  if (run.exitCode === 0) {
    const json = hookSpecificOutput(parseHookJson(run.stdout), "PreToolUse");
    if (json === null) return { decision: "allow" };
    // No decision (or an unknown one) is an allow that still carries its rewrite and context.
    const raw = json["permissionDecision"];
    const decision = raw === "deny" || raw === "ask" ? raw : "allow";
    // updatedInput must be a plain object — anything else fails closed as an error.
    if (json["updatedInput"] !== undefined) {
      const ui = json["updatedInput"];
      if (typeof ui !== "object" || ui === null || Array.isArray(ui)) {
        return { decision: "error", reason: "hookSpecificOutput.updatedInput must be a JSON object" };
      }
    }
    const reason = typeof json["permissionDecisionReason"] === "string" ? boundedContext(json["permissionDecisionReason"]) : undefined;
    const ctx = json["additionalContext"];
    const additionalContext =
      typeof ctx === "string" && ctx.trim() !== "" ? boundedContext(ctx) : undefined;
    return {
      decision,
      ...(reason !== undefined ? { reason } : {}),
      ...(json["updatedInput"] !== undefined ? { updatedInput: json["updatedInput"] as Record<string, unknown> } : {}),
      ...(additionalContext !== undefined ? { additionalContext } : {}),
    };
  }
  if (run.exitCode === 2) {
    const reason = run.stderr.trim();
    return { decision: "deny", ...(reason !== "" ? { reason: boundedContext(reason) } : {}) };
  }
  if (run.exitCode === 49) {
    // Crush-style halt: in tool context a halt blocks THIS call.
    const reason = run.stderr.trim();
    return { decision: "deny", reason: reason !== "" ? boundedContext(reason) : "hook signalled halt (exit 49)" };
  }
  return { decision: "error", reason: boundedContext(`hook exited unexpectedly (exit ${String(run.exitCode)})`) };
}

/**
 * Run every configured pre-tool-use hook for one call. Fail-closed: an
 * errored / timed-out / unexpected-exit hook denies the call — the aggregate
 * is never a silent pass. Multiple hooks: deny > ask > allow, updatedInput
 * patches merge in hook order (a rewrite never survives a deny).
 */
export async function runPreToolHooks(context: PreToolHookContext, config: ToolHookConfig): Promise<PreToolUseRun> {
  const log = config.log ?? (() => {});
  // C5 matcher: non-matching entries are skipped entirely — not executed,
  // not recorded, no SessionEvent. Zero matches → the pass is a no-op.
  const entries = (config.pre ?? []).filter((e) => matcherMatches(e.matcher, context.toolName));
  const stdinData = JSON.stringify({
    hook_event_name: "PreToolUse",
    tool_name: context.toolName,
    tool_input: context.toolInput,
    cwd: context.cwd,
    ...(context.sessionId !== undefined ? { session_id: context.sessionId } : {}),
  });

  const results: ToolHookResult[] = [];
  let blocked = false;
  let blockReason = "";
  let askReason = "";
  let updatedInput: Record<string, unknown> | undefined;
  let additionalContext: string | undefined;

  for (const entry of entries) {
    log(`▶ hook pre-tool-use: ${entry.command}`);
    const run = await runCommand(entry.command, {
      sandbox: config.sandbox,
      timeoutMs: entry.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
      cwd: context.cwd,
      stdinData,
    });
    const effect = classifyPreHook(run);
    results.push({
      command: entry.command,
      decision: effect.decision,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      durationMs: run.durationMs,
      ...(run.output !== "" ? { outputExcerpt: run.output } : {}),
      ...(run.error !== undefined ? { error: run.error } : {}),
    });
    const code = run.exitCode !== null ? ` (exit ${run.exitCode})` : "";
    log(`  hook pre-tool-use: ${effect.decision}${code} · ${run.durationMs}ms`);

    if (effect.decision === "error") {
      // Fail closed: never a silent pass.
      blocked = true;
      if (blockReason === "") blockReason = effect.reason ?? "PreToolUse hook could not run";
    } else if (effect.decision === "deny") {
      blocked = true;
      if (blockReason === "") blockReason = effect.reason ?? "PreToolUse hook denied this call";
    } else {
      if (effect.decision === "ask" && askReason === "") {
        askReason = effect.reason ?? "PreToolUse hook requires user approval";
      }
      // Rewrites + context ride along with allow AND ask decisions.
      if (effect.updatedInput !== undefined) {
        updatedInput = { ...(updatedInput ?? {}), ...effect.updatedInput };
      }
      if (effect.additionalContext !== undefined && additionalContext === undefined) {
        additionalContext = effect.additionalContext;
      }
    }
  }

  return {
    shouldBlock: blocked,
    decision: blocked ? "deny" : askReason !== "" ? "ask" : "allow",
    ...(blocked ? { reason: blockReason } : askReason !== "" ? { reason: askReason } : {}),
    // A rewrite or context never survives a deny — the call is not happening.
    ...(!blocked && updatedInput !== undefined ? { updatedInput } : {}),
    ...(!blocked && additionalContext !== undefined ? { additionalContext } : {}),
    results,
  };
}

/**
 * Run every configured post-tool-use hook after execution. Advisory only:
 * errors / timeouts / unexpected exits are recorded but never change the
 * outcome (shouldBlock is always false — a post hook cannot undo a call).
 */
export async function runPostToolHooks(context: PostToolHookContext, config: ToolHookConfig): Promise<PostToolUseRun> {
  const log = config.log ?? (() => {});
  // C5 matcher: same scoping as pre-tool-use — a non-matching post hook never runs.
  const entries = (config.post ?? []).filter((e) => matcherMatches(e.matcher, context.toolName));
  const responseText =
    context.toolResponse !== undefined ? boundedToolPayload(context.toolResponse) : undefined;
  const errorText = context.toolError !== undefined ? boundedToolPayload(context.toolError) : undefined;
  const stdinData = JSON.stringify({
    hook_event_name: "PostToolUse",
    tool_name: context.toolName,
    tool_input: context.toolInput,
    ...(responseText !== undefined ? { tool_response: responseText } : {}),
    ...(errorText !== undefined ? { tool_error: errorText } : {}),
    cwd: context.cwd,
    ...(context.sessionId !== undefined ? { session_id: context.sessionId } : {}),
  });

  const results: ToolHookResult[] = [];
  const additionalContexts: string[] = [];
  let feedbackMessage: string | undefined;

  for (const entry of entries) {
    log(`▶ hook post-tool-use: ${entry.command}`);
    const run = await runCommand(entry.command, {
      sandbox: config.sandbox,
      timeoutMs: entry.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
      cwd: context.cwd,
      stdinData,
    });
    let decision: "allow" | "deny" | "error";
    if (run.error !== undefined || run.timedOut) {
      decision = "error"; // advisory — ignored, recorded
    } else if (run.exitCode === 0) {
      decision = "allow";
      const json = hookSpecificOutput(parseHookJson(run.stdout), "PostToolUse");
      const ctx = json?.["additionalContext"];
      if (typeof ctx === "string" && ctx.trim() !== "") additionalContexts.push(boundedContext(ctx));
    } else if (run.exitCode === 2) {
      decision = "deny";
      const reason = run.stderr.trim();
      if (feedbackMessage === undefined && reason !== "") feedbackMessage = boundedContext(reason);
    } else {
      decision = "error";
    }
    results.push({
      command: entry.command,
      decision,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      durationMs: run.durationMs,
      ...(run.output !== "" ? { outputExcerpt: run.output } : {}),
      ...(run.error !== undefined ? { error: run.error } : {}),
    });
    const code = run.exitCode !== null ? ` (exit ${run.exitCode})` : "";
    log(`  hook post-tool-use: ${decision}${code} · ${run.durationMs}ms`);
  }

  return {
    shouldBlock: false,
    ...(additionalContexts.length > 0 ? { additionalContexts } : {}),
    ...(feedbackMessage !== undefined ? { feedbackMessage } : {}),
    results,
  };
}