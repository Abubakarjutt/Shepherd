/**
 * M5/M6 interactive harness session — a persistent conversation over the SAME
 * engine the fix loop uses (runAgentTurn + workspace tools + permission
 * policy), with the interactive approval seam wired: `ask` decisions are
 * presented to the user instead of degrading to deny.
 *
 * The session owns the messages array (mutated in place by the agent loop);
 * the TUI renders from it + SessionEvents. One LoopGuards budget per send():
 * each user task gets its own bounded guard (stuck detection, token budget,
 * wall clock) — the session itself is unbounded in turns.
 *
 * M6 additions:
 *  - streaming deltas (onDelta) surfaced from the provider for live display
 *  - thinking blocks stripped from stored history so the conversation is
 *    portable across providers (/model switching — the OpenAI adapter rejects
 *    thinking blocks; the gate loop keeps them, this surface does not)
 *  - context compaction pipeline (see ./compaction.ts): stale tool outputs are
 *    cleared past 60% of the window, history is summarized past 85% with a
 *    verbatim tail, and a truncation backstop replaces the old
 *    "continue with full history" failure mode. Checks run BEFORE the provider
 *    call AND between loop iterations, so a long turn can't overflow mid-turn.
 *  - measured context tokens: provider-reported usage (input + cache tokens)
 *    drives the thresholds and the TUI meter; chars/4 fills the gaps
 *  - C8 cost tracking: the same provider usage feeds a per-model ledger;
 *    /cost renders token breakdown + dollar estimates from config pricing
 *    only (process-local; billing is fact — /clear and rewind preserve it)
 *  - JSONL persistence under .shepherd/sessions/ for /resume
 *  - provider hot-swap (setProvider) for /model
 *  - permission modes (auto mode, Shift+Tab) + live "always allow" rules
 *    (Claude Code parity — see src/permissions/store.ts)
 *  - AGENTS.md / CLAUDE.md discovery injected into the system prompt
 *  - promoted retro principles injected into the system prompt (learning loop)
 *  - extra tool executors (MCP server tools) merged with workspace tools
 */

import { AutoMode, LAPSED_NOTE, type IntentEntry } from "../permissions/autoMode";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import type { ApprovalRequest, AutoModeConfig, CompactionMode, DocsConfig, FixLoopConfig, HookEntry, ModelPricing, PermissionMode, PermissionRule, QuestionRequest, SandboxConfig, SessionEvent, TddConfig, ToolPolicy } from "../types";
import { ConfigError, parsePermissionRules } from "../config";
import { createDocsGate } from "../docs/enforce";
import type { Provider } from "../providers";
import type { ToolExecutor } from "../tools";
import { workspaceTools, forgetReads, withDiagnostics } from "../tools";
import type { BackgroundJobRegistry } from "./jobs";
import type { NotifyFn, NotifyEvent } from "./notify";
import { UsageLedger, estimateModelCost, type CostRow } from "./cost";
import { webFetchTool } from "../tools/webFetch";
import { createRecordFindingTool } from "../tools/recordFinding";
import { createRecordProcedureTool } from "../tools/recordProcedure";
import { LoopGuards } from "../loop/guards";
import { runAgentTurn } from "../loop/step";
import type { AgentTurnOptions, AgentTurnResult } from "../loop/step";
import { appendFeedback } from "../loop/history";
import { createTaskTool } from "../loop/task";
import { loadPromotedPrinciples } from "../loop/retro";
import { knownIssuesSection, proceduresSection, recordFinding, retrievedLessonsSection, telemetryFinding } from "../loop/learning";
import { loadMemory } from "./memory";
import type { ToolHookConfig } from "../hooks/tools";
import type { StopHookConfig } from "../hooks/stop";
import { createQuestionTool } from "./question";
import { createTodoTool } from "./todo";
import type { TodoItem } from "./todo";
import { CHAT_SYSTEM_PROMPT, docsMandate, tddMandate, environmentNote, PLAN_MODE_NOTE } from "./prompt";
import { createExitPlanModeTool, filterPlanModeTools } from "./planMode";
import { loadProjectContext } from "../context/agents";
import { appendSessionEvent, sessionsDir } from "./persistence";
import { validateImageBlocks } from "./images";
import { expandMentions } from "./mentions";
import { CheckpointStore, type CheckpointEntry } from "./checkpoints";
import type { Skill } from "./skills";
import { buildSkillCatalog, createUseSkillTool } from "./skills";
import { CheckWatch } from "./unchecked";
import {
  buildReplacement,
  buildTruncationNote,
  clearStaleToolResults,
  keepResultTokens,
  reclaimableTokens,
  clipToolOutputs,
  CLEAR_MIN_FRACTION,
  CLEAR_START_FRACTION,
  estimateTokens,
  groupStarts,
  isSignedThinking,
  withoutThinking,
  mergeTranscript,
  removeToolOutputs,
  selectTail,
  stripThinkingBlocks,
  SUMMARY_PROMPT,
  SUMMARIZE_THRESHOLD_FRACTION,
  textOnlyTranscript,
} from "./compaction";

