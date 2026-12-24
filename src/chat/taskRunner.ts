/**
 * Autonomous task runner — `shepherd task "<goal>"`.
 *
 * The continuation driver over ChatSession: the first turn receives the goal
 * plus a decomposition mandate, and the todo checklist becomes the task's
 * source of truth (host-side getTodos() — invisible to the model). While
 * checklist items remain incomplete, the next turn is seeded automatically —
 * the user never re-starts the task. Completion is verification, not
 * narrative: the checklist must be complete AND the configured gates must
 * pass (or verification is explicitly skipped and stated when none are
 * configured).
 *
 * Task-level bounds (config `task` section): maxTurns, cumulative token
 * budget, wall clock, and cross-turn stall detection (an unchanged incomplete
 * checklist for stallLimit consecutive turns). Every unresolved path routes
 * to needs-human — fail-closed, never a silent pass. The session is persisted,
 * so a routed task can be resumed interactively (`shepherd chat --resume`).
 *
 * Boundary: this runner does NOT run the fix loop — a failed verification is
 * reported as fail with its evidence; `shepherd gate` remains the fix-loop
 * surface (its prove-the-test attribution assumes a gate-run workspace).
 */

import { ChatSession } from "./session";
import { MentionError } from "./mentions";
import type { TodoItem } from "./todo";
import type {
  ShepherdConfig,
  SessionEvent,
  Evidence,
  GateVerdict,
  DocsConfig,
  HookEntry,
  PermissionRule,
} from "../types";
import { docsMandate } from "./prompt";
import { specIdForGoal } from "../specs/slug";
import type { PipelineResult } from "../gates/pipeline";
import type { Provider } from "../providers/types";
import type { ToolExecutor } from "../tools/index";
import type { Skill } from "./skills";
import type { TurnStatus } from "../loop/step";
import { assembleVerdict } from "../gates/verdict";

/** Why a task ended. Maps to an outcome (and CLI exit code):
 *  completed → 0 · verification-failed → 1 · everything else → 2 (needs-human). */
export type TaskStatus =
  | "completed"
  | "verification-failed"
  | "verification-error"
  | "stalled"
  | "budget-exceeded"
  | "wall-clock-exceeded"
  | "turn-cap-reached"
  | "no-checklist"
  | "provider-error"
  | "refused"
  | "retries-exhausted"
  // C10: the goal/continuation prompt carried an @token that could not be
  // resolved — send() threw MentionError BEFORE the turn started (history
  // untouched). Reachable at runtime: continuation prompts embed agent-authored
  // todo contents verbatim, which may carry @tokens. Fail-closed needs-human.
  | "mention-error"
  // C1 turn status: the task runner never requests interrupts, so this is
  // unreachable at runtime — it exists so the turn-status passthrough above
  // typechecks (fail-closed: an unknown status would map to needs-human).
  | "interrupted"
  // C6 turn status: task-runner sessions never set permissionMode "plan" (and
  // send() consumes "plan-approved" internally), so this is unreachable at
  // runtime — it exists so the turn-status passthrough typechecks (fail-closed:
  // an unknown status would map to needs-human).
  | "plan-approved";

export type TaskOutcome = "completed" | "failed" | "needs-human";

export interface TaskResult {
  outcome: TaskOutcome;
  status: TaskStatus;
  reason?: string;
  turns: number;
  /** Cumulative new-work tokens across all turns (cache_read excluded). */
  tokensUsed: number;
  runId: string;
  /** Persisted session id — resumable with `shepherd chat --resume <id>`. */
  sessionId: string;
  /** Final checklist state (host-side view). */
  todos: TodoItem[];
  /** Reply text of the last turn. */
  replyText: string;
  /** Present when verification ran and produced a verdict. */
  verification?: GateVerdict;
}

