/**
 * Subagent delegation — the `task` tool (Claude Code / Codex parity).
 *
 * The parent model delegates one well-scoped task to a child agent turn:
 * the child gets its OWN conversation (the prompt is the only context it
 * sees), its OWN bounded guard budget, and the workspace tools WITHOUT the
 * task tool — a structural recursion guard: subagents cannot spawn subagents.
 *
 * Policy is NOT forked: the child runs under the SAME permission rules
 * (shared by reference — mid-session "always allow" rules reach it), the
 * SAME approval seam, the SAME tool hooks, and the SAME runId/sessionId
 * (events attribute to the parent run). Provider and permission mode are
 * read through getters, so /model hot-swaps and Shift+Tab reach running
 * subagents.
 *
 * Only the child's final report returns to the parent — its full history
 * stays local, keeping the parent's context economical.
 */

import { clearStaleToolResults, isSignedThinking, withoutThinking } from "../chat/compaction";
import type { AutoMode } from "../permissions/autoMode";
import type Anthropic from "@anthropic-ai/sdk";
import type {
  ApprovalRequest,
  FixLoopConfig,
  PermissionMode,
  PermissionRule,
  SandboxConfig,
  SessionEvent,
  ToolPolicy,
} from "../types";
import type { Provider } from "../providers";
import type { ToolExecutor } from "../tools";
import { workspaceTools, forgetReads, withDiagnostics } from "../tools";
import type { ToolHookConfig } from "../hooks/tools";
import { LoopGuards } from "./guards";
import { runAgentTurn } from "./step";

/** Hard cap on the report the parent sees (chars) — keeps the parent's context economical. */
export const MAX_TASK_RESULT_CHARS = 30_000;

/**
 * Back-pressure cap (P14/P9): subagent delegations allowed per parent turn.
 * The constraint on parallel work is not how many agents can run, it is how
 * many decisions can be pending judgment at once — past the cap the tool
 * refuses with a STOP message instead of fanning out further.
 */
export const MAX_FANOUT_PER_TURN = 3;

/**
 * The subagent's own bounded budget: one agent turn, a tighter stuck-detection
 * window than the parent, and a token budget / wall clock below the parent's
 * (chat send: 400k tokens / 15 min) so a runaway delegate cannot burn the
 * whole task budget.
 */
export const SUBAGENT_GUARD_CONFIG: FixLoopConfig = {
  enabled: true,
  // The iteration cap belongs to the fix loop; a delegate is one agent turn.
  maxIterations: 1,
  loopWindow: 8,
  loopMaxRepeats: 3,
  tokenBudget: 150_000,
  wallClockTimeoutMs: 600_000, // 10 min per delegate
};

export const TASK_SYSTEM_PROMPT = [
  "You are Shepherd's task agent — a focused subagent delegated ONE self-contained task by the main agent.",
  "Complete the task in the user message, then report.",
  "Claim and complete ONE task per run — exactly the one given. Do not batch extra work into the same run: a wide diff nobody can review is a failure, not productivity.",
  "You have the workspace tools (read/write/edit files, glob, grep, run commands) confined to the workspace, plus a code index (find_code, file_api, trace_calls, repo_map) for cheap symbol lookup — prefer it over reading whole files. You cannot delegate further — no subagent tool is available to you.",
  "Your report is the ONLY thing the main agent sees: include what you did and found, exact file paths and key identifiers, and any errors, test results, or open questions. Keep it dense and factual — no preamble, no questions back to the user.",
].join("\n");

/**
 * Verify stance (P9 — the writer never grades its own work): a fresh-context
 * judge that grades artifacts, not narratives. It is told to ignore any
 * account of what was done, to observe proof directly, and to fail closed —
 * the harness parses the verdict line and ENFORCES it, so the parent receives
 * the enforced verdict, not the verifier's narrative.
 */