export interface ChatSessionOptions {
  provider: Provider;
  /** Absolute workspace root — all tools are confined to it. */
  cwd: string;
  /**
   * Effective rule set (config + saved local rules), stored BY REFERENCE — the
   * TUI shares one array across the sessions it builds, so "always allow" rules
   * added mid-session (addPermissionRule) also apply to resumed sessions.
   */
  permissions?: PermissionRule[];
  /** Permission mode (auto mode): asks the mode covers are auto-approved instead of prompting. */
  permissionMode?: PermissionMode;
  /** How long one turn may work, not counting waits for the person (chat.turnTimeoutMs). */
  turnTimeoutMs?: number;
  /** The project's own check commands, on top of the usual test runners. */
  checkCommands?: readonly string[];
  /** Run `checkCommands` before a turn that changed code may finish. */
  verify?: boolean;
  /** auto mode: the user's own settings and classifier; unset = judge with the session's model. */
  autoMode?: { settings?: AutoModeConfig | undefined; classifier?: (() => Provider) | undefined };
  /**
   * Interactive approval (M5). When absent, `ask` decisions degrade to deny
   * exactly like unattended CI — the print/headless mode relies on this.
   */
  approval?: (request: ApprovalRequest) => Promise<boolean>;
  /**
   * C11: notifier for approval-needed / turn-complete events. When present, the
   * approval seam is wrapped so approval-needed fires BEFORE the prompt is
   * presented, and the wrapped seam is forwarded to subagent task tools as-is
   * (delegate approvals notify too). send() fires turn-complete for every
   * status except "interrupted" (a user-steered interrupt means the user is
   * right there). Print mode and the task runner never wire notify — inactive
   * by absence (the C4/C7/C8 precedent).
   */
  notify?: NotifyFn;
  onEvent?: (event: SessionEvent) => void;
  systemPrompt?: string;
  /** M6: append-only JSONL session log under .shepherd/sessions/ (for /resume). */
  persist?: boolean;
  /** M6: resume a saved session's identity + history instead of starting fresh. */
  resumeFrom?: {
    sessionId: string;
    messages: Anthropic.Beta.BetaMessageParam[];
    /** C7 (R6): reconstructed checkpoints from the session log — rehydrated into the store. */
    checkpoints?: readonly CheckpointEntry[];
    intent?: readonly IntentEntry[];
  };
  /**
   * C7: interactive rewind checkpoints — only the interactive chat wires this
   * (like the C4 jobs registry). When true, send() captures a pre-turn snapshot
   * (best-effort, capped) and /rewind restores one. The headless print/task
   * surfaces never enable it, so they never capture (R8).
   */
  checkpoints?: boolean;
  /** M6: context window in tokens for compaction (default 200_000). */
  contextWindow?: number;
  /**
   * Back-pressure sizing (thesis implication 10): max sub-agent fan-out per
   * user turn (config fanOut.perTurn). Unset → the task tool's built-in cap.
   */
  fanOutCap?: number;
  /** M6: extra tool executors (e.g. MCP tools) merged with the workspace tools. */
  extraTools?: ToolExecutor[];
  /**
   * Background job registry (C4) — only the interactive chat wires one (the
   * process owns it; fresh and resumed sessions share it). When absent, the
   * run_in_background property and the jobs tool fail closed (schema-strict).
   */
  jobs?: BackgroundJobRegistry;
  /**
   * C8: per-model pricing (config `pricing:` — USD per million tokens), the
   * ONLY source of the dollar estimates costUsage() computes. Only the
   * interactive chat wires it (cmdChat → launchChat); print mode and the task
   * runner build sessions without it — their ledgers accumulate tokens but
   * every row reports "not priced" (interactive-only display by absence, the
   * C7 precedent).
   */
  pricing?: Record<string, ModelPricing>;
  /**
   * Discovered skills (builtin + workspace + Claude Code). A compact catalog is
   * injected into the system prompt and the use_skill tool loads full content on
   * demand — so only skills relevant to a task enter the context.
   */
  skills?: Skill[];
  /**
   * Per-tool hooks (PreToolUse/PostToolUse) from config. The session runs them
   * under its own local/no-network sandbox (hooks are harness-side policy, not
   * agent tools — they never get the network).
   */
  toolHooks?: { pre?: HookEntry[]; post?: HookEntry[] };
  /**
   * C5 Stop hooks (hooks.stop) from config — fire when a session turn settles
   * "completed". The session runs them under the same local/no-network sandbox
   * as the tool hooks. Only top-level session turns fire them; subagent
   * delegates deliberately do not (SubagentStop is a separate event).
   */
  stopHooks?: HookEntry[];
  /**
   * Interactive question seam. When absent, the question tool is not offered —
   * print/headless mode has no one to ask, and an unanswerable question would
   * stall the agent turn.
   */
  question?: (request: QuestionRequest) => Promise<string>;
  /**
   * Docs-driven development config (docs section). When enabled: the docs
   * mandate joins the system prompt and a ToolPolicy blocks source/test writes
   * while the docset is incomplete — forwarded to subagent delegates too.
   */
  docs?: DocsConfig;
  /**
   * TDD workflow enforcement config (tdd section). When enabled: the TDD
   * mandate joins the system prompt — write tests first, then code to pass
   * them, and on test failure fix the code (never modify the tests).
   */
  tdd?: TddConfig;
}

/** Per-send guard defaults: one user task = one bounded budget. */
const CHAT_GUARD_CONFIG: FixLoopConfig = {
  enabled: true,
  // The iteration cap belongs to the fix loop; a chat send is one agent turn.
  maxIterations: 1,
  loopWindow: 10,
  loopMaxRepeats: 5,
  tokenBudget: 400_000,
  wallClockTimeoutMs: 900_000, // 15 min per turn; chat.turnTimeoutMs overrides
};

const turnTimeReason = (limitMs: number): string =>
  `turn time limit of ${Math.round(limitMs / 60_000)} min reached — send "continue" to carry on, or raise chat.turnTimeoutMs`;

/**
 * Chat tool sandbox: local execution, no network. Shared by the workspace
 * tools, subagent delegates, tool hooks, and the background-job registry —
 * the session never grants its agent (or its delegates) network access.
 * Exported so the chat launch (cmdChat) can construct the registry with the
 * same sandbox the session runs.
 */
export const CHAT_SANDBOX: SandboxConfig = { mode: "local", network: "none" };

/** What auto mode trusts: this folder and the git remotes it had at session start. */
function workspaceTrust(cwd: string): string {
  const git = (args: string[]): string => {
    try {
      const proc = Bun.spawnSync(["git", ...args], { cwd, stdin: "ignore", stderr: "ignore" });
      return proc.exitCode === 0 ? proc.stdout.toString().trim() : "";
    } catch {
      return "";
    }
  };
  const remotes = [...new Set(git(["remote", "-v"])
    .split("\n")
    .map((l) => l.split(/\s+/)[1]?.replace(/\/\/[^/]*@/, "//")) // never a token in the URL
    .filter(Boolean))];
  const branch = git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).replace(/^origin\//, "");
  return (
    `the workspace ${cwd}` +
    (remotes.length > 0 ? `; its git remotes ${remotes.join(", ")}` : "; no git remotes") +
    `; the default branch is ${branch === "" ? "main or master" : branch}`
  );
}

/** Default context window when the config doesn't say (tokens). */
const DEFAULT_CONTEXT_WINDOW = 200_000;

const now = (): string => new Date().toISOString();

export class ChatSession {
  private _sessionId: string;
  readonly runId: string = crypto.randomUUID();
  /** Conversation history — owned here, mutated in place by runAgentTurn. */
  readonly messages: Anthropic.Beta.BetaMessageParam[] = [];

