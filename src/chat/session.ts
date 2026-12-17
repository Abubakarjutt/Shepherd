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
 *  - context compaction: history is summarized in place past 85% of the
 *    context window, with a session.compact event + persistence marker
 *  - JSONL persistence under .shepherd/sessions/ for /resume
 *  - provider hot-swap (setProvider) for /model
 *  - permission modes (auto mode, Shift+Tab) + live "always allow" rules
 *    (Claude Code parity — see src/permissions/store.ts)
 *  - AGENTS.md / CLAUDE.md discovery injected into the system prompt
 *  - extra tool executors (MCP server tools) merged with workspace tools
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { ApprovalRequest, FixLoopConfig, HookEntry, PermissionMode, PermissionRule, QuestionRequest, SandboxConfig, SessionEvent } from "../types";
import { ConfigError, parsePermissionRules } from "../config";
import type { Provider } from "../providers";
import type { ToolExecutor } from "../tools";
import { workspaceTools } from "../tools";
import { webFetchTool } from "../tools/webFetch";
import { LoopGuards } from "../loop/guards";
import { runAgentTurn } from "../loop/step";
import type { AgentTurnResult } from "../loop/step";
import { createTaskTool } from "../loop/task";
import type { ToolHookConfig } from "../hooks/tools";
import { createQuestionTool } from "./question";
import { createTodoTool } from "./todo";
import type { TodoItem } from "./todo";
import { CHAT_SYSTEM_PROMPT } from "./prompt";
import { loadProjectContext } from "../context/agents";
import { appendSessionEvent } from "./persistence";
import type { Skill } from "./skills";
import { buildSkillCatalog, createUseSkillTool } from "./skills";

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
  /**
   * Interactive approval (M5). When absent, `ask` decisions degrade to deny
   * exactly like unattended CI — the print/headless mode relies on this.
   */
  approval?: (request: ApprovalRequest) => Promise<boolean>;
  onEvent?: (event: SessionEvent) => void;
  systemPrompt?: string;
  /** M6: append-only JSONL session log under .shepherd/sessions/ (for /resume). */
  persist?: boolean;
  /** M6: resume a saved session's identity + history instead of starting fresh. */
  resumeFrom?: { sessionId: string; messages: Anthropic.Beta.BetaMessageParam[] };
  /** M6: context window in tokens for compaction (default 200_000). */
  contextWindow?: number;
  /** M6: extra tool executors (e.g. MCP tools) merged with the workspace tools. */
  extraTools?: ToolExecutor[];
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
   * Interactive question seam. When absent, the question tool is not offered —
   * print/headless mode has no one to ask, and an unanswerable question would
   * stall the agent turn.
   */
  question?: (request: QuestionRequest) => Promise<string>;
}

/** Per-send guard defaults: one user task = one bounded budget. */
const CHAT_GUARD_CONFIG: FixLoopConfig = {
  enabled: true,
  // The iteration cap belongs to the fix loop; a chat send is one agent turn.
  maxIterations: 1,
  loopWindow: 10,
  loopMaxRepeats: 5,
  tokenBudget: 400_000,
  wallClockTimeoutMs: 900_000, // 15 min per task
};

/**
 * Chat tool sandbox: local execution, no network. Shared by the workspace
 * tools, subagent delegates, and tool hooks — the session never grants its
 * agent (or its delegates) network access.
 */
const CHAT_SANDBOX: SandboxConfig = { mode: "local", network: "none" };

/** Default context window when the config doesn't say (tokens). */
const DEFAULT_CONTEXT_WINDOW = 200_000;

/** Compaction kicks in past this fraction of the context window. */
const COMPACT_THRESHOLD_FRACTION = 0.85;

const SUMMARIZER_PROMPT = [
  "You are a conversation summarizer for a coding assistant.",
  "Summarize the conversation so far into a dense, faithful summary that preserves:",
  "- decisions made and why",
  "- exact file paths, symbols, and code identifiers involved",
  "- commands run and their outcomes (including errors)",
  "- the user's requests and any constraints they stated",
  "Keep names, paths, and values verbatim. Output only the summary — no preamble, no questions.",
].join("\n");

const now = (): string => new Date().toISOString();

/** Rough token estimate: ~4 characters per token over the JSON-serialized history. */
export function estimateTokens(messages: Anthropic.Beta.BetaMessageParam[]): number {
  let chars = 0;
  for (const m of messages) chars += JSON.stringify(m).length;
  return Math.ceil(chars / 4);
}

/** Plain-text view of a message (string content, or joined text blocks). */
function messageText(message: Anthropic.Beta.BetaMessageParam): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "object" && block !== null) {
      const b = block as { type?: string; text?: unknown };
      if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : JSON.stringify(content);
}

function isThinkingBlock(block: unknown): boolean {
  if (typeof block !== "object" || block === null) return false;
  const type = (block as { type?: unknown }).type;
  return type === "thinking" || type === "redacted_thinking";
}

export class ChatSession {
  private _sessionId: string;
  readonly runId: string = crypto.randomUUID();
  /** Conversation history — owned here, mutated in place by runAgentTurn. */
  readonly messages: Anthropic.Beta.BetaMessageParam[] = [];