export const VERIFY_SYSTEM_PROMPT = [
  "You are Shepherd's verification agent — a fresh-context judge delegated to verify completed work.",
  "You have NOT seen the work that was done, and you must not imagine it: ignore any narrative of what was attempted or claimed — it is not evidence. Judge only what you can observe yourself.",
  "Observe the artifacts directly: read the changed files, run the tests/typecheck/build commands, and capture the actual output. A test that passes is evidence; a claim that it passes is not.",
  "When you can, prove the test: check that a claimed fix is actually covered — the assertion would fail without the fix. If you cannot establish that, say so plainly in the report.",
  "End your report with a verdict line, exactly one of: VERDICT: PASS or VERDICT: FAIL — followed by the observed evidence (commands run, key output lines). The harness parses that line and enforces it: exactly one VERDICT line is required, and a missing, ambiguous, or malformed verdict counts as FAIL. FAIL when proof is missing, partial, or uncertain; when unsure, FAIL.",
  "You have the workspace tools confined to the workspace. You cannot delegate further. Keep the report dense and factual.",
].join("\n");

export interface TaskToolOptions {
  /** The language-server tool, so a child's edits report their errors too. */
  diagnostics?: ToolExecutor;
  /** Current provider — read fresh per call so /model hot-swaps reach running subagents. */
  getProvider: () => Provider;
  /** Current permission mode — read fresh per call so Shift+Tab hot-swaps reach running subagents. */
  getMode: () => PermissionMode;
  /** Shared with the session: the person's words, not the delegate's prompt, authorize. */
  autoMode?: AutoMode;
  /** The parent's watch on what ran: a delegate's edits and checks count too. */
  onExecuted?: (tool: string, input: unknown, content: string, isError: boolean) => void;
  /** The session's time-spent-waiting total: a delegate's clock skips it too. */
  waited?: () => number;
  /** Workspace root — the subagent's tools are confined to it. */
  cwd: string;
  /** Sandbox for the subagent's commands (the session's — local/no-network for chat). */
  sandbox: SandboxConfig;
  /** Live rule set BY REFERENCE — config + saved local rules + mid-session "always allow" rules. */
  permissions: readonly PermissionRule[];
  runId: string;
  sessionId: string;
  /** Forwarded as-is: subagent events attribute to the parent run. */
  onEvent?: (event: SessionEvent) => void;
  /** Forwarded as-is: the subagent's `ask` decisions reach the same user. */
  approval?: (request: ApprovalRequest) => Promise<boolean>;
  /** Forwarded as-is: subagent tool calls obey the same PreToolUse/PostToolUse policy. */
  toolHooks?: ToolHookConfig;
  /**
   * Forwarded as-is: the docs-driven tool policy reaches the subagent too —
   * a delegate cannot write code the docset has not cleared. Policy is shared
   * by reference, exactly like permission rules and tool hooks.
   */
  toolPolicy?: ToolPolicy;
  /**
   * Back-pressure cap: task delegations allowed per parent turn before the
   * tool refuses with a STOP message (default MAX_FANOUT_PER_TURN). The
   * session resets the counter at each turn start via the handle's beginTurn().
   */
  fanOutCap?: number;
}

/**
 * The task tool plus its turn seam: the session calls beginTurn() at the
 * start of every send() so the fan-out counter measures ONE turn, not the
 * whole session.
 */
export interface TaskToolHandle extends ToolExecutor {
  /** Reset the per-turn fan-out counter (call at each parent turn start). */
  beginTurn(): void;
}

/** Concatenated assistant text across the child's local history — the report. */
function extractReport(messages: Anthropic.Beta.BetaMessageParam[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    const content = m.content;
    if (typeof content === "string") {
      parts.push(content);
      continue;
    }
    for (const block of content) {
      if (typeof block === "object" && block !== null && (block as { type?: string }).type === "text") {
        const text = (block as { text?: unknown }).text;
        if (typeof text === "string") parts.push(text);
      }
    }
  }
  return parts.join("\n\n").trim();
}

/** The verifier's verdict as the harness enforces it — never taken on narrative trust. */
export type VerifyVerdict = "PASS" | "FAIL";