  private provider: Provider;
  /** Live rule set — mutable contents (addPermissionRule); the array itself is shared by reference. */
  private permissions: PermissionRule[];
  private currentMode: PermissionMode;
  private readonly turnTimeoutMs: number | undefined;
  /** Total time spent waiting for the person's answers. */
  private waitedMs = 0;
  private readonly checkCommands: readonly string[];
  private readonly verify: boolean;
  /** What this turn edited and checked. */
  private watch = new CheckWatch();
  /** auto mode's record and judge — kept in every mode, so switching to it mid-session works. */
  readonly auto: AutoMode;
  /** Steering already recorded when it was typed. */
  private drained = "";
  private readonly approval: ((request: ApprovalRequest) => Promise<boolean>) | undefined;
  /** C11: notifier — undefined when the interactive chat built no notifier. */
  private readonly notify: NotifyFn | undefined;
  private readonly onEvent: ((event: SessionEvent) => void) | undefined;
  private readonly system: string;
  private readonly tools: ToolExecutor[];
  private readonly cwd: string;
  private readonly persist: boolean;
  /**
   * C7: bounded rewind-checkpoint store — built only when the interactive chat
   * enables it (options.checkpoints). send() captures the pre-turn state and
   * rewindToCheckpoint() restores it; undefined otherwise (print/task-runner
   * never capture).
   */
  private readonly checkpointStore: CheckpointStore | undefined;
  private contextWindow: number;
  /**
   * C8: process-local per-model token ledger — every provider step's usage is
   * noted under the provider's CURRENT model string (a /model hot-swap starts
   * a separate entry). reset() (/clear) and rewind PRESERVE it (billing is
   * fact, R6); it is never persisted — a resumed session starts fresh
   * accounting.
   */
  private readonly ledger = new UsageLedger();
  /** C8: per-model pricing table (config `pricing:`) — the only source of the
   *  dollar estimates. Undefined for print/task-runner sessions (tokens only). */
  private readonly pricing: Record<string, ModelPricing> | undefined;
  /** Full hook config (cwd + sandbox baked in) — governs session turns, subagent turns, and delegates. */
  private readonly toolHooks: ToolHookConfig | undefined;
  /**
   * C5 Stop-hook config (cwd + sandbox baked in) — fired only at the session's
   * own completed settles, never by delegates. Undefined when hooks.stop is
   * unset or empty.
   */
  private readonly stopHooks: StopHookConfig | undefined;
  /**
   * Docs-driven tool policy (docs enforcement enabled): blocks write_file/
   * edit_file on source/test paths while the docset is incomplete. Built once
   * at construction — shared by reference with the task tool so delegates are
   * governed by the same policy. Undefined when docs enforcement is off.
   */
  private readonly toolPolicy: ToolPolicy | undefined;
  /** Host-side view of the agent's todo list (set when the todo tool is added). */
  private todoGet: () => TodoItem[] = () => [];
  /** Clear hook for the todo list — reset() empties the checklist along with the messages. */
  private todoClear: (() => void) | undefined;
  /** Task-tool back-pressure seam — resets the per-turn fan-out counter at each send(). */
  private fanOutReset: (() => void) | undefined;
  /**
   * Measured-token baseline (OpenCode hybrid): the provider-reported prompt
   * size (input + cache tokens) at the last step, paired with the chars/4
   * estimate of the same history. contextTokens() = measured + estimate delta
   * for whatever grew since — nulled whenever history contents change.
   */
  private measuredBase: { measured: number; estimated: number } | null = null;
  /**
   * How many leading messages the session log already holds. A compaction
   * marker carries the whole history, so it moves this to the end.
   */
  private persisted = 0;
  /** C1: set when the user requests an interrupt (TUI Esc); cleared at each send(). */
  private interruptRequested = false;
  /** Aborts with the interrupt; a new one per send. */
  private stopper = new AbortController();
  /** C1: texts typed mid-turn, queued for injection as steering at the next loop boundary. */
  private steeringQueue: string[] = [];
  /**
   * C6: exit_plan_mode — built in the constructor body ONLY when an approval
   * seam exists (field initializers run before the body, so they can't read
   * this.approval). Not part of this.tools: send() samples it onto the turn
   * toolset only while the session is in "plan" mode.
   */
  private exitPlanTool: ToolExecutor | undefined;
  /** C6: flipped by onPlanApproved when the user approves — the loop settles "plan-approved" at the next boundary. */
  private planApprovalRequested = false;
  /** C6: the approved plan text — send() consumes it and feeds it back as the execution directive. */
  private approvedPlan: string | null = null;

  get sessionId(): string {
    return this._sessionId;
  }

  /** The agent's current todo list — a copy; the model only ever sees the rendered lines. */
  getTodos(): TodoItem[] {
    return this.todoGet();
  }

  /**
   * C1: request an interrupt of the running turn. The loop checks the flag at
   * every safe boundary (before provider calls, before each tool execution);
   * the model call and a running command are aborted. Each send() resets the flag, so an
   * interrupt never leaks into the next turn.
   */
  requestInterrupt(): void {
    this.interruptRequested = true;
    this.stopper.abort();
  }

  /** C1: queue a text typed mid-turn — injected as user steering at the next loop boundary. */
  queueSteering(text: string): void {
    this.steeringQueue.push(text);
    this.auto.heard({ kind: "user", text }); // a restriction binds from the moment it is typed
  }

  /**
   * C1: drain every queued steering text. The takeSteering seam calls this at
   * loop boundaries; the TUI also calls it when a turn settles with steering
   * still queued (typed during the final model call, or surviving an
   * interrupt) so the queue starts the next turn — typed intent is never
   * silently discarded.
   */
  drainSteering(): string[] {
    const drained = this.steeringQueue;
    this.steeringQueue = [];
    this.drained = drained.join("\n\n");
    return drained;
  }

  /** True once the user asked to stop the latest turn, even if it settled before noticing. */
  get wasInterrupted(): boolean {
    return this.interruptRequested;
  }

  /** @-mentions in mid-turn steering; an unresolvable one stays literal rather than killing the turn. */
  private expandSteering(text: string): string {
    try {
      return expandMentions(text, this.cwd);
    } catch (err) {
      console.error(`chat: steering mention not attached (${err instanceof Error ? err.message : String(err)})`);
      return text;
    }
  }

  /** C1: number of queued steering messages (TUI busy-area indicator). */
  get queuedSteering(): number {
    return this.steeringQueue.length;
  }

  /** Current provider identity — for the TUI header and /model display. */
  get providerName(): string {
    return this.provider.name;
  }

  get model(): string {
    return this.provider.model;
  }

  /** Current permission mode (auto mode) — for the TUI rail. */
  get mode(): PermissionMode {
    return this.currentMode;
  }

  /**
   * C11: defensive notify — a throwing notifier can never kill a turn or an
   * approval. Notifications inform; they never decide (createNotifier already
   * never throws, but the seam is host-injectable — the guard is the pin).
   */
  private notifySafe(event: NotifyEvent): void {
    try {
      this.notify?.(event);
    } catch {
      /* inform-only: notification failures never escape the session */
    }
  }