export interface TaskRunnerOptions {
  config: ShepherdConfig;
  provider: Provider;
  cwd: string;
  goal: string;
  /** Verdict meta: workspace head at task start (detectHeadSha). */
  headSha: string;
  log: (line: string) => void;
  onEvent?: (event: SessionEvent) => void;
  /** Effective rule set (config + persisted local rules); defaults to config.permissions. */
  permissions?: PermissionRule[];
  skills?: Skill[];
  extraTools?: ToolExecutor[];
  /** Same partial shape ChatSessionOptions takes — cwd/sandbox are attached by the session. */
  toolHooks?: { pre?: HookEntry[]; post?: HookEntry[] };
  /** C5 Stop hooks (hooks.stop) — forwarded to the task session (same partial shape). */
  stopHooks?: HookEntry[];
  fanOutCap?: number;
  contextWindow?: number;
  /**
   * Final verification seam — cmdTask passes the real gate pipeline
   * (runConfiguredGates); tests stub it. Absent while task.verify is on →
   * needs-human (fail-closed: verification cannot silently vanish).
   */
  verifyGates?: () => Promise<PipelineResult>;
}

/**
 * Run the autonomous task: goal → decomposition mandate → continuation turns
 * while the checklist is incomplete → verification at completion.
 */
export async function runAutonomousTask(options: TaskRunnerOptions): Promise<TaskResult> {
  const cfg = options.config.task;
  const runId = crypto.randomUUID();
  const session = new ChatSession({
    provider: options.provider,
    cwd: options.cwd,
    permissions: options.permissions ?? options.config.permissions,
    persist: true,
    ...(options.onEvent !== undefined ? { onEvent: options.onEvent } : {}),
    ...(options.skills !== undefined ? { skills: options.skills } : {}),
    ...(options.extraTools !== undefined ? { extraTools: options.extraTools } : {}),
    ...(options.toolHooks !== undefined ? { toolHooks: options.toolHooks } : {}),
    ...(options.stopHooks !== undefined ? { stopHooks: options.stopHooks } : {}),
    ...(options.fanOutCap !== undefined ? { fanOutCap: options.fanOutCap } : {}),
    ...(options.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
    // Docs-driven enforcement (R3/R7): the session builds the ToolPolicy and
    // the system-prompt mandate from the same config section the goal prompt
    // carries — delegates and turns are governed identically.
    ...(options.config.docs !== undefined ? { docs: options.config.docs } : {}),
  });
  options.log(
    `task session: ${session.sessionId} (saved under .shepherd/sessions/ — resume with: shepherd chat --resume ${session.sessionId})`,
  );

  const startedAt = Date.now();
  let turns = 0;
  let tokensUsed = 0;
  let stalls = 0;
  let lastIncompleteKey: string | null = null;
  let replyText = "";
  // R8: the change spec this task writes is named deterministically from the
  // goal — cmdTask loads the same path at verification time (worktree), so
  // both sides agree without coordinating.
  const specId = specIdForGoal(options.goal);
  let prompt = buildGoalPrompt(options.goal, options.config.docs, specId);
  // Only the human's goal is scanned for @-mentions; continuations stay literal.
  let typed = options.goal;

  for (;;) {
    // Turn cap — only reached when the checklist is still incomplete
    // (completion returns before the next iteration).
    if (turns >= cfg.maxTurns) {
      return makeResult(runId, session, turns, tokensUsed, replyText, "turn-cap-reached", "needs-human",
        `turn cap reached (${cfg.maxTurns}) with the checklist incomplete — needs-human`);
    }
    turns++;
    options.log(`▶ turn ${turns}/${cfg.maxTurns} · tokens ${tokensUsed}/${cfg.tokenBudget}`);
    let result;
    try {
      result = await session.send(prompt, undefined, undefined, undefined, typed);
    } catch (err) {
      // C10 fail-closed: an unresolvable @token in the goal/continuation prompt
      // throws MentionError before any mutation — needs-human naming the token,
      // session stays resumable for inspection (no blind continuation).
      if (err instanceof MentionError) {
        return makeResult(runId, session, turns, tokensUsed, replyText, "mention-error", "needs-human",
          `${err.message} — needs-human`);
      }
      throw err;
    }
    replyText = result.replyText;
    tokensUsed += result.tokensUsed;
    const todos = session.getTodos();
    const incomplete = todos.filter((t) => t.status !== "completed");

    // Task-level bounds — fail-closed, checked before anything the agent
    // claims. A breached bound is a harness anomaly worth human review even
    // when the checklist says done: the session stays resumable for inspection.
    if (tokensUsed > cfg.tokenBudget) {
      return makeResult(runId, session, turns, tokensUsed, replyText, "budget-exceeded", "needs-human",
        `task token budget exceeded (${tokensUsed} > ${cfg.tokenBudget}) — needs-human`);
    }
    if (Date.now() - startedAt > cfg.wallClockTimeoutMs) {
      return makeResult(runId, session, turns, tokensUsed, replyText, "wall-clock-exceeded", "needs-human",
        `task wall clock exceeded (${cfg.wallClockTimeoutMs}ms) — needs-human`);
    }

    // Checklist complete (or a single-step task that never needed one) —
    // completion is verified, not narrated.
    if (result.status === "completed" && (todos.length === 0 || incomplete.length === 0)) {
      return await verifyCompletion(options, cfg, session, turns, tokensUsed, replyText, runId);
    }
    // A guard tripped before any checklist existed — there is no progress
    // signal to continue on; blind continuation would burn budget on spin.
    if (result.status === "guard-stop" && todos.length === 0) {
      return makeResult(runId, session, turns, tokensUsed, replyText, "no-checklist", "needs-human",
        `turn ended (${result.reason ?? "guard-stop"}) with no todo checklist — no progress signal to continue on; ` +
        `needs-human (re-scope the goal or raise task.tokenBudget)`);
    }
    // The harness/model cannot continue (provider failure, refusal, retry cap).
    if (result.status !== "completed" && result.status !== "guard-stop") {
      return makeResult(runId, session, turns, tokensUsed, replyText, result.status, "needs-human",
        `turn ended (${result.status})${result.reason !== undefined ? `: ${result.reason}` : ""} — needs-human`);
    }

    // Completed-with-remaining-items or guard-stop-with-remaining-items:
    // continue automatically. Cross-turn stall detection: the incomplete
    // checklist (content + status of every unfinished item) unchanged for
    // stallLimit consecutive turns means the agent is circling — needs-human.
    const key = checklistKey(incomplete);
    stalls = key === lastIncompleteKey ? stalls + 1 : 0;
    lastIncompleteKey = key;
    if (stalls >= cfg.stallLimit) {
      return makeResult(runId, session, turns, tokensUsed, replyText, "stalled", "needs-human",
        `incomplete checklist unchanged for ${stalls} consecutive turns — needs-human`);
    }
    prompt = buildContinuePrompt(incomplete, stalls, result.status);
    typed = "";
  }
}

/** Completion path: run the configured gates once and map the verdict. */
async function verifyCompletion(
  options: TaskRunnerOptions,
  cfg: ShepherdConfig["task"],
  session: ChatSession,
  turns: number,
  tokensUsed: number,
  replyText: string,
  runId: string,
): Promise<TaskResult> {
  const todos = session.getTodos();
  if (!cfg.verify) {
    options.log("verification: skipped (task.verify: false / --no-verify) — completion rests on the checklist alone");
    return makeResult(runId, session, turns, tokensUsed, replyText, "completed", "completed",
      "verification skipped — completion rests on the checklist alone");
  }
  if (options.verifyGates === undefined) {
    return makeResult(runId, session, turns, tokensUsed, replyText, "verification-error", "needs-human",
      "task.verify is on but no gate seam was provided — completion cannot be verified; needs-human");
  }
  options.log("▶ verifying completion: running the configured gates");
  const run = await options.verifyGates();
  // The mandated stages (docs-conformance, spec-conformance) run even with no
  // command gates configured, and their failures still count.
  if (run.configuredGates === 0 && run.evidence.every((e) => e.status === "pass" || e.status === "skip")) {
    // Stated, not hidden: with no gates configured there is nothing to verify
    // against, and the output says so plainly instead of implying verification.
    options.log("verification: no gates configured — completion rests on the checklist alone (stated, not hidden)");
    return makeResult(runId, session, turns, tokensUsed, replyText, "completed", "completed",
      "verification skipped: no gates configured");
  }
  const evidence: Evidence[] = run.evidence;
  const verdict = assembleVerdict(evidence, { runId, headSha: options.headSha });
  options.log(
    `verification: ${verdict.verdict}${verdict.reason !== undefined ? ` — ${verdict.reason}` : ""}`,
  );
  if (verdict.verdict === "fail") {
    return makeResult(runId, session, turns, tokensUsed, replyText, "verification-failed", "failed",
      verdict.reason ?? "verification gates failed", verdict);
  }
  if (verdict.verdict === "needs-human") {
    return makeResult(runId, session, turns, tokensUsed, replyText, "verification-error", "needs-human",
      verdict.reason ?? "verification gated to needs-human", verdict);
  }
  return makeResult(runId, session, turns, tokensUsed, replyText, "completed", "completed", undefined, verdict);
}

function makeResult(
  runId: string,
  session: ChatSession,
  turns: number,
  tokensUsed: number,
  replyText: string,
  status: TaskStatus,
  outcome: TaskOutcome,
  reason?: string,
  verification?: GateVerdict,
): TaskResult {
  return {
    outcome,
    status,
    ...(reason !== undefined ? { reason } : {}),
    turns,
    tokensUsed,
    runId,
    sessionId: session.sessionId,
    todos: session.getTodos(),
    replyText,
    ...(verification !== undefined ? { verification } : {}),
  };
}

/** Stable fingerprint of the incomplete checklist: every unfinished item's
 *  content + status. Completing an item shrinks the list (key changes);
 *  re-planning changes it; nothing changing for stallLimit turns = circling.
 *  Exported so the chat TUI's auto-continue mirrors the same fingerprint. */
export function checklistKey(incomplete: TodoItem[]): string {
  return JSON.stringify(incomplete.map((t) => [t.content, t.status]));
}

/**
 * First-turn prompt: the goal plus the autonomy contract (plus the docs-driven
 * mandate when docs enforcement is on — R7). When docs are enabled the prompt
 * also names the change spec this task writes (R8): the slug is deterministic
 * from the goal, and cmdTask loads the same path from the worktree at
 * verification time — so the agent and the verifier agree without coordinating.
 */
function buildGoalPrompt(goal: string, docs: DocsConfig | undefined, specId: string): string {
  const mandate = docsMandate(docs);
  const base = `GOAL: ${goal}

You are running unattended as Shepherd's autonomous task agent — there is no user watching to approve or answer. Work rules for this run:
1. Decompose first: before making changes, call todo with the full checklist for this goal (each call REPLACES the whole list; exactly one item in_progress). If the goal is genuinely a single step, skip the checklist and state the completion criterion in your final reply.
2. If an item is too large to finish in one turn, decompose it into smaller todos instead of grinding on it.
3. You cannot ask questions and cannot prompt for approval — decide from the evidence in the workspace. If a command is denied by policy, find another way or record a blocker.
4. If something genuinely blocks the task (missing credentials, a decision only a human can make), record a blocker todo and state it plainly in your reply — do not spin on it.
5. Verify before claiming done: run the project's tests/typecheck when available. Never weaken, delete, or skip tests or checks to make something pass.
The host continues this task automatically while checklist items remain incomplete — make real progress each turn and end every turn with an accurate checklist.`;
  if (mandate === null) return base;
  const specLine =
    `Change spec for this goal: write it to .shepherd/specs/${specId}.md BEFORE touching code — ` +
    "completion verification loads it from the worktree, and code changes without a loaded spec fail docs-conformance.";
  return `${base}\n\n${mandate}\n\n${specLine}`;
}

/** Continuation prompt: the remaining checklist, verbatim, plus a stall nudge.
 *  Exported so the chat TUI's auto-continue mirrors the same prompt. */
export function buildContinuePrompt(incomplete: TodoItem[], stalls: number, lastStatus: TurnStatus): string {
  if (incomplete.length === 0) {
    // Everything completed but the turn ended unsettled (e.g. guard-stop after
    // the final todo update) — one confirmation turn, then completion is judged.
    return `Your checklist shows every item completed, but the last turn ended unsettled (${lastStatus}). ` +
      `Confirm the checklist is accurate — mark anything actually unfinished — and finish cleanly.`;
  }
  const lines = incomplete.map((t) => `- [${t.status}] ${t.content}`).join("\n");
  const nudge =
    stalls > 0
      ? `\nThe checklist has not changed for ${stalls} turn(s) — if an item is too large, decompose it; ` +
        `if you are blocked, record the blocker as a todo and state it in your reply.`
      : "";
  return `Continue the task — these checklist items are still incomplete:\n${lines}${nudge}\n` +
    `Act on them this turn; do not restate the goal.`;
}