/**
 * Fail-closed verdict parsing (P9): the report must carry exactly one line
 * containing a "VERDICT:" token — anywhere in the line, so a contradictory
 * verdict buried in prose still counts as ambiguity — and that line must lead
 * with PASS; inline evidence after the token is fine ("VERDICT: PASS — ran bun
 * test"). Missing, ambiguous (more than one verdict line), malformed, or FAIL
 * all parse as FAIL: the harness states the verdict the parent receives, so
 * the parent never has to trust the verifier's prose.
 */
export function parseVerifyVerdict(report: string): VerifyVerdict {
  const verdictLines = report.split("\n").filter((line) => /VERDICT:/i.test(line));
  const line = verdictLines.length === 1 ? verdictLines[0] : undefined;
  if (line === undefined) return "FAIL";
  return /^VERDICT:\s*PASS\b/i.test(line.trim()) ? "PASS" : "FAIL";
}

/** The child's window is full: drop old tool results, and the thinking signed over them. */
function clearForOverflow(messages: Anthropic.Beta.BetaMessageParam[]): boolean {
  // Keep less until something goes: three large results can fill a window.
  if (![undefined, 1, 0].some((keepRecent) => clearStaleToolResults(messages, { keepTokens: 0, ...(keepRecent !== undefined ? { keepRecent } : {}) }) > 0)) {
    return false;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message === undefined) continue;
    const kept = withoutThinking(message, isSignedThinking);
    if (kept === null) messages.splice(i, 1);
    else messages[i] = kept;
  }
  return true;
}