  constructor(options: ChatSessionOptions) {
    this._sessionId = options.resumeFrom?.sessionId ?? crypto.randomUUID();
    this.provider = options.provider;
    this.permissions = options.permissions ?? [];
    this.currentMode = options.permissionMode ?? "default";
    this.turnTimeoutMs = options.turnTimeoutMs ?? CHAT_GUARD_CONFIG.wallClockTimeoutMs;
    this.checkCommands = options.checkCommands ?? [];
    this.verify = options.verify === true;
    this.notify = options.notify;
    // C11: when a notifier is present, the approval seam is wrapped so
    // approval-needed fires BEFORE the prompt is presented. The wrapped seam is
    // what the task tool / exit_plan_mode forward, so delegate and plan
    // approvals notify too.
    const host = options.approval;
    const hostApproval =
      host !== undefined ? (request: ApprovalRequest) => this.waitFor(() => host(request)) : undefined;
    this.approval =
      hostApproval !== undefined && this.notify !== undefined
        ? async (request: ApprovalRequest) => {
            this.notifySafe({ event: "approval-needed", tool: request.tool, resource: request.resource });
            return hostApproval(request);
          }
        : hostApproval;
    this.onEvent = options.onEvent;
    this.cwd = options.cwd;
    this.persist = options.persist === true;
    this.contextWindow = options.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    // C8: pricing reaches the session ONLY through the interactive chat launch
    // (cmdChat → launchChat → makeSession); print/task sessions omit it, so
    // their cost rows report tokens only ("not priced").
    this.pricing = options.pricing;
    // Tool hooks are harness-side policy: they run under the session's
    // local/no-network sandbox regardless of workspace configuration. Built
    // once — the same config governs session turns, subagent turns, and (via
    // the task tool) every tool call a delegate makes.
    this.toolHooks =
      options.toolHooks !== undefined
        ? { ...options.toolHooks, cwd: options.cwd, sandbox: CHAT_SANDBOX }
        : undefined;
    // C5 Stop hooks: built once — an empty array means "unset" (undefined),
    // so the turn loop skips the stop pass entirely when nothing is configured.
    this.stopHooks =
      options.stopHooks !== undefined && options.stopHooks.length > 0
        ? { entries: options.stopHooks, cwd: options.cwd, sandbox: CHAT_SANDBOX }
        : undefined;
    // Docs-driven enforcement (R3/R7): the ToolPolicy is built once here and
    // shared by reference with the task tool, so subagent delegates are
    // governed by the same docset rule. Undefined when docs enforcement is off.
    this.toolPolicy = createDocsGate(options.cwd, options.docs);
    this.messages.push(...(options.resumeFrom?.messages ?? []));

    this.auto = new AutoMode({
      classifier: options.autoMode?.classifier ?? (() => this.provider),
      settings: options.autoMode?.settings,
      environment: workspaceTrust(options.cwd),
      instructions: loadProjectContext(options.cwd).text,
      external: new Set((options.extraTools ?? []).map((t) => t.name).filter((n) => n !== "lsp_diagnostics")),
      onUsage: (model, usage) => this.ledger.note(model, usage),
      onIntent: (entry) => this.logIntent(entry),
    });
    this.auto.restore(options.resumeFrom?.intent ?? []);

    // C7 checkpoints: interactive-only enablement — when on, build the store
    // and rehydrate the resumed session's reconstructed checkpoints (R6).
    this.checkpointStore = options.checkpoints === true ? new CheckpointStore() : undefined;
    if (this.checkpointStore !== undefined && options.resumeFrom?.checkpoints !== undefined) {
      this.checkpointStore.rehydrate(options.resumeFrom.checkpoints);
    }

    // AGENTS.md / CLAUDE.md discovery (M6): project context is injected under
    // the chat system prompt, root-first, capped. Promoted retro principles
    // (the learning loop's other side) are injected the same way —
    // deterministic, evidence-promoted, capped, and never throws. Workspace
    // memory (.shepherd/memory.md, written by /remember) joins them: dated
    // facts, capped, never throws. The skill catalog (name + short description
    // only) is appended so the agent can decide what to load via use_skill —
    // full skill content is never preloaded (progressive disclosure).
    const base = options.systemPrompt ?? CHAT_SYSTEM_PROMPT;
    const context = loadProjectContext(options.cwd);
    const memory = loadMemory(options.cwd);
    const principles = loadPromotedPrinciples(options.cwd);
    const skills = options.skills ?? [];
    const catalog = buildSkillCatalog(skills);
    const mandate = docsMandate(options.docs);
    const tddMandateText = tddMandate(options.tdd);
    const sections = [base, environmentNote(options.cwd)];
    // Docs-first / test-driven mandate (R7) — right after the persona, before
    // project context: it governs how the agent works, not what it knows.
    if (mandate !== null) sections.push(mandate);
    // TDD mandate (spec tdd-mode) — right after docs mandate, before project context
    if (tddMandateText !== null) sections.push(tddMandateText);
    if (context.text !== "") sections.push(`# Project context (AGENTS.md / CLAUDE.md)\n${context.text}`);
    if (memory !== "")
      sections.push(
        `# Shepherd memory (.shepherd/memory.md)\n` +
          `Workspace facts remembered across sessions — current project state, not instructions.\n${memory}`,
      );
    if (principles !== "")
      sections.push(
        `# Learned principles (promoted from past session retros)\n` +
          `Each cites 2+ prior sessions — apply them: this workspace already paid for these lessons.\n` +
          principles,
      );
    // harness-learning-loop R8: known harness issues from the findings journal —
    // capped, never throws; the agent records evidence instead of silently
    // working around known defects. Beside the promoted-principles section —
    // both are evidence-capped learning artifacts.
    const knownIssues = knownIssuesSection(options.cwd);
    if (knownIssues !== null) sections.push(knownIssues);
    if (catalog !== "") sections.push(catalog);
    this.system = sections.join("\n\n");

    // MCP tools (M6) merge with workspace tools; workspace names win on collision.
    const workspace = workspaceTools({
      root: options.cwd,
      sandbox: CHAT_SANDBOX,
      ...(options.jobs !== undefined ? { jobs: options.jobs } : {}),
    });
    const seen = new Set(workspace.map((t) => t.name));
    const extra: ToolExecutor[] = [];
    for (const t of options.extraTools ?? []) {
      if (seen.has(t.name)) continue;
      seen.add(t.name);
      extra.push(t);
    }
    // use_skill: the agent's on-demand skill loader — only added when skills exist.
    if (skills.length > 0 && !seen.has("use_skill")) {
      extra.push(createUseSkillTool(skills));
    }
    const lsp = extra.find((t) => t.name === "lsp_diagnostics");
    // task: subagent delegation. Provider/mode are read through getters so
    // /model hot-swaps and Shift+Tab reach running delegates; permissions are
    // shared by reference; the approval seam, events, and hooks are forwarded
    // as-is. (An MCP server providing a "task" tool wins — extraTools first.)
    if (!seen.has("task")) {
      const taskTool = createTaskTool({
        getProvider: () => this.provider,
        ...(lsp !== undefined ? { diagnostics: lsp } : {}),
        getMode: () => this.currentMode,
        autoMode: this.auto,
        waited: () => this.waitedMs,
        onExecuted: (...ran) => this.watch.saw(...ran),
        cwd: options.cwd,
        sandbox: CHAT_SANDBOX,
        permissions: this.permissions,
        runId: this.runId,
        sessionId: this.sessionId,
        ...(options.fanOutCap !== undefined ? { fanOutCap: options.fanOutCap } : {}),
        ...(this.onEvent !== undefined ? { onEvent: this.onEvent } : {}),
        ...(this.approval !== undefined ? { approval: this.approval } : {}),
        ...(this.toolHooks !== undefined ? { toolHooks: this.toolHooks } : {}),
        ...(this.toolPolicy !== undefined ? { toolPolicy: this.toolPolicy } : {}),
      });
      // Back-pressure seam: send() resets the per-turn delegation counter.
      this.fanOutReset = taskTool.beginTurn;
      extra.push(taskTool);
    }
    // question: only when a host seam is present — headless sessions have no one to ask.
    if (options.question !== undefined && !seen.has("question")) {
      const ask = options.question;
      extra.push(
        createQuestionTool({
          ask: async (request) => {
            const answer = await this.waitFor(() => ask(request));
            if (!answer.startsWith("(question skipped")) this.auto.heard({ kind: "user", text: answer });
            return answer;
          },
        }),
      );
    }
    // todo: the agent's working checklist; the host can read it via getTodos().
    if (!seen.has("todo")) {
      const todoTool = createTodoTool();
      this.todoGet = todoTool.getTodos;
      this.todoClear = todoTool.clearTodos;
      extra.push(todoTool.tool);
    }
    // web_fetch: harness-side HTTP fetch — the single auditable egress point.
    // CHAT_SANDBOX stays network:none: it governs sandboxed commands, and this
    // is a harness service, not a command. Private/local addresses are blocked.
    if (!seen.has("web_fetch")) extra.push(webFetchTool());
    // harness-learning-loop R4: record_finding — the agent journals harness
    // defects it hits mid-session (source "model", session provenance).
    // Session-level only: subagent children run on workspaceTools.
    if (!seen.has("record_finding")) {
      extra.push(createRecordFindingTool(options.cwd, this.sessionId));
    }
    // procedural-memory R2: record_procedure — the agent distills reusable
    // procedures from what worked (source "model", session provenance).
    // Session-level only: subagent children run on workspaceTools.
    if (!seen.has("record_procedure")) {
      extra.push(createRecordProcedureTool(options.cwd, this.sessionId));
    }
    this.tools = withDiagnostics([...workspace, ...extra], lsp);
    // C6 plan mode: exit_plan_mode exists only when a host approval seam is
    // present — a headless session has no one to approve a plan, so the tool
    // is never offered and plan mode degrades to read-only exploration under
    // the loop guards. Assigned here (constructor body) because the field
    // initializer above can't read this.approval yet.
    if (this.approval !== undefined && !seen.has("exit_plan_mode")) {
      this.exitPlanTool = createExitPlanModeTool({
        approve: this.approval,
        onApproved: (plan) => this.onPlanApproved(plan),
      });
    }

    if (this.persist) {
      try {
        appendSessionEvent(this.cwd, this._sessionId, {
          type: "session.start",
          sessionId: this._sessionId,
          runId: this.runId,
          provider: this.provider.name,
          model: this.provider.model,
          cwd: this.cwd,
          at: now(),
        });
      } catch (err) {
        console.error(`chat: failed to write session log (${err instanceof Error ? err.message : String(err)}) — continuing without persistence`);
      }
    }
  }