  private provider: Provider;
  /** Live rule set — mutable contents (addPermissionRule); the array itself is shared by reference. */
  private permissions: PermissionRule[];
  private currentMode: PermissionMode;
  private readonly approval: ((request: ApprovalRequest) => Promise<boolean>) | undefined;
  private readonly onEvent: ((event: SessionEvent) => void) | undefined;
  private readonly system: string;
  private readonly tools: ToolExecutor[];
  private readonly cwd: string;
  private readonly persist: boolean;
  private readonly contextWindow: number;
  /** Full hook config (cwd + sandbox baked in) — governs session turns, subagent turns, and delegates. */
  private readonly toolHooks: ToolHookConfig | undefined;
  /** Host-side view of the agent's todo list (set when the todo tool is added). */
  private todoGet: () => TodoItem[] = () => [];
  /** Clear hook for the todo list — reset() empties the checklist along with the messages. */
  private todoClear: (() => void) | undefined;

  get sessionId(): string {
    return this._sessionId;
  }

  /** The agent's current todo list — a copy; the model only ever sees the rendered lines. */
  getTodos(): TodoItem[] {
    return this.todoGet();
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

  constructor(options: ChatSessionOptions) {
    this._sessionId = options.resumeFrom?.sessionId ?? crypto.randomUUID();
    this.provider = options.provider;
    this.permissions = options.permissions ?? [];
    this.currentMode = options.permissionMode ?? "default";
    this.approval = options.approval;
    this.onEvent = options.onEvent;
    this.cwd = options.cwd;
    this.persist = options.persist === true;
    this.contextWindow = options.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    // Tool hooks are harness-side policy: they run under the session's
    // local/no-network sandbox regardless of workspace configuration. Built
    // once — the same config governs session turns, subagent turns, and (via
    // the task tool) every tool call a delegate makes.
    this.toolHooks =
      options.toolHooks !== undefined
        ? { ...options.toolHooks, cwd: options.cwd, sandbox: CHAT_SANDBOX }
        : undefined;
    this.messages.push(...(options.resumeFrom?.messages ?? []));

    // AGENTS.md / CLAUDE.md discovery (M6): project context is injected under
    // the chat system prompt, root-first, capped. The skill catalog (name + short
    // description only) is appended so the agent can decide what to load via
    // use_skill — full skill content is never preloaded (progressive disclosure).
    const base = options.systemPrompt ?? CHAT_SYSTEM_PROMPT;
    const context = loadProjectContext(options.cwd);
    const skills = options.skills ?? [];
    const catalog = buildSkillCatalog(skills);
    const sections = [base];
    if (context.text !== "") sections.push(`# Project context (AGENTS.md / CLAUDE.md)\n${context.text}`);
    if (catalog !== "") sections.push(catalog);
    this.system = sections.join("\n\n");

    // MCP tools (M6) merge with workspace tools; workspace names win on collision.
    const workspace = workspaceTools({ root: options.cwd, sandbox: CHAT_SANDBOX });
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
    // task: subagent delegation. Provider/mode are read through getters so
    // /model hot-swaps and Shift+Tab reach running delegates; permissions are
    // shared by reference; the approval seam, events, and hooks are forwarded
    // as-is. (An MCP server providing a "task" tool wins — extraTools first.)
    if (!seen.has("task")) {
      extra.push(
        createTaskTool({
          getProvider: () => this.provider,
          getMode: () => this.currentMode,
          cwd: options.cwd,
          sandbox: CHAT_SANDBOX,
          permissions: this.permissions,
          runId: this.runId,
          sessionId: this.sessionId,
          ...(this.onEvent !== undefined ? { onEvent: this.onEvent } : {}),
          ...(this.approval !== undefined ? { approval: this.approval } : {}),
          ...(this.toolHooks !== undefined ? { toolHooks: this.toolHooks } : {}),
        }),
      );
    }
    // question: only when a host seam is present — headless sessions have no one to ask.
    if (options.question !== undefined && !seen.has("question")) {
      extra.push(createQuestionTool({ ask: options.question }));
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
    this.tools = [...workspace, ...extra];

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
  setProvider(provider: Provider): void {
    this.provider = provider;
  }

  /** Shift+Tab auto mode: hot-swap the permission mode (TUI cycles default → edits → bypass). */
  setMode(mode: PermissionMode): void {
    this.currentMode = mode;
  }

  /**
   * Claude Code-style "always allow": add a rule to the live rule set. Validated
   * through the same rails as config rules (parsePermissionRules) — an invalid
   * rule fails loudly instead of silently weakening policy. Because the array is
   * shared by reference, the rule also covers sessions built from the same array.
   */
  addPermissionRule(rule: PermissionRule): void {
    // parsePermissionRules maps rules one-to-one; the guard satisfies noUncheckedIndexedAccess.
    const [validated] = parsePermissionRules([rule], "addPermissionRule");
    if (validated === undefined) throw new ConfigError("addPermissionRule: invalid permission rule");
    this.permissions.push(validated);
  }

  /**
   * Send one user message and run the agent loop until the turn settles.
   * `onDelta` (M6) receives assistant text deltas live as the provider streams.
   */
  async send(text: string, onDelta?: (text: string) => void): Promise<AgentTurnResult> {
    const startIdx = this.messages.length;
    this.messages.push({ role: "user", content: text });

    // Compaction check BEFORE the provider call: past the threshold, summarize
    // the prior history (the new request is folded into the replacement).
    let compacted = false;
    if (estimateTokens(this.messages) >= COMPACT_THRESHOLD_FRACTION * this.contextWindow) {
      compacted = await this.compact();
    }

    const guards = new LoopGuards(CHAT_GUARD_CONFIG);
    try {
      return await runAgentTurn({
        provider: this.provider,
        system: this.system,
        messages: this.messages,
        tools: this.tools,
        permissions: this.permissions,
        guards,
        runId: this.runId,
        sessionId: this.sessionId,
        ...(this.onEvent !== undefined ? { onEvent: this.onEvent } : {}),
        interactive: this.approval !== undefined,
        permissionMode: this.currentMode,
        ...(this.approval !== undefined ? { approval: this.approval } : {}),
        ...(onDelta !== undefined ? { onDelta } : {}),
        // Tool hooks run under the session's sandbox — local, no network —
        // with cwd baked in at construction (the same config the task tool
        // forwards to subagent delegates).
        ...(this.toolHooks !== undefined ? { toolHooks: this.toolHooks } : {}),
      });
    } finally {
      // Portability: thinking blocks never survive into stored/resumable history.
      this.stripThinking();
      // Persistence: everything this send() added (user message + turn history).
      // When compaction ran, its marker already carries the replacement state
      // (messages[0]); persist only what the turn appended after it.
      if (this.persist) {
        try {
          const from = compacted ? 1 : startIdx;
          for (const m of this.messages.slice(from)) {
            appendSessionEvent(this.cwd, this._sessionId, { type: "message", message: m, at: now() });
          }
        } catch (err) {
          console.error(`chat: failed to persist messages (${err instanceof Error ? err.message : String(err)})`);
        }
      }
    }
  }

  /** Start a new conversation (session/run identity is kept for event attribution). */
  reset(): void {
    this.messages.length = 0;
    this.todoClear?.(); // the checklist belonged to the cleared conversation
    if (this.persist) {
      try {
        appendSessionEvent(this.cwd, this._sessionId, { type: "session.reset", at: now() });
      } catch (err) {
        console.error(`chat: failed to persist reset (${err instanceof Error ? err.message : String(err)})`);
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

  /** Live context usage for the TUI rail — estimated tokens vs the window. */
  contextUsage(): { tokens: number; window: number; fraction: number } {
    const tokens = estimateTokens(this.messages);
    const window = this.contextWindow;
    return { tokens, window, fraction: window > 0 ? Math.min(1, tokens / window) : 0 };
  }

  // ── M6 internals ─────────────────────────────────────────────────────

  /** Strip thinking/redacted_thinking blocks from every assistant message. */
  private stripThinking(): void {
    for (const m of this.messages) {
      if (m.role !== "assistant") continue;
      const content = m.content;
      if (typeof content === "string") continue;
      if (!content.some(isThinkingBlock)) continue;
      const filtered = content.filter((b) => !isThinkingBlock(b));
      // An assistant message must keep non-empty content; text-only fallback.
      m.content = filtered.length > 0 ? filtered : "";
    }
  }

  /**
   * Summarize the prior history in place. The latest user message (folded in
   * as the "current request") is preserved verbatim so the turn can proceed
   * from the replacement. Failure is non-fatal: the turn continues on the
   * full history (the provider may still accept it, or fail on its own terms).
   */
  private async compact(): Promise<boolean> {
    if (this.messages.length < 2) return false; // nothing before the latest user message
    const latest = this.messages[this.messages.length - 1];
    if (latest === undefined) return false;
    const latestText = messageText(latest);
    const prior = this.messages.slice(0, -1);
    const estimatedBefore = estimateTokens(this.messages);
    try {
      const { message } = await this.provider.step({ system: SUMMARIZER_PROMPT, messages: prior, tools: [] });
      const summary = message.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("")
        .trim();
      if (summary === "") return false;
      this.messages.length = 0;
      this.messages.push({
        role: "user",
        content: `[Compacted conversation summary]\n${summary}\n\n---\nCurrent request: ${latestText}`,
      });
      const estimatedAfter = estimateTokens(this.messages);
      this.onEvent?.({
        type: "session.compact",
        runId: this.runId,
        sessionId: this.sessionId,
        estimatedBefore,
        estimatedAfter,
        at: now(),
      });
      if (this.persist) {
        appendSessionEvent(this.cwd, this._sessionId, {
          type: "session.compact",
          messages: [...this.messages],
          at: now(),
        });
      }
      return true;
    } catch (err) {
      console.error(`chat: compaction failed (${err instanceof Error ? err.message : String(err)}) — continuing with full history`);
      return false;
    }
  }
}