export function createTaskTool(options: TaskToolOptions): TaskToolHandle {
  const cap = options.fanOutCap ?? MAX_FANOUT_PER_TURN;
  /** Delegations used THIS turn — reset by beginTurn() at each send(). */
  let fanOutUsed = 0;
  const tool: ToolExecutor = {
    name: "task",
    definition: {
      name: "task",
      description:
        "Delegate a well-scoped, self-contained task to a subagent. The subagent works in the same workspace under the same permission policy, with its own bounded budget and its own conversation — it has NOT seen this conversation, so the prompt must carry everything it needs. Only its final report returns here; its intermediate work stays out of your context. Use it for research or bulk edits; for quick single-step work, do it yourself. mode:\"verify\" delegates an INDEPENDENT verification of completed work: the verifier sees only the artifacts (it ignores any narrative of what was done) and ends with VERDICT: PASS or VERDICT: FAIL — the harness parses that line and enforces it fail-closed (missing, ambiguous, or malformed verdict = FAIL, returned as an error you must not wave through) — use it so the writer never grades its own work. Fan-out is capped per turn (back-pressure): past the cap the tool refuses and you must do the work yourself or surface it to the user.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          description: { type: "string", description: "One-line label for the task (shown to the user)" },
          prompt: { type: "string", description: "Complete, self-contained instructions for the subagent" },
          mode: {
            type: "string",
            enum: ["work", "verify"],
            description:
              "work (default): complete the task and report. verify: judge completed work from artifacts only — the verifier ignores any narrative of what was done, observes proof directly, and ends with VERDICT: PASS or VERDICT: FAIL. The harness enforces that line fail-closed: a missing, ambiguous, or malformed verdict counts as FAIL.",
          },
        },
        required: ["description", "prompt"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown, signal?: AbortSignal) {
      const rec = input as Record<string, unknown>;
      const description = rec["description"];
      const prompt = rec["prompt"];
      if (typeof description !== "string" || description.trim() === "") {
        return { content: "description must be a non-empty string", isError: true };
      }
      if (typeof prompt !== "string" || prompt.trim() === "") {
        return { content: "prompt must be a non-empty string", isError: true };
      }
      const mode = rec["mode"] === "verify" ? "verify" : "work";
      // Back-pressure (P14): refuse fan-out past the cap — STOP and escalate
      // to the user's judgment instead of spawning more parallel agents.
      if (fanOutUsed >= cap) {
        return {
          content: `Fan-out cap reached: ${fanOutUsed} subagents have already run this turn (cap ${cap}). STOP delegating — the constraint on parallel work is not how many agents can run, it is how many decisions can be pending your judgment at once. Do the remaining work yourself, or surface it to the user and wait for direction.`,
          isError: true,
        };
      }
      fanOutUsed += 1;
      // The child's history is local — only the extracted report returns.
      const childMessages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: prompt }];
      const childTools = withDiagnostics(workspaceTools({ root: options.cwd, sandbox: options.sandbox }), options.diagnostics);
      const result = await runAgentTurn({
        provider: options.getProvider(),
        system: mode === "verify" ? VERIFY_SYSTEM_PROMPT : TASK_SYSTEM_PROMPT,
        messages: childMessages,
        // Structural recursion guard: the subagent's toolset has no `task`.
        tools: childTools,
        workspaceRoot: options.cwd,
        permissions: options.permissions,
        guards: new LoopGuards(SUBAGENT_GUARD_CONFIG, Date.now(), options.waited !== undefined ? { waited: options.waited } : {}),
        runId: options.runId,
        sessionId: options.sessionId,
        ...(options.onEvent !== undefined ? { onEvent: options.onEvent } : {}),
        ...(signal !== undefined ? { signal, interrupted: () => signal.aborted } : {}),
        onOverflow: async () => {
          const cleared = clearForOverflow(childMessages);
          if (cleared) forgetReads(childTools);
          return cleared;
        },
        interactive: options.approval !== undefined,
        permissionMode: options.getMode(),
        ...(options.autoMode !== undefined ? { autoMode: options.autoMode } : {}),
        ...(options.onExecuted !== undefined ? { onExecuted: options.onExecuted } : {}),
        ...(options.approval !== undefined ? { approval: options.approval } : {}),
        ...(options.toolHooks !== undefined ? { toolHooks: options.toolHooks } : {}),
        ...(options.toolPolicy !== undefined ? { toolPolicy: options.toolPolicy } : {}),
      });
      let report = extractReport(childMessages);
      if (report === "") {
        report = "(the subagent produced no report text)";
      } else if (report.length > MAX_TASK_RESULT_CHARS) {
        report = `[report truncated at ${MAX_TASK_RESULT_CHARS} chars]\n${report.slice(-MAX_TASK_RESULT_CHARS)}`;
      }
      const modeTag = mode === "verify" ? " · verify" : "";
      const header = `[subagent status: ${result.status}${modeTag}${result.reason !== undefined ? ` — ${result.reason}` : ""} · ${result.steps} steps · ${result.toolCalls} tool calls]`;
      if (mode === "verify") {
        // Fail-closed verdict enforcement (P9): the harness — not the verifier's
        // narrative — states the verdict the parent receives. FAIL (reported, or
        // missing/ambiguous/malformed) and any non-completed turn come back as a
        // tool error the parent cannot wave through.
        const verdict: VerifyVerdict = result.status === "completed" ? parseVerifyVerdict(report) : "FAIL";
        const note =
          result.status !== "completed"
            ? `[Harness: verifier verdict FAIL — the verification turn did not complete (${result.status}${result.reason !== undefined ? ` — ${result.reason}` : ""}); nothing is verified.]`
            : verdict === "PASS"
              ? "[Harness: verifier verdict PASS — parsed from the verifier's single VERDICT line; rely on this enforced verdict, not the narrative.]"
              : "[Harness: verifier verdict FAIL — the verifier reported FAIL, or its verdict line is missing, ambiguous, or malformed (fail-closed). Treat the work as NOT verified.]";
        const content = `${header}\n${note}\n${report}`;
        return verdict === "PASS" ? { content } : { content, isError: true };
      }
      const content = `${header}\n${report}`;
      return result.status === "completed" ? { content } : { content, isError: true };
    },
  };
  return {
    ...tool,
    beginTurn() {
      fanOutUsed = 0;
    },
  };
}