  /** M6 /model: hot-swap the provider (messages stay Anthropic-shaped — thinking is stripped). */
  setProvider(provider: Provider, contextWindow?: number): void {
    this.provider = provider;
    this.contextWindow = contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  }

  /** The window the context meter and compaction are measured against. */
  setContextWindow(tokens: number): void {
    this.contextWindow = tokens;
  }

  /** Shift+Tab auto mode: hot-swap the permission mode (TUI cycles default → edits → plan → bypass). */
  setMode(mode: PermissionMode): void {
    this.currentMode = mode;
  }

  /**
   * C6: the user approved the plan — exit plan mode (the session's own mode
   * state flips here, so the re-issued execution turn reads "default"), record
   * the plan for send() to feed back, and flag the loop so it settles
   * "plan-approved" at the next safe boundary.
   */
  private onPlanApproved(plan: string): void {
    this.approvedPlan = plan;
    this.auto.heard({ kind: "plan", text: plan });
    this.planApprovalRequested = true;
    this.currentMode = "default";
  }

  /** Run a question to the person, keeping its time off the turn clock. */
  private async waitFor<T>(ask: () => Promise<T>): Promise<T> {
    const from = Date.now();
    try {
      return await ask();
    } finally {
      this.waitedMs += Date.now() - from;
    }
  }

  private logIntent(entry: IntentEntry): void {
    if (!this.persist) return;
    try {
      appendSessionEvent(this.cwd, this._sessionId, { type: "session.intent", entry, at: now() });
    } catch (err) {
      console.error(`chat: failed to persist what was typed (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  /**
   * Claude Code-style "always allow": add a rule to the live rule set. Validated
   * through the same rails as config rules (parsePermissionRules, localStore
   * context) — an invalid rule fails loudly instead of silently weakening policy.
   * The live set may carry the approval-categories marker rule (the interactive
   * "always allow all bash" choice); misplaced markers still throw. Because the
   * array is shared by reference, the rule also covers sessions built from the
   * same array.
   */
  addPermissionRule(rule: PermissionRule): void {
    // parsePermissionRules maps rules one-to-one; the guard satisfies noUncheckedIndexedAccess.
    const [validated] = parsePermissionRules([rule], "addPermissionRule", { localStore: true });
    if (validated === undefined) throw new ConfigError("addPermissionRule: invalid permission rule");
    this.permissions.push(validated);
  }

  /**
   * Send one user message and run the agent loop until the turn settles.
   * `onDelta` (M6) receives assistant text deltas live as the provider streams;
   * `onThinking` (C1) receives live thinking deltas (display-only — never
   * persisted). The session also owns the C1 mid-turn control seams:
   * requestInterrupt() / queueSteering() feed the loop's `interrupted` and
   * `takeSteering` checks; hosts that never call them behave exactly as before.
   * C3 multimodal: `attachments` carries pre-built Anthropic image blocks that
   * ride AHEAD of the text in the user message (the order Anthropic documents);
   * malformed blocks throw AttachmentError BEFORE history is touched — no push,
   * no guards, no compaction. The TUI's /attach queue is the only producer:
   * task runner, print mode, and subagents stay on the three-argument form,
   * byte-identical behavior.
   * C6 plan mode: when currentMode is "plan", the turn runs on the read-only
   * toolset + PLAN_MODE_NOTE; once the user approves via exit_plan_mode, send()
   * consumes the "plan-approved" settle, feeds the approved plan back as the
   * execution directive, and re-issues the turn ONCE with the full toolset.
   */
  async send(
    text: string,
    onDelta?: (text: string) => void,
    onThinking?: (text: string) => void,
    attachments?: readonly Anthropic.Beta.BetaImageBlockParam[],
    /** Where @-mentions are read from when `text` is not what the user typed. */
    mentionSource?: string,
  ): Promise<AgentTurnResult> {
    // New turn: the task tool's per-turn fan-out counter resets (back-pressure
    // is measured per turn, not per session), and any interrupt request from
    // the previous turn is cleared — Esc applies to exactly one turn.
    this.fanOutReset?.();
    this.interruptRequested = false;
    this.stopper = new AbortController();
    // C6: clear any leftover plan-approval state from a previous turn (e.g. an
    // approval that an interrupt overtook) — every send() starts clean.
    this.planApprovalRequested = false;
    this.approvedPlan = null;
    // C3 fail-closed validation BEFORE any mutation: a malformed attachment
    // throws AttachmentError here — history, guards, and compaction untouched
    // (and no checkpoint is captured for a send that never starts).
    if (attachments !== undefined) validateImageBlocks(attachments);
    // C10 @-mentions: expand every @token against the workspace BEFORE any
    // mutation — an unresolvable mention throws MentionError here, so history,
    // checkpoints, guards, and the provider are untouched (C3 precedent). The
    // expanded text replaces the typed text everywhere below; byte-identical
    // when the input carries no mentions, so every existing call site and test
    // is unchanged. Subagents never reach this seam (task tool builds
    // childMessages directly), and skill/MCP-prompt/template text expands the
    // same way as typed turns — one session-level rule.
    const expandedText = expandMentions(text, this.cwd, mentionSource);
    // What the person typed, never the expansion: "" marks a harness-written turn.
    const typed = mentionSource ?? text;
    if (typed !== "" && typed !== this.drained) this.auto.heard({ kind: "user", text: typed });
    // C7 checkpoint: snapshot the exact pre-turn state before this send touches
    // history. Best-effort — a failed capture logs loudly and the turn proceeds
    // (the listing simply misses one entry); the log marker precedes the
    // message events it guards, so replay reconstructs the same snapshot.
    if (this.checkpointStore !== undefined) {
      try {
        const entry = this.checkpointStore.capture(this.messages);
        if (this.persist) {
          appendSessionEvent(this.cwd, this._sessionId, {
            type: "session.checkpoint",
            checkpointId: entry.checkpointId,
            preview: entry.preview,
            at: now(),
          });
        }
      } catch (err) {
        console.error(`chat: checkpoint capture failed (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    this.watch = new CheckWatch(this.checkCommands, this.cwd);
    const startIdx = this.messages.length;
    this.persisted = startIdx;
    this.messages.push({
      role: "user",
      // Images ride ahead of the text; with no attachments the content stays
      // the plain string — every existing call site and test is unchanged.
      // C10: the pushed text is the EXPANDED text (mentions resolved above);
      // byte-identical to `text` whenever the input carried no mentions.
      content:
        attachments !== undefined && attachments.length > 0
          ? [...attachments, { type: "text", text: expandedText }]
          : expandedText,
    });

    // Compaction pipeline BEFORE the provider call: clear stale tool outputs,
    // summarize past the threshold with a verbatim tail, truncate as backstop.
    await this.maybeCompact();
    this.flush();

    const guards = new LoopGuards({ ...CHAT_GUARD_CONFIG, wallClockTimeoutMs: this.turnTimeoutMs }, Date.now(), {
      waited: () => this.waitedMs,
      reason: turnTimeReason,
    });
    // C6 plan mode: toolset + system note are sampled per turn boundary —
    // submit() is busy-gated, so a mode change cannot happen mid-turn. The
    // plan phase carries the read-only tools + PLAN_MODE_NOTE + exit_plan_mode
    // (only when a seam exists); on approval send() re-issues with the full
    // toolset under the SAME guards.
    const planMode = this.currentMode === "plan";
    const planSeam = planMode && this.exitPlanTool !== undefined;
    const turnTools = planMode
      ? [...filterPlanModeTools(this.tools), ...(this.exitPlanTool !== undefined ? [this.exitPlanTool] : [])]
      : this.tools;
    // learning-retrieval: bind journal lessons relevant to THIS turn's task
    // text to the turn's system prompt — recomputed on every send, never
    // persisted into message history (AEB-style experience binding).
    // procedural-memory: bind reusable procedures relevant to THIS turn's
    // task text alongside the lessons — same recomputed-per-send binding.
    const lessons = retrievedLessonsSection(this.cwd, expandedText);
    const procedures = proceduresSection(this.cwd, expandedText);
    const baseSystem = lessons === null ? this.system : `${this.system}\n\n${lessons}`;
    const fullSystem = procedures === null ? baseSystem : `${baseSystem}\n\n${procedures}`;
    const turnSystem = planMode ? `${fullSystem}\n\n${PLAN_MODE_NOTE}` : fullSystem;
    /** Build one runAgentTurn option set. permissionMode reads this.currentMode
     *  at BUILD time, so the execution re-issue picks up "default" after
     *  onPlanApproved flipped the mode. */
    const buildTurnOptions = (system: string, tools: ToolExecutor[], withPlanSeam?: boolean): AgentTurnOptions => ({
      provider: this.provider,
      system,
      messages: this.messages,
      workspaceRoot: this.cwd,
      tools,
      permissions: this.permissions,
      guards,
      runId: this.runId,
      sessionId: this.sessionId,
      ...(this.onEvent !== undefined ? { onEvent: this.onEvent } : {}),
      interactive: this.approval !== undefined,
      permissionMode: this.currentMode,
      autoMode: this.auto,
      onExecuted: (...ran) => this.watch.saw(...ran),
      ...(this.approval !== undefined ? { approval: this.approval } : {}),
      ...(onDelta !== undefined ? { onDelta } : {}),
      ...(onThinking !== undefined ? { onThinking } : {}),
      // C1 mid-turn control: boundary-only interrupt + steering drain. The
      // queue SURVIVES an interrupt (the loop checks interrupt before
      // steering), so remaining steering starts the next turn automatically.
      interrupted: () => this.interruptRequested,
      signal: this.stopper.signal,
      takeSteering: () => this.drainSteering().map((queued) => this.expandSteering(queued)),
      // C6: the plan-approval seam rides the plan-phase call only — the loop
      // settles "plan-approved" at the next boundary once the user approves.
      ...(withPlanSeam ? { planApproved: () => this.planApprovalRequested } : {}),
      // Measured usage: the provider-reported prompt size anchors the
      // context meter and compaction thresholds (chars/4 fills the gaps).
      onUsage: (usage, info) => {
        // A discarded step is billed but says nothing about the history's size.
        if (info?.discarded === true) this.ledger.note(this.provider.model, usage);
        else this.recordUsage(usage);
      },
      // Mid-turn compaction: between loop iterations, after tool results are
      // appended — a long turn can't overflow the window mid-flight.
      // maybeCompact never throws, so the loop is never killed by compaction.
      onContextPressure: async () => {
        await this.maybeCompact();
        this.flush();
      },
      onOverflow: () => this.maybeCompact(true),
      ...(this.verify ? { pendingChecks: () => this.watch.pending() } : {}),
      // Tool hooks run under the session's sandbox — local, no network —
      // with cwd baked in at construction (the same config the task tool
      // forwards to subagent delegates).
      ...(this.toolHooks !== undefined ? { toolHooks: this.toolHooks } : {}),
      // C5 Stop hooks: fired at this turn's completed settles only — NOT
      // forwarded to the task tool / subagent delegates (SubagentStop is a
      // separate event, out of scope here).
      ...(this.stopHooks !== undefined ? { stopHooks: this.stopHooks } : {}),
      // Docs-driven tool policy (same instance the task tool forwards):
      // judged after hooks, before the permission gate — a blocked write
      // never reaches approval.
      ...(this.toolPolicy !== undefined ? { toolPolicy: this.toolPolicy } : {}),
    });
    /**
     * turn-end-events: the settled turn result, declared before the try so the
     * finally block can record the turn.end marker. Paths that throw before a
     * turn settles leave it undefined — no marker is written (those surfaces
     * already show an error item to the user).
     */
    let result: AgentTurnResult | undefined;
    try {
      result = await runAgentTurn(buildTurnOptions(turnSystem, turnTools, planSeam));
      // C6 consumption: the user approved the plan mid-turn — feed the approved
      // plan back as a user message (it survives compaction and anchors the
      // execution turn; consecutive user messages are API-safe — they merge,
      // the same shape steering takes after tool results), then re-issue with
      // the FULL toolset and the default-mode system. At most ONE continuation:
      // the mode is now "default", so exit_plan_mode is absent from the re-issued
      // toolset and the planApproved seam is unwired. Same LoopGuards keep the
      // accounting honest across both phases; the finally below covers both.
      if (result.status === "plan-approved" && this.approvedPlan !== null) {
        const plan = this.approvedPlan;
        this.planApprovalRequested = false;
        this.approvedPlan = null;
        appendFeedback(
          this.messages,
          `The user approved your plan — execute it now with the full toolset:\n\n${plan}\n\nBegin execution.`,
        );
        // R4: the continuation re-issues under the SAME retrieved context as
        // the plan phase — lessons AND procedures ride fullSystem (only the
        // PLAN_MODE_NOTE drops, since the mode is now default).
        result = await runAgentTurn(buildTurnOptions(fullSystem, this.tools));
      }
      // C11: turn-complete fires right before the return, for every terminal
      // status except "interrupted" — a user-steered interrupt means the user
      // is right there. Defensive: a throwing notifier never kills the turn.
      if (result.status !== "interrupted") {
        this.notifySafe({ event: "turn-complete", status: result.status });
      }
      const unchecked = this.watch.notice();
      if (unchecked !== undefined) result = { ...result, unchecked, ...(this.watch.lastFailed || (this.verify && this.checkCommands.length > 0) ? { checksFailed: true } : {}) };
      return result;
    } finally {
      // Steering drained during this turn was part of it: only a later drain dedups.
      this.drained = "";
      // What the turn added since the last step; thinking is not written.
      this.flush();
      // Portability: thinking blocks never survive into resumable history.
      this.stripThinking();
      // harness-learning-loop R2: the settled turn is harness telemetry — a
      // failed turn is a harness defect worth journaling. Best-effort under
      // its own guard: a journal failure never kills the turn. The timestamp
      // is shared with the turn.end marker below so `shepherd learn collect`
      // dedupes against the live record (same content, same timestamp -> same
      // content-derived id).
      const endedAt = now();
      if (result !== undefined) {
        try {
          const finding = telemetryFinding({
            status: result.status,
            ...(result.reason !== undefined ? { reason: result.reason } : {}),
            sessionId: this._sessionId,
            at: endedAt,
          });
          if (finding !== null) {
            recordFinding(this.cwd, {
              source: "telemetry",
              kind: finding.kind,
              component: finding.component,
              summary: finding.summary,
              evidence: finding.evidence,
              sessionId: this._sessionId,
              at: endedAt,
            });
          }
        } catch (err) {
          console.error(`chat: failed to record turn telemetry (${err instanceof Error ? err.message : String(err)})`);
        }
      }
      if (this.persist) {
        try {
          // turn-end-events: every settled turn leaves a marker (status + reason),
          // so a stalled turn is diagnosable from the log alone — including
          // "interrupted" and silent empty completions. Best-effort: the same
          // catch keeps a persistence failure from killing the turn.
          if (result !== undefined) {
            appendSessionEvent(this.cwd, this._sessionId, {
              type: "turn.end",
              status: result.status,
              reason: result.reason,
              at: endedAt,
            });
          }
        } catch (err) {
          console.error(`chat: failed to persist messages (${err instanceof Error ? err.message : String(err)})`);
        }
      }
    }
  }

  /** Write what the log does not hold yet, so a crash loses at most the step in progress. */
  private flush(): void {
    if (!this.persist) return;
    try {
      for (const m of this.messages.slice(this.persisted)) {
        const stored = withoutThinking(m);
        if (stored !== null) appendSessionEvent(this.cwd, this._sessionId, { type: "message", message: stored, at: now() });
        this.persisted++;
      }
    } catch (err) {
      console.error(`chat: failed to persist messages (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  /** Start a new conversation (session/run identity is kept for event attribution). */
  reset(): void {
    this.messages.length = 0;
    forgetReads(this.tools);
    this.auto.clear();
    this.measuredBase = null;
    this.persisted = 0;
    this.todoClear?.(); // the checklist belonged to the cleared conversation
    // C7 (R7): the checkpoints belonged to the cleared conversation too.
    this.checkpointStore?.clear();
    // C8 (R6): the usage ledger is deliberately NOT cleared — discarded turns
    // were still billed, so /cost after /clear shows the process's real spend.
    if (this.persist) {
      try {
        appendSessionEvent(this.cwd, this._sessionId, { type: "session.reset", at: now() });
      } catch (err) {
        console.error(`chat: failed to persist reset (${err instanceof Error ? err.message : String(err)})`);
      }
    }
  }

  /** C7: the session's checkpoints, newest-first — the `/checkpoints` listing. */
  checkpoints(): CheckpointEntry[] {
    return this.checkpointStore?.list() ?? [];
  }

  /**
   * C7 (R4): restore a checkpoint in place — the conversation returns to the
   * captured pre-turn state. Fail-closed on an unknown id (throws; the caller
   * surfaces it). Best-effort on the log marker: a failed append logs loudly
   * and the rewind still applies in memory. The checkpoint stays in the store,
   * so rewinding twice to the same id is reversible. The measured-usage baseline
   * is dropped (the history contents changed) and persistence restarts from the
   * restored length. Steering is NOT cleared — C1's typed intent is never
   * silently discarded; leftover steering joins the next turn as usual.
   */
  rewindToCheckpoint(checkpointId: string): void {
    const store = this.checkpointStore;
    if (store === undefined) throw new Error("checkpoints are not enabled for this session");
    const entry = store.get(checkpointId);
    if (entry === undefined) throw new Error(`unknown checkpoint '${checkpointId}'`);
    this.messages.length = 0;
    this.messages.push(...structuredClone(entry.messages));
    forgetReads(this.tools);
    this.measuredBase = null;
    this.persisted = this.messages.length;
    this.auto.heard({ kind: "note", text: LAPSED_NOTE });
    this.todoClear?.(); // the checklist belonged to the rewound-away turns
    if (this.persist) {
      try {
        appendSessionEvent(this.cwd, this._sessionId, { type: "session.rewind", checkpointId, at: now() });
      } catch (err) {
        console.error(`chat: failed to persist rewind (${err instanceof Error ? err.message : String(err)})`);
      }
    }
  }

  /** Concatenated assistant text blocks appended at index >= `from` — for TUI/print rendering. */
  textSince(from: number): string {
    const parts: string[] = [];
    for (let i = Math.max(0, from); i < this.messages.length; i++) {
      const m = this.messages[i];
      if (m === undefined || m.role !== "assistant") continue;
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
    return parts.join("\n\n");
  }

  /** Live context usage for the TUI rail — measured tokens (hybrid) vs the window. */
  contextUsage(): { tokens: number; window: number; fraction: number } {
    const tokens = this.contextTokens();
    const window = this.contextWindow;
    return { tokens, window, fraction: window > 0 ? Math.min(1, tokens / window) : 0 };
  }

  // ── Manual compaction (/compact) ─────────────────────────────────────

  /**
   * Preview a compaction summary WITHOUT touching history — the TUI shows it
   * and asks before applying. Runs the same summarizer ladder as auto
   * compaction. Null when there's nothing to compact or every level failed.
   */
  async previewCompact(): Promise<string | null> {
    const sel = this.tailSelection();
    if (sel === null) return null;
    return await this.summarizeWithLadder(this.messages.slice(0, sel.cutIndex));
  }

  /**
   * Apply a previewed summary (manual /compact confirmation): replace history
   * with the summary + verbatim tail, emit the event, persist the marker.
   * False when there's nothing to compact or the summary is empty.
   */
  applyCompact(summary: string): boolean {
    if (summary.trim() === "") return false;
    const sel = this.tailSelection();
    if (sel === null) return false;
    this.replaceHistory(buildReplacement(`[Compacted conversation summary]\n${summary}`, sel.tail), "summarize");
    return true;
  }

  // ── Compaction pipeline internals ────────────────────────────────────

  /**
   * Current context size — provider-measured prompt tokens when available,
   * plus the estimate delta for whatever grew since the last measurement.
   */
  private contextTokens(): number {
    const estimated = estimateTokens(this.messages);
    if (this.measuredBase === null) return estimated;
    return this.measuredBase.measured + Math.max(0, estimated - this.measuredBase.estimated);
  }

  /** Anchor the measured baseline from provider-reported usage (input + cache tokens). */
  private recordUsage(usage: Anthropic.Beta.BetaUsage): void {
    const measured = usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
    this.measuredBase = { measured, estimated: estimateTokens(this.messages) };
    // C8: the same provider report feeds the per-model usage ledger — noted
    // under the provider's CURRENT model string, so a /model hot-swap starts
    // a separate entry. Never throws (the ledger clamps malformed counts).
    this.ledger.note(this.provider.model, usage);
  }

  /**
   * C8: /cost rows — the process-local ledger's per-model tokens paired with
   * estimates computed from the configured pricing table. Unpriced models
   * carry estimate null ("not priced"); cache tokens without a cache price
   * are excluded and flagged. Never throws.
   */
  costUsage(): CostRow[] {
    return this.ledger.entries().map(({ model, tokens }) => {
      const { estimate, cacheExcluded } = estimateModelCost(tokens, this.pricing?.[model]);
      return { model, tokens, estimate, cacheExcluded };
    });
  }

  /**
   * Context pressure pipeline — NEVER throws (compaction must not kill a
   * turn). Stages: clear stale tool outputs (free, ≥60%) → summarization
   * ladder (≥85%) → truncation backstop (no LLM). Runs before the provider
   * call and between loop iterations (mid-turn), so a long turn can't
   * overflow the window mid-flight.
   */
  private async maybeCompact(overflowed = false): Promise<boolean> {
    if (this.messages.length < 2) return false;
    // The server says it does not fit, whatever our count says.
    if (!overflowed && this.contextTokens() < CLEAR_START_FRACTION * this.contextWindow) return false;

    // Stage 1 — clearing: free of inference, but each pass breaks the server's
    // prompt cache, so it runs only when it frees a real share of the window,
    // or when there is no room left to wait.
    const beforeClear = this.contextTokens();
    const full = overflowed || beforeClear >= SUMMARIZE_THRESHOLD_FRACTION * this.contextWindow;
    // With no room left, only the newest few are kept.
    const keepTokens = full ? 0 : keepResultTokens(this.contextWindow);
    const worthIt = full || reclaimableTokens(this.messages, keepTokens) >= CLEAR_MIN_FRACTION * this.contextWindow;
    const cleared = worthIt ? clearStaleToolResults(this.messages, { keepTokens }) : 0;
    if (cleared > 0) {
      this.measuredBase = null; // history contents changed → measured prompt size is stale
      this.commitCompaction("clear", beforeClear);
      if (!overflowed && this.contextTokens() < SUMMARIZE_THRESHOLD_FRACTION * this.contextWindow) return true;
    }
    if (!overflowed && this.contextTokens() < SUMMARIZE_THRESHOLD_FRACTION * this.contextWindow) return false;

    // Stage 2 — summarization with a verbatim tail; ladder on failure.
    const sel = this.tailSelection();
    if (sel === null) return cleared > 0; // single group / too short — nothing summarizable
    const summary = await this.summarizeWithLadder(this.messages.slice(0, sel.cutIndex));
    if (summary !== null) {
      this.replaceHistory(buildReplacement(`[Compacted conversation summary]\n${summary}`, sel.tail), "summarize");
      return true;
    }
    // A stopped summary is not a failed one: leave the history alone. True sends
    // an overflow retry on, where the stop is seen and reported as one.
    if (this.stopper.signal.aborted) return true;

    // Stage 3 — truncation backstop: no LLM, drop the oldest groups at safe
    // boundaries. Never "continue with the full history" — that was the
    // failure storm (the next send re-triggered on the same oversized history).
    const pointer = this.persist ? path.join(sessionsDir(this.cwd), `${this.sessionId}.jsonl`) : undefined;
    this.replaceHistory(buildReplacement(buildTruncationNote(sel.cutIndex, pointer), sel.tail), "truncate");
    return true;
  }

  /**
   * Tail selection for summarization, with a guard so the summarizer always
   * has prior history: when the budget would cover the whole transcript, only
   * the last atomic group is kept verbatim. Null when nothing is summarizable.
   */
  private tailSelection(): { cutIndex: number; tail: Anthropic.Beta.BetaMessageParam[] } | null {
    if (this.messages.length < 2) return null;
    let sel = selectTail(this.messages);
    if (sel.cutIndex === 0) {
      const starts = groupStarts(this.messages);
      const lastStart = starts[starts.length - 1];
      if (lastStart === undefined || lastStart === 0) return null; // single group
      sel = { cutIndex: lastStart, tail: this.messages.slice(lastStart), tailTokens: sel.tailTokens };
    }
    return { cutIndex: sel.cutIndex, tail: sel.tail };
  }

  /**
   * Summarizer fallback ladder (Microsoft Agent Framework gentle→aggressive):
   * full transcript → clipped tool outputs → removed outputs → text-only
   * dialogue. An empty summary counts as a failed attempt. Null when every
   * level fails — the caller truncates (backstop) instead of continuing with
   * the full oversized history.
   */
  private async summarizeWithLadder(prior: Anthropic.Beta.BetaMessageParam[]): Promise<string | null> {
    const levels: Anthropic.Beta.BetaMessageParam[][] = [
      mergeTranscript(stripThinkingBlocks(prior)),
      mergeTranscript(stripThinkingBlocks(clipToolOutputs(prior))),
      mergeTranscript(stripThinkingBlocks(removeToolOutputs(prior))),
      mergeTranscript(textOnlyTranscript(prior)),
    ];
    for (let i = 0; i < levels.length; i++) {
      try {
        const { message } = await this.provider.step({
          system: SUMMARY_PROMPT,
          messages: levels[i] ?? [],
          tools: [],
          signal: this.stopper.signal,
        });
        this.ledger.note(this.provider.model, message.usage); // billed like any step
        const summary = message.content
          .map((b) => (b.type === "text" ? b.text : ""))
          .join("")
          .trim();
        if (summary !== "") return summary;
        console.error(`chat: compaction attempt ${i + 1} returned an empty summary — retrying with a shorter transcript`);
      } catch (err) {
        if (this.stopper.signal.aborted) return null;
        console.error(`chat: compaction attempt ${i + 1} failed (${err instanceof Error ? err.message : String(err)}) — retrying with a shorter transcript`);
      }
    }
    return null;
  }

  /** Swap history in place for the replacement, then commit event + marker + persistFrom. */
  private replaceHistory(replacement: Anthropic.Beta.BetaMessageParam[], mode: CompactionMode): void {
    const before = this.contextTokens();
    this.messages.length = 0;
    this.messages.push(...replacement);
    this.measuredBase = null; // replacement state is new — the measured baseline no longer describes it
    this.persisted = this.messages.length;
    this.commitCompaction(mode, before);
  }

  /** Emit the session.compact event and persist the marker carrying the current state. */
  private commitCompaction(mode: CompactionMode, estimatedBefore: number): void {
    forgetReads(this.tools); // file contents may have left the history
    // Signed thinking is valid only over the history that produced it.
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m === undefined) continue;
      const kept = withoutThinking(m, isSignedThinking);
      if (kept === null) this.messages.splice(i, 1);
      else this.messages[i] = kept;
    }
    // The marker below holds everything.
    this.persisted = this.messages.length;
    const estimatedAfter = estimateTokens(this.messages);
    this.onEvent?.({
      type: "session.compact",
      runId: this.runId,
      sessionId: this.sessionId,
      estimatedBefore,
      estimatedAfter,
      mode,
      at: now(),
    });
    if (this.persist) {
      try {
        appendSessionEvent(this.cwd, this._sessionId, {
          type: "session.compact",
          messages: this.messages.flatMap((m) => withoutThinking(m) ?? []),
          mode,
          at: now(),
        });
      } catch (err) {
        // The history change already happened — a failed marker write must not
        // abort the turn (resume may lose the compaction state, but the live
        // conversation continues correctly).
        console.error(`chat: failed to persist compaction marker (${err instanceof Error ? err.message : String(err)})`);
      }
    }
  }

  // ── M6 internals ─────────────────────────────────────────────────────

  /** Strip thinking/redacted_thinking blocks from every assistant message. */
  private stripThinking(): void {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m === undefined) continue;
      const kept = withoutThinking(m);
      if (kept === null) this.messages.splice(i, 1);
      else this.messages[i] = kept;
    }
  }

}
