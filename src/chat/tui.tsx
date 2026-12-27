/**
 * M6 interactive TUI (ink) — the conversation surface over ChatSession.
 *
 * Layout, after Claude Code's: <Static> transcript on top (scrolls away
 * permanently), then what is live (streaming reply, spinner, checklist, a
 * decision box), then the input between two rules with the hardware caret at
 * the insertion point (useCursor), command hints and a one-row footer below it.
 *
 * Design: semantic ANSI colors only, never a forced background — the UI adapts
 * to the user's terminal theme instead of hardcoding dark. Motion is
 * activity-only: the spinner and elapsed seconds run while a turn is in flight.
 *
 * M6 commands: /model (list + hot-swap via resolveProviderEntry catalog),
 * /resume (list saved sessions + resume by number or id), /compact (manual
 * compaction — preview the summary, confirm before replacing history),
 * /skills and /<name> invocation (skills from every source — builtin,
 * workspace, Claude Code), plus MCP server notes shown at startup.
 *
 * Permission interface (Claude Code parity): three-option approval prompts
 * (allow once / always allow — the rule is persisted to .shepherd/permissions.json
 * and added to the live rule set / deny), Shift+Tab auto modes (default →
 * auto-edits → plan → auto → bypass) with a rail indicator, and /permissions to inspect the
 * mode + active rules.
 *
 * C1 mid-turn control (Claude Code parity): the agent's thinking streams live
 * in the busy area (dim, capped to the last 10 lines — display-only, never
 * persisted); Esc requests an interrupt that applies at the next safe boundary
 * (an in-flight tool finishes first, pending tool blocks get synthetic
 * results); typed text + Enter queues steering the loop injects at its next
 * iteration boundary, and anything still queued when a turn settles starts
 * the next turn automatically.
 *
 * C2 todo visibility (Claude Code parity): a live checklist panel — one row
 * per todo (pending ☐, in_progress ◼, completed ☒) plus a done counter —
 * renders between the activity area and the bottom rail whenever the session
 * has todos. It's a host-side view of session.getTodos(): no model-visible or
 * persistence changes. Rows are width-truncated to exactly one terminal line
 * each, so the panel's height is structurally computable and the caret math
 * tracks the input line.
 *
 * C3 multimodal (Claude Code parity): /attach <path> validates an image file
 * (png, jpg, jpeg, gif, webp — 5 MiB raw cap) and queues it; a pending-
 * indicator line between the todo panel and the separator shows the queued
 * count, and the next user message carries the images as Anthropic image
 * content blocks ahead of its text. The queue is snapshot-consumed on submit
 * (skill invocations ride too; auto-continue turns carry none), and /clear and
 * /resume empty it. Token estimation charges a fixed per-image constant, so
 * base64 payload size never spikes the context meter or compaction thresholds.
 *
 * C7 checkpoints (Claude Code parity): send() captures a pre-turn snapshot
 * before every turn (bounded store — newest MAX_CHECKPOINTS survive);
 * /checkpoints lists them and /rewind <n> restores one in place — history,
 * todo checklist, and usage baseline reset to the captured state. The session
 * log records capture/rewind markers, so a resumed session rehydrates the
 * checkpoints and can rewind again (rewinding is reversible).
 *
 * D1 custom slash commands: markdown templates under .shepherd/commands/,
 * <cwd>/.claude/commands/, and ~/.claude/commands/ become /name invocations —
 * $ARGUMENTS/$1-$9 substitution, workspace > project > user precedence, a
 * command shadows a same-name skill. Interactive-chat only; print mode and
 * the task runner never load them.
 *
 * D5 session fork: /fork branches the live conversation into a new independent
 * session — the history is deep-copied under a fresh id with its own
 * self-contained log (the session.fork marker), so both branches diverge
 * independently and the parent stays untouched. The fork's checkpoint store
 * starts at the fork point (the parent's rewind points stay with the parent).
 *
 * D7 color themes: every semantic color site reads the resolved palette
 * (./theme — "default" | "colorblind" from the config `theme:` key, /theme
 * switching session-locally). NO_COLOR in the environment wins over any
 * theme and forces monochrome. Display-only: sessions, print mode, and the
 * task runner never see a color choice.
 *
 * The ChatSession is built BEFORE render by a factory the TUI can call again
 * for /resume; both the approval and event seams delegate into a mutable
 * bridge that ChatApp installs on mount and nulls on unmount. Before mount
 * (or after unmount) the bridge defaults to deny — the safe direction.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Box, render, Static, Text, useApp, useCursor, useInput } from "ink";
import type { Instance } from "ink";
import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";
import type Anthropic from "@anthropic-ai/sdk";
import type { ApprovalRequest, DocsConfig, HookEntry, ModelPricing, PermissionMode, PermissionRule, QuestionRequest, SessionEvent } from "../types";
import type { Provider } from "../providers";
import type { ToolExecutor } from "../tools";
import type { TurnStatus } from "../loop/step";
import { ChatSession, type ChatSessionOptions } from "./session";
import type { BackgroundJobRegistry } from "./jobs";
import type { NotifyFn } from "./notify";
import { loadSkills, buildSkillMessage, filterSkills } from "./skills";
import type { Skill } from "./skills";
import { loadCustomCommands, renderCustomCommand, resolveSlashInvocation } from "./commands";
import type { CustomCommand } from "./commands";
import type { TodoItem } from "./todo";
// chat-auto-continue: the continuation helpers the task runner owns — the TUI
// mirrors the same checklist fingerprint and the same continuation prompt.
import { checklistKey, buildContinuePrompt } from "./taskRunner";
import { loadMemory, rememberFact, memoryFilePath, MEMORY_MAX_CHARS } from "./memory";
import { appendSessionEvent, listSessions, loadSession } from "./persistence";
import type { SessionSummary } from "./persistence";
import type { CheckpointEntry } from "./checkpoints";
import { costReportLines } from "./cost";
import {
  appendPermissionRule,
  loadPermissionRules,
  permissionsFilePath,
  ruleForAllCommands,
  ruleForApproval,
  ruleForFamilyApproval,
} from "../permissions/store";
import { cyclePermissionMode, uncoveredFamilies } from "../permissions/policy";
import type { IntentEntry } from "../permissions/autoMode";
import { CLEAR_START_FRACTION, SUMMARIZE_THRESHOLD_FRACTION } from "./compaction";
import { loadImageAttachment, formatBytes } from "./images";
import { lastAtToken, replaceTrailingToken, listMentionCandidates, MentionError, expandMentions } from "./mentions";
import { parsePromptArgs, renderPromptText } from "../mcp/prompts";
import type { McpPromptCommand } from "../mcp/prompts";
import { footer as fitFooter, isQuiet, MARK_GLYPHS, quietSummary, rowLine, toolMark, truncateEnd } from "./view";
import { renderMarkdown } from "./markdown";
import { approvalKey, approvalOptions, POINTER_START, type ApprovalChoice } from "./approval";
import { formatTokenCount } from "./cost";
import pkg from "../../package.json";
import { logTail, serverLog, switchServer, type LocalModel } from "../providers/localModels";
import { setupKey, type SetupState } from "./setup-panel";
import { forget, hasKey, SERVICES, setUp, type Service } from "../providers/setup";
import { login as chatgptLogin } from "../providers/chatgpt";
import { modelChoices, modelListing, pickerWindow, pickModel, type ModelChoice, type ProviderModels } from "./models";
import type { ServedModel } from "../providers/discovery";
import { REASONING_EFFORTS, type ReasoningEffort } from "../types";
import { handleThemeCommand, resolveTheme, DEFAULT_THEME } from "./theme";
import type { ThemeName, ThemePalette } from "./theme";

/** Mutable bridge: the TUI installs approval/event/question handlers on mount; ChatSession delegates to them. */
export interface ChatBridge {
  approval: ((request: ApprovalRequest) => Promise<boolean>) | null;
  onEvent: ((event: SessionEvent) => void) | null;
  /** Interactive question seam — the TUI answers agent questions; null when unmounted. */
  question: ((request: QuestionRequest) => Promise<string>) | null;
  /** Current permission mode — sessions built by makeSession inherit it. */
  mode: PermissionMode;
}

/** One configured provider for /model — resolution failure carries a note instead of a provider. */
export interface ProviderCatalogEntry {
  name: string;
  provider?: Provider;
  note?: string;
  contextWindow?: number;
  /** The configured model, when there is one. */
  model?: string;
  /** Asks the server what it serves (OpenAI-compatible providers only). */
  listModels?: () => Promise<ServedModel[]>;
  /** A provider for any served model (OpenAI-compatible providers only). */
  withModel?: (model: string, effort?: ReasoningEffort) => Provider;
  baseUrl?: string;
  /** The configured reasoning effort, when there is one. */
  reasoningEffort?: ReasoningEffort;
}

export interface ChatLaunchOptions {
  provider: Provider;
  providerName: string;
  model: string;
  cwd: string;
  /**
   * D7: TUI color theme (config `theme:`) — display-only; print mode and the
   * task runner pass none (the "default" palette applies by absence). /theme
   * switches the session's theme; NO_COLOR overrides everything.
   */
  theme?: ThemeName;
  /**
   * Effective rule set (config + saved local rules) — shared BY REFERENCE with
   * every session the TUI builds, so "always allow" rules added mid-session
   * apply to resumed sessions too.
   */
  permissions: PermissionRule[];
  /** M6: persist the conversation to .shepherd/sessions/ for /resume. */
  persist?: boolean;
  /** M6: start from a saved session instead of a fresh one. */
  resumeFrom?: {
    sessionId: string;
    messages: Anthropic.Beta.BetaMessageParam[];
    /** C7 (R6): reconstructed checkpoints from the session log. */
    checkpoints?: readonly CheckpointEntry[];
    intent?: readonly IntentEntry[];
  };
  /**
   * C7: interactive rewind checkpoints — the chat launch enables this (print/
   * task surfaces don't); every session the TUI builds captures pre-turn
   * snapshots so /checkpoints and /rewind work on fresh AND resumed sessions.
   */
  checkpoints?: boolean;
  /** M6: context window for compaction (tokens). */
  contextWindow?: number;
  /** Back-pressure: max sub-agent fan-out per turn (config fanOut.perTurn). */
  fanOutCap?: number;
  /** M6: MCP server tools merged with the workspace tools. */
  extraTools?: ToolExecutor[];
  /** M6: /model catalog — every configured provider, resolvable or not. */
  catalog?: ProviderCatalogEntry[];
  /** Reads the configs again after /setup changed them. */
  reloadCatalog?: () => ProviderCatalogEntry[];
  /** Launch commands from ~/.shepherd.yaml. */
  localModels?: LocalModel[];
  /** M6: startup notes (MCP servers that failed, tool counts…). */
  mcpNotes?: string[];
  /** Per-tool hooks (PreToolUse/PostToolUse) from config — every session runs them. */
  toolHooks?: { pre?: HookEntry[]; post?: HookEntry[] };
  /** C5 Stop hooks (hooks.stop) from config — every session the TUI builds fires them. */
  stopHooks?: HookEntry[];
  /** Docs-driven development config (docs section): the system-prompt mandate
   *  and the write-blocking tool policy — every session the TUI builds carries
   *  them, so resumed sessions are governed identically. */
  docs?: DocsConfig;
  /**
   * Background job registry (C4) — one per chat process, shared by every
   * session the TUI builds (fresh and resumed alike); the caller disposes it
   * after waitUntilExit(). When absent, background jobs fail closed.
   */
  jobs?: BackgroundJobRegistry;
  /**
   * C8: per-model pricing (config `pricing:` — USD per million tokens), the
   * ONLY source of the dollar estimates /cost renders. Shared by every
   * session the TUI builds (fresh AND resumed alike); print mode and the task
   * runner pass none — their sessions report tokens only ("not priced").
   */
  pricing?: Record<string, ModelPricing>;
  /**
   * C9: MCP server prompts as `/mcp_<server>_<prompt>` slash commands — each
   * carries a client-bound invoke closure, so the TUI never holds MCP clients
   * itself. cmdChat only: print mode and the task runner pass none
   * (interactive-only by absence).
   */
  mcpPrompts?: McpPromptCommand[];
  /**
   * C11: notifier (bell + command) — shared by every session the TUI builds
   * (fresh AND resumed alike): approval-needed fires before the prompt,
   * turn-complete fires when a turn ends. cmdChat only: print mode and the
   * task runner pass none (inactive by absence — the C4/C7/C8 precedent).
   */
  notify?: NotifyFn;
  /** How long one turn may work (config chat.turnTimeoutMs). */
  turnTimeoutMs?: number;
  /** The gate's test and typecheck commands, for the unchecked-edit notice. */
  checkCommands?: readonly string[];
  verify?: boolean;
  /** auto mode: the user's own settings and classifier (never the project's). */
  autoMode?: ChatSessionOptions["autoMode"];
  /**
   * chat-auto-continue: an incomplete checklist unchanged for this many
   * consecutive continuation turns pauses the auto-continue loop (config
   * `task.stallLimit`; ChatApp defaults to 3 when absent). cmdChat passes it;
   * print mode and the task runner never auto-continue (they have their own).
   */
  stallLimit?: number;
}

type ViewItem = {
  id: number;
  kind: "brand" | "user" | "assistant" | "tool" | "system" | "error";
  text: string;
  /** Tool rows: the tool's name (`text` then holds only its input summary). */
  tool?: string;
  /** A command that ran and failed: its exit code or "timed out". */
  exit?: string;
  /** Run by Shepherd itself, not asked for by the model. */
  check?: boolean;
  /** Tool verdict — set when the result arrives; rendered as a colored ✓/✗. */
  ok?: boolean;
  /** A run of look-only calls shown as one row: their tool names. */
  quiet?: string[];
  /** Refused before it started: there is no call to describe. */
  rejected?: boolean;
};

let itemCounter = 0;
const nextItem = (kind: ViewItem["kind"], text: string): ViewItem => ({ id: ++itemCounter, kind, text });

/** Spinner frames — the only ambient motion, and only while busy. */
const SPINNER = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];

/** Built-in slash commands for the typing hints (discovered skills are appended live). */
const BUILTIN_HINTS: ReadonlyArray<[string, string]> = [
  ["/help", "show commands"],
  ["/attach", "queue an image for the next message"],
  ["/model", "list or switch models"],
  ["/setup", "add an API key or sign in"],
  ["/think", "show or set how hard the model thinks"],
  ["/context", "show or set the context window"],
  ["/resume", "list saved sessions"],
  ["/fork", "branch this conversation"],
  ["/checkpoints", "list rewind checkpoints"],
  ["/rewind", "restore an earlier state"],
  ["/cost", "token usage + cost estimate"],
  ["/skills", "search and choose a skill"],
  ["/remember", "remember a workspace fact"],
  ["/permissions", "show mode + rules"],
  ["/mode", "cycle or set permission mode"],
  ["/theme", "show or switch color theme"],
  ["/compact", "summarize + compact context"],
  ["/clear", "start a new conversation"],
  ["/exit", "leave shepherd"],
];

const HELP_TEXT =
  "slash commands:\n" +
  "  /help            show this help\n" +
  "  /attach <path>   queue an image (png/jpg/jpeg/gif/webp, ≤5 MiB) for the next message\n" +
  "  /setup           add an API key or sign in to ChatGPT (/setup remove <provider> forgets a key)\n" +
  "  /model           list the models each provider serves right now\n" +
  "  /model <n|name>  switch model or provider mid-conversation\n" +
  "  /think [level]   show or set reasoning effort: low, medium, high, xhigh, default\n" +
  "  /context [n]     show or set the context window in tokens (e.g. 128k)\n" +
  "  /resume          list saved sessions\n" +
  "  /resume <n|id>   resume a saved session (number from /resume, or session id)\n" +
  "  /fork            branch the conversation into a new session (history copied; the parent stays untouched)\n" +
  "  /checkpoints     list rewind checkpoints (captured before every turn)\n" +
  "  /rewind <n>      restore checkpoint n — history returns to that point\n" +
  "  /cost            token usage per model + dollar estimate (from the pricing: config — no built-in price table)\n" +
  "  /skills [text]   search the skills and choose one\n" +
  "  /remember        show workspace memory (.shepherd/memory.md)\n" +
  "  /remember <fact> append a dated fact — injected into every session\n" +
  "  /permissions     show permission mode + active rules\n" +
  "  /mode            cycle permission mode (same as shift+tab)\n" +
  "  /mode <name>      set directly: default, edits, plan, auto, or bypass\n" +
  "  /theme           show the color theme (NO_COLOR env overrides every theme — monochrome)\n" +
  "  /theme <name>     switch for this session: default or colorblind (persist with theme: in .shepherd.yaml)\n" +
  "  /compact         preview a compaction summary, confirm to apply\n" +
  "  /<skill> [args]  invoke a skill with your request\n" +
  "  /<command> [args] run a custom command template (.shepherd/commands/, .claude/commands/ — $ARGUMENTS/$1-$9 substitution)\n" +
  "  /mcp_<server>_<prompt> [key=value ...]  invoke an MCP server prompt — rendered into your message\n" +
  "  /clear           start a new conversation\n" +
  "  /exit            leave shepherd (also: ctrl+c)\n" +
  "\n" +
  "tab completes a command or @mention path while typing. anything else is sent to the model.\n" +
  "@path mentions: every @token is a workspace file path — its contents ride with your message verbatim (≤1 MB, text only); an unresolvable @token fails the send loudly.\n" +
  "approval prompts: 1/y = allow once · 2/a = always allow (rule saved to .shepherd/permissions.json) · 3/n/esc = deny ·\n" +
  "  f = always allow each command word in the line · b = allow every command. ↑↓ then enter also works; enter alone never allows.\n" +
  "plan approval: 1/y = approve (begin execution with full tools) · 2/3/n/esc = reject (revise the plan) — no always option.\n" +
  "question prompts: press a number to pick an option · type an answer + Enter · esc skips.\n" +
  "during a turn: esc requests an interrupt (applies at the next safe point) · typed text + Enter queues steering for the running turn.\n" +
  "shift+tab cycles permission mode: default → auto-edits (file edits auto-approved) → plan (read-only exploration — the agent proposes a plan for your approval) → auto (a classifier judges risky actions) → bypass (all prompts auto-approved).\n" +
  "auto mode blocks what you did not ask for; it is a model's judgement, not a guarantee. it pauses and asks after 3 blocks in a row or 20 in all.\n" +
  "read-only commands and the repo's own test/typecheck commands are auto-approved; everything else asks.\n" +
  "hard rails never bend: banned interpreter/shell wrappers are denied, deny rules win, unattended runs ignore modes.";

/**
 * Shift+Tab encoding normalizer. Terminals disagree on the bytes: standard
 * xterm sends '\x1b[Z' (ink parses it as tab+shift), but SS3-mode terminals
 * send '\x1bOZ' and modifyOtherKeys terminals send '\x1b[9;2~' — ink parses
 * both to a NAMELESS key that ChatApp silently ignores, which is exactly the
 * "nothing happens when I press Shift+Tab" symptom. Rewrite both encodings to
 * the canonical one before ink's parser sees them. Only these two exact
 * sequences are touched: '\x1bOP' (F1), kitty '\x1b[9;2u' (ink already
 * parses it correctly) and plain text pass through untouched.
 */
const CANONICAL_SHIFT_TAB = "\u001b[Z";
const SHIFT_TAB_ENCODINGS = ["\u001bOZ", "\u001b[9;2~"] as const;

export function normalizeShiftTab(chunk: string): string {
  let out = chunk;
  for (const encoding of SHIFT_TAB_ENCODINGS) out = out.split(encoding).join(CANONICAL_SHIFT_TAB);
  return out;
}

/**
 * Patch a readable stream so ink's stdin loop (which reads chunks via
 * stream.read()) receives canonical Shift+Tab bytes regardless of which
 * encoding the terminal uses. Idempotent — a marker property stops a second
 * patch from double-wrapping when launchChat runs more than once per process.
 */
export function patchShiftTabEncoding(stream: NodeJS.ReadableStream): void {
  interface Patchable {
    read(...args: unknown[]): unknown;
    __shepherdShiftTabPatched?: boolean;
  }
  const marked = stream as unknown as Patchable;
  if (marked.__shepherdShiftTabPatched === true) return;
  marked.__shepherdShiftTabPatched = true;
  const original = marked.read.bind(stream);
  marked.read = (...args: unknown[]) => {
    const chunk = original(...args);
    return typeof chunk === "string" ? normalizeShiftTab(chunk) : chunk;
  };
}

function truncate(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/**
 * Meter hue by context pressure — semantic ROLE, not a raw color (D7): the
 * palette maps success/warn/error, so the meter follows the theme (and goes
 * monochrome under NO_COLOR). yellow-equivalent when stale tool-output
 * clearing starts, red-equivalent at the summarization threshold (compaction.ts).
 */
function meterColor(fraction: number): "success" | "warn" | "error" {
  if (fraction >= SUMMARIZE_THRESHOLD_FRACTION) return "error";
  if (fraction >= CLEAR_START_FRACTION) return "warn";
  return "success";
}

/** The input prompt — width is measured at runtime; the caret math must use the same value. */
const PROMPT = "❯ ";

/** A path with the home directory written as `~`. */
function tildePath(path: string): string {
  const home = process.env.HOME ?? "";
  return home !== "" && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}
const PROMPT_WIDTH = stringWidth(PROMPT);

/** C1: the live thinking display is capped to this many lines (a reasoning flood must not push the stream/status off screen). */
export const LIVE_MAX_LINES = 4;

/**
 * C1: keep only the LAST `max` lines of a streaming text — the thinking
 * display cap. Pure (exported for tests). Non-positive max yields "".
 */
export function tailLines(text: string, max: number): string {
  if (max <= 0) return "";
  const lines = text.split("\n");
  return lines.slice(Math.max(0, lines.length - max)).join("\n");
}

/** turn-end-events: the notice a completed-but-empty turn renders — otherwise that turn ends in silence. */
export const EMPTY_RESPONSE_NOTICE = "model returned an empty response — the turn produced no reply text";

/**
 * turn-end-events: pure (exported for tests) — returns the empty-response notice
 * ONLY for a completed turn whose reply text is empty. The assistant item is
 * gated on non-empty reply, so an empty completed turn otherwise renders
 * nothing at all and looks like a hang. Non-completed statuses return
 * undefined — the `turn ended (<status>)` line already covers those.
 */
export function emptyResponseNotice(status: TurnStatus, replyText: string): string | undefined {
  return status === "completed" && replyText === "" ? EMPTY_RESPONSE_NOTICE : undefined;
}

/**
 * C1: terminal-row height of the busy block's parts — each part wraps exactly
 * the way ink wraps a Text inside the paddingX=1 Box (inner width cols - 2,
 * same wrapAnsi model as caretPosition), and empty parts render no rows. Pure
 * (exported for tests): the caret must sit on the input line even while the
 * turn is busy, and the busy block shifts everything below it down.
 */
export function busyBlockLines(parts: readonly string[], cols: number): number {
  const innerWidth = Math.max(1, cols - 2);
  let total = 0;
  for (const part of parts) {
    if (part === "") continue;
    total += wrapAnsi(part, innerWidth, { trim: false, hard: true }).split("\n").length;
  }
  return total;
}

/** `131072` or `128k`; undefined when it is not a usable window size. */
export function parseTokenCount(text: string): number | undefined {
  const match = /^(\d+)(k?)$/i.exec(text);
  if (match === null) return undefined;
  const tokens = Number(match[1]) * (match[2] === "" ? 1 : 1000);
  return tokens >= 1000 && Number.isSafeInteger(tokens) ? tokens : undefined;
}

export function questionHint(question: { options?: readonly string[] | undefined }): string {
  return question.options !== undefined && question.options.length > 0
    ? "Press a number, or type your own answer and press Enter. Esc skips."
    : "Type your answer and press Enter. Esc skips.";
}

/** Rows the question panel takes above the input, for the caret math. */
export function questionPanelRows(
  question: { question: string; options?: readonly string[] | undefined },
  cols: number,
): number {
  const text = (part: string): number => busyBlockLines([part], cols - 2);
  let rows = 3 + text(question.question); // top margin, both borders, the question
  const options = question.options ?? [];
  // Options sit in a column beside their 6-wide key.
  if (options.length > 0) rows += 1 + options.reduce((sum, o) => sum + busyBlockLines([o], cols - 8), 0);
  return rows + 1 + text(questionHint(question)); // gap + the hint
}

/**
 * C2: todo checklist panel status markers. Pure (exported for tests):
 * completed ☒ (dim), in_progress ◼ (bold), pending ☐ (dim).
 */
export const TODO_MARKERS: Record<TodoItem["status"], string> = {
  completed: "☒",
  in_progress: "◼",
  pending: "☐",
};

/**
 * C2: width-aware truncation for panel rows — flattens whitespace, then cuts
 * at `maxWidth` terminal columns reserving one column for the ellipsis, so a
 * row never exceeds one terminal line at any width. stringWidth-based (emoji /
 * CJK count as their visual width); the private `truncate` above is
 * char-count-based and NOT width-safe, hence this separate helper. Pure
 * (exported for tests).
 */
function truncateWidth(text: string, maxWidth: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (maxWidth <= 0) return "";
  if (stringWidth(oneLine) <= maxWidth) return oneLine;
  let out = "";
  for (const ch of oneLine) {
    if (stringWidth(out) + stringWidth(ch) > maxWidth - 1) break;
    out += ch;
  }
  return `${out}…`;
}

/** C2: one checklist row — marker glyph + one-line-truncated content. */
export interface TodoPanelRow {
  marker: string;
  content: string;
  status: TodoItem["status"];
}

/**
 * C2: checklist rows for the panel — each row is guaranteed to occupy exactly
 * one terminal line inside the paddingX=1 Box (inner width cols - 2): marker
 * glyph + separating space + content truncated to the remaining budget (empty
 * content when the budget runs out, keeping the width guarantee at
 * pathological widths). Pure (exported for tests).
 */
export function todoPanelRows(todos: readonly TodoItem[], cols: number): TodoPanelRow[] {
  const innerWidth = Math.max(1, cols - 2);
  return todos.map((t) => {
    const marker = TODO_MARKERS[t.status];
    const budget = innerWidth - stringWidth(marker) - 1; // marker + separating space
    return { marker, content: budget > 0 ? truncateWidth(t.content, budget) : "", status: t.status };
  });
}

/**
 * C2: panel header — done counter over total, truncated width-aware so it fits
 * one terminal line at any width. Pure (exported for tests).
 */
export function todoPanelHeader(todos: readonly TodoItem[], cols: number): string {
  const done = todos.filter((t) => t.status === "completed").length;
  return truncateWidth(`todos (${done}/${todos.length} done)`, Math.max(1, cols - 2));
}

/**
 * C2: terminal rows the panel occupies — 0 when the list is empty, otherwise 1
 * header + N rows (each row is one line by construction, so there is no cols
 * param: the count is structural). Pure (exported for tests): the caret math
 * counts these rows the same way it counts busy-block rows.
 */
export function todoPanelLines(todos: readonly TodoItem[]): number {
  return todos.length === 0 ? 0 : todos.length + 1;
}

/**
 * chat-auto-continue: the settle decision — what the merged steering/continue
 * effect does once a turn's `busy` flips back to false. Pure (exported for
 * tests): no session, no provider, no state of its own.
 *
 * - `idle` when the last turn could not continue (status other than
 *   `completed`/`guard-stop`, including a never-run `null`) or when no checklist
 *   item remains — the stall/key refs are preserved untouched.
 * - Otherwise the incomplete checklist gets a fingerprint (`checklistKey`); an
 *   unchanged fingerprint increments the stall count, a changed one resets it
 *   to 0. `stalls >= stallLimit` → `paused` (announce exactly at the limit —
 *   once per stall episode, so the note never repeats while circling);
 *   else → `continue` with the task runner's continuation prompt and the
 *   remaining count for the `▶ continuing` note.
 */
export interface ContinuationDecision {
  action: "continue" | "paused" | "idle";
  /** Stall count after this evaluation (prevStalls + 1 when the key is unchanged). */
  stalls: number;
  /** Checklist fingerprint after this evaluation — write it back to the ref. */
  key: string | null;
  /** Set only when a pause first trips the stall limit (announce-once). */
  announce?: boolean;
  /** Continuation prompt for the next turn (`continue` action only). */
  prompt?: string;
  /** Incomplete checklist length (`continue` action only). */
  remaining?: number;
}

export function decideContinuation(
  todos: readonly TodoItem[],
  lastStatus: TurnStatus | null,
  prevStalls: number,
  prevKey: string | null,
  stallLimit: number,
): ContinuationDecision {
  if (lastStatus !== "completed" && lastStatus !== "guard-stop") {
    return { action: "idle", stalls: prevStalls, key: prevKey };
  }
  const incomplete = todos.filter((t) => t.status !== "completed");
  if (incomplete.length === 0) {
    return { action: "idle", stalls: prevStalls, key: prevKey };
  }
  const key = checklistKey(incomplete);
  const stalls = key === prevKey ? prevStalls + 1 : 0;
  if (stalls >= stallLimit) {
    // announce is SET only at the exact limit — once per stall episode;
    // circling past the limit stays paused without re-announcing.
    return { action: "paused", stalls, key, ...(stalls === stallLimit ? { announce: true } : {}) };
  }
  return { action: "continue", stalls, key, prompt: buildContinuePrompt(incomplete, stalls, lastStatus), remaining: incomplete.length };
}

/**
 * C3: the /attach outcome — pure (exported for tests): validates the path
 * through the image loader and returns either the queued block plus feedback
 * ("attached <name> (<size>) — rides with your next message") or null plus an
 * honest error. The TUI queues on success and renders the error item on
 * failure — a rejected attachment is never queued.
 */
export function evaluateAttach(
  arg: string,
  cwd: string,
): { feedback: string; block: Anthropic.Beta.BetaImageBlockParam | null } {
  const result = loadImageAttachment(arg, cwd);
  if (!result.ok) return { feedback: result.error, block: null };
  return {
    feedback: `attached ${result.name} (${formatBytes(result.bytes)}) — rides with your next message`,
    block: result.block,
  };
}

/**
 * C3: the pending-attachment indicator — one line, pluralized, width-truncated
 * (same truncateWidth model as the todo panel rows) so it never exceeds one
 * terminal line at any width. Pure (exported for tests).
 */
export function attachmentIndicator(count: number, cols: number): string {
  const label =
    count === 1
      ? "📎 1 image attached — rides with your next message"
      : `📎 ${count} images attached — ride with your next message`;
  return truncateWidth(label, Math.max(1, cols - 2));
}

/**
 * C3: terminal rows the indicator occupies — 0 when nothing is queued,
 * otherwise exactly 1 (one line by construction). Pure (exported for tests):
 * the caret math counts these rows the same way it counts todo-panel rows.
 */
export function attachmentIndicatorLines(count: number): number {
  return count > 0 ? 1 : 0;
}

/**
 * Where the hardware caret sits while typing: just past the last character of
 * the input line. The input is the LAST element of the dynamic frame, so rows
 * are counted from the frame top — separator, context rail, slash hints (the
 * next rows), then the value itself. The value wraps exactly the way ink
 * wraps a Text inside the fixed-width Box around it: same wrapAnsi call, same
 * maxWidth — so the caret lands on the final wrapped row, not row 0.
 *
 * `aboveCount` is how many frame rows sit above the separator + rail pair
 * (default 2 = idle). C1: while a turn is busy the input stays visible so the
 * user can steer — the busy block (thinking display, stream, status, control
 * indicator) adds rows above, and the caller passes its height so the caret
 * tracks the input line instead of landing inside the busy block.
 */
export function caretPosition(
  value: string,
  cols: number,
  hintCount: number,
  aboveCount = 2,
): { x: number; y: number } {
  const maxWidth = Math.max(1, cols - 2 - PROMPT_WIDTH);
  const lines = wrapAnsi(value, maxWidth, { trim: false, hard: true }).split("\n");
  const lastLine = lines.at(-1) ?? "";
  return {
    x: 1 + PROMPT_WIDTH + stringWidth(lastLine),
    y: aboveCount + hintCount + lines.length - 1,
  };
}

export interface ChatAppProps {
  initialSession: ChatSession;
  /** Builds a fresh session (same seams/options); /resume calls it with the loaded history. */
  makeSession: (resumeFrom?: {
    sessionId: string;
    messages: Anthropic.Beta.BetaMessageParam[];
    checkpoints?: readonly CheckpointEntry[];
    intent?: readonly IntentEntry[];
  }) => ChatSession;
  bridge: ChatBridge;
  cwd: string;
  /** Effective permission rules (shared array — /permissions lists it live). */
  permissions: PermissionRule[];
  persisted: boolean;
  /** Config key of the launch provider — /model marks the current entry. */
  providerName: string;
  catalog: ProviderCatalogEntry[];
  reloadCatalog?: (() => ProviderCatalogEntry[]) | undefined;
  skills: Skill[];
  mcpNotes: string[];
  /** C9: MCP server prompts as /mcp_<server>_<prompt> slash commands (empty when none). */
  mcpPrompts: McpPromptCommand[];
  localModels?: LocalModel[];
  /** D1: custom slash commands — /<name> prompt templates from the workspace and Claude Code command dirs (empty when none). */
  customCommands?: CustomCommand[];
  /** Notifies the launcher when /model hot-swaps, so resumed sessions inherit the choice. */
  onProviderSwitch?: (entry: ProviderCatalogEntry) => void;
  /** D7: initial color theme (config `theme:`); /theme switches it for the session. */
  theme?: ThemeName;
  /** chat-auto-continue: stall ceiling for the continuation loop (config `task.stallLimit`; 3 when absent). */
  stallLimit?: number;
  /** Which model judges in auto mode, for /permissions. */
  autoModel?: string;
}

function SkillPicker({ query, index, skills, color }: { query: string; index: number; skills: Skill[]; color: string | undefined }) {
  const matches = filterSkills(skills, query);
  const { start, end } = pickerWindow(index, matches.length);
  return (
    <Decision color={color}>
      <Text bold>
        Search skills: {query}
        <Text dimColor>
          {"   "}
          {matches.length} of {skills.length}
        </Text>
      </Text>
      <Box flexDirection="column" marginTop={1}>
        {matches.length === 0 && <Text dimColor>No skill matches.</Text>}
        {matches.slice(start, end).map((s, i) => (
          <Text key={s.name} wrap="truncate-end" bold={start + i === index} dimColor={start + i !== index}>
            {start + i === index ? "❯" : " "} {`/${s.name}`.padEnd(28)} {s.description.replace(/\s+/g, " ")}
          </Text>
        ))}
      </Box>
      <Box marginTop={1}>
        <Text dimColor>Type to filter, ↑↓ to move, Enter to choose, Esc to close.</Text>
      </Box>
    </Decision>
  );
}

/** One line of the work log: what ran, and whether it verified anything. */
function ToolRow({ item, palette, width }: { item: ViewItem; palette: ThemePalette; width: number }) {
  if (item.quiet !== undefined) {
    return (
      <Text dimColor wrap="truncate-end">
        {MARK_GLYPHS.ran} {quietSummary(item.quiet)}
      </Text>
    );
  }
  const mark = item.ok === undefined ? "ran" : toolMark(item.tool ?? "", item.text, item.ok, item.exit, item.check);
  const color = mark === "verified" ? palette.success : mark === "failed" ? palette.error : undefined;
  return (
    <Box flexDirection="column">
      <Text color={color}>
        {MARK_GLYPHS[mark]} {rowLine(item.tool ?? "", truncateEnd(item.text, width), width, item.check)}
      </Text>
      {mark === "failed" && <Text dimColor>  ⎿  {item.rejected === true ? "rejected before it ran" : (item.exit ?? "failed")}</Text>}
    </Box>
  );
}

/** Anything waiting on the person: a rounded box in the state's colour. */
function Decision({ color, children }: { color: string | undefined; children: ReactNode }) {
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={color}
      marginTop={1}
      paddingX={1}
    >
      {children}
    </Box>
  );
}

function Choice({ keys, children }: { keys: string; children: ReactNode }) {
  return (
    <Box>
      <Box width={6} flexShrink={0}>
        <Text bold>{keys}</Text>
      </Box>
      <Text>{children}</Text>
    </Box>
  );
}

/** What the box is asking about, by tool. */
const APPROVAL_TITLES: Readonly<Record<string, string>> = {
  run_command: "Bash command",
  write_file: "Write file",
  edit_file: "Edit file",
  web_fetch: "Fetch",
  exit_plan_mode: "Ready to code? Here is the plan:",
};

/** The approval prompt: what, why, then a numbered list with a pointer. */
function ApprovalBox({
  request,
  index,
  families,
  palette,
}: {
  request: ApprovalRequest;
  index: number;
  families: readonly string[];
  palette: ThemePalette;
}) {
  const plan = request.tool === "exit_plan_mode";
  return (
    <Decision color={plan ? palette.highlight : palette.warn}>
      <Text bold>{APPROVAL_TITLES[request.tool] ?? request.tool}</Text>
      {/* C6: a plan is the resource itself — the full text rides into history anyway. */}
      <Box flexDirection="column" paddingLeft={2} marginY={1}>
        <Text>{truncate(request.resource, plan ? 2000 : 200)}</Text>
        {!plan && <Text dimColor>{request.reason.replace(/\s*—\s*user approval\s+requested$/, "")}</Text>}
      </Box>
      <Text>Do you want to proceed?</Text>
      {approvalOptions(request.tool).map((option, i) => (
        <Text key={option.key} bold={i === index} color={i === index ? palette.accent : undefined}>
          {i === index ? "❯" : " "} {option.key}. {option.label}
        </Text>
      ))}
      {request.tool === "run_command" && (
        <Box marginTop={1}>
          <Text dimColor>
            {families.length > 0 ? `f  always allow ${families.map((f) => `"${f}"`).join(", ")} commands · ` : ""}b  allow every command
          </Text>
        </Box>
      )}
    </Decision>
  );
}

/** Show the sign-in address and try to open it. */
function openSignIn(url: string, note: (text: string) => void): void {
  note(`Continue with ChatGPT in your browser:\n${url}`);
  try {
    Bun.spawn([process.platform === "darwin" ? "open" : "xdg-open", url], { stdout: "ignore", stderr: "ignore" });
  } catch {
    // no opener: the address is on screen
  }
}

function SetupPanel({ state }: { state: SetupState }): React.ReactElement {
  return (
    <Box flexDirection="column" paddingX={1}>
      {state.stage === "pick" && (
        <>
          <Text bold>Set up a provider</Text>
          {SERVICES.map((s, i) => (
            <Text key={s.id} bold={i === state.index} dimColor={i !== state.index}>
              {i === state.index ? "❯" : " "} {i + 1}  {s.label}
              {hasKey(s) ? "   (has a key)" : ""}
            </Text>
          ))}
          <Text dimColor>enter choose · esc close</Text>
        </>
      )}
      {state.stage === "address" && (
        <>
          <Text bold>Server address</Text>
          <Text>{state.text === "" ? "https://…/v1" : state.text}</Text>
          {state.error !== undefined && <Text>{state.error}</Text>}
          <Text dimColor>enter next · esc close</Text>
        </>
      )}
      {state.stage === "key" && (
        <>
          <Text bold>{state.service.label} API key</Text>
          <Text>
            {"•".repeat(Math.min(state.text.length, 40))}
            {state.text !== "" ? ` (${String(state.text.length)} characters)` : ""}
          </Text>
          <Text dimColor>paste the key · enter save (empty keeps the current one) · esc close</Text>
        </>
      )}
    </Box>
  );
}

/** Each configured provider's live models, asked in parallel; a silent server is reported, not fatal. */
function askProviders(
  catalog: readonly ProviderCatalogEntry[],
  localModels: readonly LocalModel[],
): Promise<ProviderModels[]> {
  return Promise.all(
    catalog.map(async (entry): Promise<ProviderModels> => {
      const configured = entry.model ?? entry.provider?.model;
      const startable = localModels.filter((m) => m.provider === entry.name).map((m) => m.model);
      const base = {
        provider: entry.name,
        ...(configured !== undefined ? { configured } : {}),
        ...(startable.length > 0 && entry.baseUrl !== undefined ? { startable } : {}),
      };
      if (entry.listModels === undefined) {
        return entry.note !== undefined ? { provider: entry.name, problem: entry.note } : base;
      }
      try {
        return { ...base, served: await entry.listModels() };
      } catch (err) {
        return { ...base, problem: err instanceof Error ? err.message : String(err) };
      }
    }),
  );
}

export function ChatApp({
  initialSession,
  makeSession,
  bridge,
  cwd,
  permissions,
  persisted,
  providerName,
  catalog: launchCatalog,
  reloadCatalog,
  skills,
  mcpNotes,
  mcpPrompts,
  localModels = [],
  customCommands = [],
  onProviderSwitch,
  theme,
  autoModel = "the session's model",
  stallLimit = 3,
}: ChatAppProps) {
  const { exit } = useApp();
  const { setCursorPosition } = useCursor();
  const [session, setSession] = useState(initialSession);
  // D7: session-local color theme — /theme switches it, config seeds it.
  // Display-only: the palette resolves per render (NO_COLOR is read live),
  // and nothing outside this component ever sees a color choice.
  const [themeName, setThemeName] = useState<ThemeName>(theme ?? DEFAULT_THEME);
  const palette: ThemePalette = resolveTheme(themeName, process.env);
  // Permission mode (auto mode) — Shift+Tab cycles; bridge.mode keeps resumed sessions in sync.
  const [mode, setMode] = useState<PermissionMode>(bridge.mode);
  // Synchronous mirror of `mode`: a coalesced input chunk can cycle the mode
  // several times in one tick, and the state closure would go stale — two
  // Shift+Tabs in one chunk would both read the same mode and emit duplicate
  // notes instead of advancing default → edits → bypass.
  const modeRef = useRef<PermissionMode>(bridge.mode);
  // Config key of the active provider (provider.name is the protocol, e.g. "openai").
  const [currentKey, setCurrentKey] = useState(providerName);
  const [catalog, setCatalog] = useState(launchCatalog);
  // The open /setup panel; null when closed.
  const [setup, setSetup] = useState<SetupState | null>(null);
  const signingIn = useRef(false);
  const [items, setItems] = useState<ViewItem[]>(() => {
    const out: ViewItem[] = [
      nextItem(
        "brand",
        `${initialSession.model} · ${providerName}${persisted ? "" : " · history not saved"}\n${tildePath(cwd)}`,
      ),
    ];
    for (const note of mcpNotes) out.push(nextItem("system", note));
    return out;
  });
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [streamText, setStreamText] = useState("");
  const [interruptPending, setInterruptPending] = useState(false);
  // C3: queued image attachments — /attach validates and enqueues Anthropic
  // image blocks; the next user message carries them ahead of its text. The
  // queue is snapshot-consumed on submit, so auto-continue turns carry none.
  const [attachments, setAttachments] = useState<Anthropic.Beta.BetaImageBlockParam[]>([]);
  // C10: cached @mention hint candidates — enumerated once per mention episode
  // (git-aware, capped); keystrokes inside the episode filter this list.
  const [mentionCandidates, setMentionCandidates] = useState<string[]>([]);
  const [pending, setPending] = useState<ApprovalRequest | null>(null);
  const [pendingQuestion, setPendingQuestion] = useState<QuestionRequest | null>(null);
  const [pointer, setPointer] = useState(POINTER_START);
  const [spin, setSpin] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const pendingResolve = useRef<((ok: boolean) => void) | null>(null);
  const pendingQuestionResolve = useRef<((answer: string) => void) | null>(null);
  const openTool = useRef<ViewItem | null>(null);
  // Look-only calls wait here and are printed as one row when something else happens.
  const quietCalls = useRef<string[]>([]);
  const takeQuiet = (): ViewItem[] => {
    const calls = quietCalls.current;
    quietCalls.current = [];
    return calls.length === 0 ? [] : [{ ...nextItem("tool", ""), quiet: calls }];
  };
  const resumeList = useRef<SessionSummary[]>([]);
  const busyStart = useRef(0);
  // chat-auto-continue: the settled status of the most recent turn — null until
  // a turn has run (or when one threw) — plus the cross-turn stall detection
  // for the incomplete checklist. All three reset on a session swap (/resume,
  // /fork) so a stale status never continues a DIFFERENT conversation.
  const lastTurnStatus = useRef<TurnStatus | null>(null);
  const continueStalls = useRef(0);
  const lastContinueKey = useRef<string | null>(null);

  // Spinner + elapsed clock — runs only while a turn is in flight.
  // An approval or a question is up: the turn is waiting on the person.
  const waiting = pending !== null || pendingQuestion !== null;

  // Ring once for each new request, so it is noticed from another window.
  useEffect(() => {
    if (pending !== null || pendingQuestion !== null) process.stdout.write("\x07");
  }, [pending, pendingQuestion]);

  useEffect(() => {
    if (!busy) return;
    busyStart.current = Date.now();
    setSpin(0);
    setElapsed(0);
  }, [busy]);

  // Nothing is animated while waiting: a moving spinner reads as work in progress.
  useEffect(() => {
    if (!busy || waiting) return;
    const id = setInterval(() => {
      setSpin((s) => (s + 1) % SPINNER.length);
      setElapsed(Math.max(0, Math.floor((Date.now() - busyStart.current) / 1000)));
    }, 100);
    return () => clearInterval(id);
  }, [busy, waiting]);

  // C10: @mention hint enumeration — runs once per mention episode: the first
  // keystroke that puts an @token at the tail spawns `git ls-files` (falling
  // back to a bounded walk); later keystrokes in the same episode reuse the
  // cached list. The episode ends (and the cache is invalidated) when the
  // trailing token stops being an @token, a question takes the input, or a
  // turn starts — after a turn the workspace may have changed, so the next
  // episode re-enumerates. A stale in-flight enumeration is dropped by the
  // episode-id guard (the ref IS the cancellation check).
  const mentionEpisodeRef = useRef(0);
  useEffect(() => {
    const token = lastAtToken(value);
    if (token === null || busy || pendingQuestion !== null) {
      mentionEpisodeRef.current = 0;
      if (busy) setMentionCandidates([]);
      return;
    }
    if (mentionEpisodeRef.current !== 0) return; // inside an episode — cached list stays valid
    const episode = ++mentionEpisodeRef.current;
    void listMentionCandidates(cwd).then((candidates) => {
      if (mentionEpisodeRef.current === episode) setMentionCandidates(candidates);
    });
  }, [value, busy, pendingQuestion, cwd]);

  // The open /model picker; null when closed.
  const [picker, setPicker] = useState<{ choices: ModelChoice[]; index: number } | null>(null);
  // The open /skills picker; null when closed.
  const [skillPick, setSkillPick] = useState<{ query: string; index: number } | null>(null);
  // A chosen model that needs a server restart, awaiting yes or no.
  const [restart, setRestart] = useState<ModelChoice | null>(null);
  // The model a server is loading right now; no turns until it is up.
  const loading = useRef<string | null>(null);
  // /think's override for this run; undefined = each provider's configured effort.
  const effortRef = useRef<ReasoningEffort | undefined>(undefined);
  const [windowVersion, setWindowVersion] = useState(0);
  /** Applies a provider and window to this session and the ones made after it. */
  const useProvider = (entry: ProviderCatalogEntry, provider: Provider, contextWindow: number | undefined): void => {
    session.setProvider(provider, contextWindow);
    setWindowVersion((v) => v + 1);
    onProviderSwitch?.({ ...entry, provider, ...(contextWindow !== undefined ? { contextWindow } : {}) });
  };

  // A configured model the server no longer serves would only fail at the first
  // message, as a bare 404: say so up front.
  useEffect(() => {
    const entry = catalog.find((e) => e.name === providerName);
    const model = initialSession.model;
    void entry?.listModels?.().then(
      (served) => {
        // The server knows the model's real window; a configured one still wins.
        const window = served.find((m) => m.id === model)?.contextWindow;
        if (window !== undefined && entry?.provider !== undefined && entry.contextWindow === undefined) {
          useProvider(entry, entry.provider, window);
        }
        if (served.length === 0 || served.some((m) => m.id === model)) return;
        setItems((prev) => [
          ...prev,
          nextItem("error", `${providerName} does not serve ${model} (it has ${served.map((m) => m.id).join(", ")}) — /model to choose`),
        ]);
      },
      () => {
        setItems((prev) => [...prev, nextItem("error", `${providerName} is not reachable — /model lists what is`)]);
      },
    );
    // Once, at launch.
  }, []);

  // Install the session's approval/event seams; remove them on unmount.
  useEffect(() => {
    bridge.approval = (request) =>
      new Promise<boolean>((resolve) => {
        const quiet = takeQuiet();
        if (quiet.length > 0) setItems((prev) => [...prev, ...quiet]);
        pendingResolve.current = resolve;
        setPointer(POINTER_START);
        setPending(request);
      });
    bridge.question = (request) =>
      new Promise<string>((resolve) => {
        pendingQuestionResolve.current = resolve;
        setPendingQuestion(request);
      });
    bridge.onEvent = (event) => {
      if (event.type === "model.step") {
        setStatus("Thinking…");
        setStreamText("");
      } else if (event.type === "tool.call") {
        openTool.current = { ...nextItem("tool", event.inputSummary ?? ""), tool: event.tool, ...(event.check ? { check: true } : {}) };
        setStatus(rowLine(event.tool, event.inputSummary ?? "", 50, event.check));
      } else if (event.type === "tool.result") {
        setStatus("Working…");
        // Printed as it finishes. No open call = rejected before it started.
        const call = openTool.current;
        const row =
          call !== null
            ? { ...call, ok: event.ok, ...(event.exit !== undefined ? { exit: event.exit } : {}) }
            : event.ok
              ? null
              : { ...nextItem("tool", ""), tool: event.tool, ok: false, rejected: true };
        openTool.current = null;
        if (row === null) return;
        if (isQuiet(event.tool, event.ok)) quietCalls.current.push(event.tool);
        // The checklist is drawn live below, so its own calls are not logged.
        else if (event.tool !== "todo" || !event.ok) {
          const rows = [...takeQuiet(), row];
          setItems((prev) => [...prev, ...rows]);
        }
      }
      else if (event.type === "auto.held") {
        const what = event.verdict === "block" ? "blocked" : "asking you";
        const note = nextItem("system", `auto mode ${what}: ${truncate(event.reason, 160)}`);
        const rows = [...takeQuiet(), note];
        setItems((prev) => [...prev, ...rows]);
      }
      else if (event.type === "session.compact") {
        setStatus(
          event.mode === "clear"
            ? "clearing stale tool outputs…"
            : event.mode === "truncate"
              ? "truncating history…"
              : "compacting context…",
        );
      }
    };
    return () => {
      bridge.approval = null;
      bridge.onEvent = null;
      bridge.question = null;
    };
  }, [bridge]);

  // What "f" would save for the command being asked about.
  const families =
    pending?.tool === "run_command" ? uncoveredFamilies(permissions, pending.resource, cwd) : [];

  /**
   * Resolve the pending approval. "always" (Claude Code option 2) persists the
   * rule to .shepherd/permissions.json AND adds it to the live rule set before
   * granting — the array is shared by reference, so resumed sessions inherit it.
   * approval-categories adds the category choices "always-family" (the command's
   * first word) and "always-all" (all bash, the machine-local marker rule) —
   * same persistence semantics. A persistence failure still grants once (the
   * user explicitly allowed) but says so loudly; the rule is NOT added to the
   * live set in that case.
   */
  const resolveApproval = useCallback(
    (choice: ApprovalChoice) => {
      // C6: plan approval (exit_plan_mode) is allow/deny only — persisting an
      // "always" rule for it would let future plans auto-execute without review.
      // approval-categories: category grants are command-only too — defense in
      // depth (the key handler never offers them elsewhere); a misrouted
      // category choice denies with a note instead of granting.
      if (
        (choice === "always-family" || choice === "always-all") &&
        (pending === null || pending.tool !== "run_command")
      ) {
        setItems((prev) => [...prev, nextItem("system", "category grants apply to command approvals only — denied")]);
        pendingResolve.current?.(false);
        pendingResolve.current = null;
        setPending(null);
        return;
      }
      if (
        pending !== null &&
        pending.tool !== "exit_plan_mode" &&
        (choice === "always" || choice === "always-family" || choice === "always-all")
      ) {
        let rules: PermissionRule[];
        if (choice === "always") rules = [ruleForApproval(pending)];
        else if (choice === "always-all") rules = [ruleForAllCommands()];
        else {
          rules = uncoveredFamilies(permissions, pending.resource, cwd)
            .map((family) => ruleForFamilyApproval({ ...pending, resource: family }))
            .filter((rule) => rule !== null);
        }
        const rule = rules[0];
        if (rule === undefined) {
          // Empty/whitespace resource — the key handler never offers f then;
          // defensively allow once without a rule and say so.
          setItems((prev) => [...prev, nextItem("system", "no command family to save — allowed once")]);
        } else {
          const label =
            choice === "always-all"
              ? `${rule.action} (all commands — machine-local)`
              : choice === "always-family"
                  ? `${rule.action} ${rules.map((r) => r.resource).join(", ")} — command family`
                  : `${rule.action}${rule.resource !== undefined ? ` ${rule.resource}` : ""}`;
          try {
            let saved = false;
            for (const each of rules) {
              saved = appendPermissionRule(cwd, each) || saved;
              session.addPermissionRule(each);
            }
            setItems((prev) => [
              ...prev,
              nextItem(
                "system",
                saved
                  ? truncateEnd(`rule saved: ${label}`, 72)
                  : `rule already saved — allowed`,
              ),
            ]);
          } catch (err) {
            setItems((prev) => [
              ...prev,
              nextItem(
                "error",
                `could not save always-allow rule (${err instanceof Error ? err.message : String(err)}) — allowed once, rule NOT persisted`,
              ),
            ]);
          }
        }
      }
      // C6: approving the plan exits the TUI's own mode display state — the
      // session flips its mode in onPlanApproved when the tool executes.
      if (choice !== "deny" && pending !== null && pending.tool === "exit_plan_mode") {
        modeRef.current = "default";
        setMode("default");
        bridge.mode = "default";
        setItems((prev) => [...prev, nextItem("system", "plan approved — executing with full tools")]);
      }
      pendingResolve.current?.(choice !== "deny");
      pendingResolve.current = null;
      setPending(null);
    },
    [pending, cwd, session, permissions],
  );

  /** Resolve the pending question with the user's answer; the echo keeps the Q&A in the transcript. */
  const resolveQuestion = useCallback(
    (answer: string) => {
      const q = pendingQuestion;
      pendingQuestionResolve.current?.(answer);
      pendingQuestionResolve.current = null;
      setValue("");
      setPendingQuestion(null);
      if (q !== null) {
        setItems((prev) => [
          ...prev,
          nextItem("system", `question: ${truncate(q.question, 100)} → answered: ${truncate(answer, 100)}`),
        ]);
      }
    },
    [pendingQuestion],
  );

  // Live context usage for the rail. Streaming deltas don't touch history, so
  // keying the memo on the history length keeps per-frame renders cheap.
  const usage = useMemo(() => session.contextUsage(), [session, session.messages.length, windowVersion]);

  // C2: the session's todo checklist for the live panel — same memo pattern as
  // the rail's context usage, so no event seam is needed: /clear empties the
  // list (history length changes → memo recomputes → []), /resume swaps the
  // session (identity changes → recompute), and mid-turn todo tool updates
  // land on the next render (every event/delta re-renders).
  const todos = useMemo(() => session.getTodos(), [session, session.messages.length]);

  /**
   * One agent turn: display text (what the user typed), sent text (possibly
   * skill-wrapped). `echo=false` skips the transcript user item — the C1
   * auto-continue sends queued steering that was already echoed when it was
   * queued, so it must not echo twice.
   */
  const runTurn = useCallback(
    async (
      displayText: string,
      sendText: string,
      echo = true,
      attachmentsToSend?: readonly Anthropic.Beta.BetaImageBlockParam[],
      /** Where mentions are read from when the sent text is not what the user typed. */
      mentionSource?: string,
    ) => {
      setBusy(true);
      setStatus("Thinking…");
      setStreamText("");
      setInterruptPending(false);
      openTool.current = null;
      if (echo) {
        // The person's own turn starts a fresh stall allowance.
        continueStalls.current = 0;
        lastContinueKey.current = null;
        setItems((prev) => [...prev, nextItem("user", displayText)]);
      }
      try {
        const result = await session.send(
          sendText,
          (t) => setStreamText((prev) => prev + t),
          // Reasoning is not shown: the status line already says the model is thinking.
          undefined,
          // C3: queued image attachments ride ahead of the send text (undefined → plain string).
          attachmentsToSend,
          mentionSource,
        );
        // chat-auto-continue: record the settled status the moment it resolves —
        // before any rendering work — so the settle effect (which fires when
        // busy flips false in the finally below) always sees the fresh status.
        lastTurnStatus.current = result.status;
        const additions: ViewItem[] = takeQuiet();
        // A call that never reported a result (interrupted) is still logged.
        if (openTool.current !== null) additions.push(openTool.current);
        openTool.current = null;
        const reply = result.replyText; // compaction-immune — history indices may have shifted mid-turn
        if (reply !== "") additions.push(nextItem("assistant", reply));
        else {
          // turn-end-events: a completed turn with no reply text would render
          // nothing — surface the notice instead of silence (non-completed turns
          // keep the turn-ended line below; an interrupted empty turn stays quiet).
          const notice = emptyResponseNotice(result.status, reply);
          if (notice !== undefined) additions.push(nextItem("system", notice));
        }
        if (result.status !== "completed") {
          additions.push(
            nextItem("system", `turn ended (${result.status})${result.reason !== undefined ? `: ${result.reason}` : ""}`),
          );
        }
        if (result.unchecked !== undefined) additions.push(nextItem("system", result.unchecked));
        if (additions.length > 0) setItems((prev) => [...prev, ...additions]);
      } catch (err) {
        // Nothing was sent: the queued images stay queued.
        if (err instanceof MentionError && attachmentsToSend !== undefined) {
          setAttachments((prev) => [...attachmentsToSend, ...prev]);
        }
        // chat-auto-continue: a thrown turn never auto-continues — null status
        // is idle for decideContinuation (the error item already surfaced).
        lastTurnStatus.current = null;
        const quiet = takeQuiet();
        setItems((prev) => [
          ...prev,
          ...quiet,
          nextItem("error", `error: ${err instanceof Error ? err.message : String(err)}`),
        ]);
      } finally {
        setBusy(false);
        setStatus(null);
        setStreamText("");
        setInterruptPending(false);
      }
    },
    [session],
  );

  // chat-auto-continue: a session swap (/resume, /fork) must never continue
  // spuriously — this clears the status/stall memory BEFORE the settle effect
  // below evaluates. Declared FIRST so on the same commit (session identity
  // change) it runs before the settle effect: the settle effect then sees the
  // cleared refs (null status → idle).
  useEffect(() => {
    lastTurnStatus.current = null;
    continueStalls.current = 0;
    lastContinueKey.current = null;
  }, [session]);

  // C1 auto-continue + chat-auto-continue settle effect — ONE effect: two
  // separate effects would race on busy → false.
  // 1. Steering takes precedence — a turn settled with typed text still queued
  //    (typed during the final model call, or surviving an interrupt: the loop
  //    checks interrupt BEFORE steering, so the queue is never consumed by a
  //    turn that ends) drains and runs as today; typed intent is never
  //    silently discarded.
  // 2. Otherwise the checklist decides: a completed/guard-stop turn with
  //    incomplete items continues automatically, carrying the remaining
  //    checklist verbatim; circling on an unchanged checklist pauses with one
  //    note at the stall limit.
  // Both continuations run with echo=false (the texts were echoed when queued /
  // the prompt is harness-authored); runTurn re-sets busy synchronously, so the
  // screen never shows an idle gap between turns and this effect cannot
  // double-fire a continuation.
  useEffect(() => {
    if (busy) return;
    const remaining = session.drainSteering();
    if (remaining.length > 0) {
      const joined = remaining.join("\n\n");
      continueStalls.current = 0;
      lastContinueKey.current = null;
      // A bad @token must not lose what was typed: send it as written instead.
      let source = joined;
      try {
        expandMentions(joined, cwd);
      } catch {
        source = "";
      }
      void runTurn(joined, joined, false, undefined, source);
      return;
    }
    // Esc during the final model call settles "completed" — it still stops the loop.
    if (session.wasInterrupted) return;
    const decision = decideContinuation(
      todos,
      lastTurnStatus.current,
      continueStalls.current,
      lastContinueKey.current,
      stallLimit,
    );
    continueStalls.current = decision.stalls;
    lastContinueKey.current = decision.key;
    if (decision.action === "continue" && decision.prompt !== undefined) {
      const prompt = decision.prompt;
      setItems((prev) => [
        ...prev,
        nextItem("system", `▶ continuing — ${decision.remaining ?? 0} checklist item(s) incomplete (Esc stops)`),
      ]);
      void runTurn(prompt, prompt, false, undefined, ""); // the checklist is model-written
    } else if (decision.action === "paused" && decision.announce === true) {
      setItems((prev) => [
        ...prev,
        nextItem("system", `paused — checklist unchanged for ${decision.stalls} turns — type to continue or re-scope`),
      ]);
    }
  }, [busy, session, todos, runTurn, stallLimit, cwd]);

  const restartServer = (choice: ModelChoice): void => {
    const note = (message: string): void => setItems((prev) => [...prev, nextItem("system", message)]);
    const entry = catalog.find((e) => e.name === choice.provider);
    const declared = localModels.filter((m) => m.provider === choice.provider);
    const target = declared.find((m) => m.model === choice.model);
    if (entry?.baseUrl === undefined || target === undefined) return;
    loading.current = choice.model;
    note(`loading ${choice.model} — this can take a few minutes; you can keep reading`);
    void switchServer(entry.baseUrl, target, declared).then(
      (up) => {
        loading.current = null;
        const { restart: _done, ...loaded } = choice;
        // The latest one: /clear or /resume may have replaced the session meanwhile.
        switchRef.current({ ...loaded, ...(up.contextWindow !== undefined ? { contextWindow: up.contextWindow } : {}) });
      },
      (err: unknown) => {
        loading.current = null;
        const tail = logTail(serverLog(Number(new URL(entry.baseUrl ?? "http://localhost").port || "80")));
        setItems((prev) => [
          ...prev,
          nextItem("error", `${err instanceof Error ? err.message : String(err)}${tail !== "" ? `\n${tail}` : ""}`),
        ]);
      },
    );
  };

  const switchModel = (choice: ModelChoice): void => {
    const note = (message: string): void => setItems((prev) => [...prev, nextItem("system", message)]);
    if (loading.current !== null) {
      note(`still loading ${loading.current}`);
      return;
    }
    if (choice.restart === true) {
      setRestart(choice);
      return;
    }
    const entry = catalog.find((e) => e.name === choice.provider);
    const provider = entry?.withModel?.(choice.model, effortRef.current) ?? entry?.provider;
    if (entry === undefined || provider === undefined) {
      note(`provider "${choice.provider}" unavailable: ${entry?.note ?? "resolution failed"}`);
      return;
    }
    // The configured window describes the configured model; others use the server's.
    const configured = choice.model === entry.model ? entry.contextWindow : undefined;
    useProvider(entry, provider, configured ?? choice.contextWindow ?? entry.contextWindow);
    setCurrentKey(entry.name);
    note(`switched to ${entry.name} (${provider.model})`);
  };

  /** Save what /setup collected, then offer that provider's models. */
  const finishSetup = async (service: Service, key: string): Promise<void> => {
    const note = (kind: "system" | "error", message: string): void => setItems((prev) => [...prev, nextItem(kind, message)]);
    try {
      if (service.kind === "chatgpt") {
        if (signingIn.current) return note("system", "a sign-in is already waiting in your browser");
        signingIn.current = true;
        try {
          const { email } = await chatgptLogin({ open: (url) => openSignIn(url, (text) => note("system", text)) });
          note("system", `signed in as ${email}`);
        } finally {
          signingIn.current = false;
        }
      }
      const name = setUp(service, key);
      const next = reloadCatalog?.() ?? catalog;
      setCatalog(next);
      const entry = next.find((e) => e.name === name);
      note("system", `${service.label} is set up as "${name}"`);
      if (entry === undefined) return;
      const [group] = await askProviders([entry], localModels);
      if (group?.problem !== undefined) return note("error", `saved, but it does not answer: ${group.problem}`);
      const choices = group !== undefined ? modelChoices([group]) : [];
      if (choices.length > 0) setPicker({ choices, index: 0 });
    } catch (err) {
      note("error", err instanceof Error ? err.message : String(err));
    }
  };

  const switchRef = useRef(switchModel);
  switchRef.current = switchModel;

  const submit = useCallback(async (typed?: string) => {
    const text = (typed ?? value).trim();
    if (text === "" || busy || pending !== null) return;
    if (loading.current !== null && !text.startsWith("/")) {
      setItems((prev) => [...prev, nextItem("system", `still loading ${loading.current} — send that again when it is ready`)]);
      return;
    }
    setValue("");

    if (text === "/exit" || text === "/quit") {
      exit();
      return;
    }
    if (text === "/help") {
      setItems((prev) => [...prev, nextItem("system", HELP_TEXT)]);
      return;
    }
    if (text === "/clear") {
      session.reset();
      openTool.current = null;
      setAttachments([]); // C3: a new conversation carries no queued images
      setItems([nextItem("system", "conversation cleared")]);
      return;
    }

    // /setup — add a key or sign in, from inside the chat
    if (text === "/setup" || text.startsWith("/setup ")) {
      const [verb, what, ...rest] = text.slice("/setup".length).trim().split(/\s+/);
      const note = (message: string): void => setItems((prev) => [...prev, nextItem("system", message)]);
      if (verb === "") setSetup({ stage: "pick", index: 0 });
      else if (verb === "remove" && what !== undefined && rest.length === 0) {
        try {
          note(forget(what) ? `the saved key for ${what} is removed` : `no saved key for ${what}`);
          setCatalog(reloadCatalog?.() ?? catalog);
        } catch (err) {
          note(err instanceof Error ? err.message : String(err));
        }
      } else note("usage: /setup, or /setup remove <provider> — a key is typed into the panel, never on this line");
      return;
    }

    // /model — list what every server serves, or hot-swap
    if (text === "/model" || text.startsWith("/model ")) {
      const arg = text.slice("/model".length).trim();
      const note = (message: string): void => setItems((prev) => [...prev, nextItem("system", message)]);
      void askProviders(catalog, localModels).then((groups) => {
        if (arg === "") {
          const choices = modelChoices(groups);
          if (choices.length === 0) {
            note(modelListing(groups, { provider: currentKey, model: session.model }));
            return;
          }
          for (const g of groups) if (g.problem !== undefined) note(`${g.provider}: ${g.problem}`);
          const current = choices.findIndex((c) => c.provider === currentKey && c.model === session.model);
          setPicker({ choices, index: Math.max(0, current) });
          return;
        }
        const picked = pickModel(arg, groups);
        if ("error" in picked) {
          note(picked.error);
          return;
        }
        switchModel(picked.choice);
      });
      return;
    }

    // /think — how hard a reasoning model thinks, for this run
    if (text === "/think" || text.startsWith("/think ")) {
      const arg = text.slice("/think".length).trim();
      const note = (message: string): void => setItems((prev) => [...prev, nextItem("system", message)]);
      const entry = catalog.find((e) => e.name === currentKey);
      if (entry?.withModel === undefined) {
        note(`/think is not available for ${currentKey} — only OpenAI-compatible providers take a level`);
        return;
      }
      const effort = REASONING_EFFORTS.find((e) => e === arg);
      if (arg !== "" && arg !== "default" && effort === undefined) {
        note(`usage: /think ${REASONING_EFFORTS.join("|")}|default`);
        return;
      }
      if (arg !== "") {
        effortRef.current = effort;
        const { window } = session.contextUsage();
        useProvider(entry, entry.withModel(session.model, effort), window);
      }
      const active = effortRef.current ?? entry.reasoningEffort;
      note(`thinking: ${active ?? "the server's default"}`);
      return;
    }

    // /context — the window the meter and compaction are measured against
    if (text === "/context" || text.startsWith("/context ")) {
      const arg = text.slice("/context".length).trim();
      const note = (message: string): void => setItems((prev) => [...prev, nextItem("system", message)]);
      if (arg !== "") {
        const tokens = parseTokenCount(arg);
        const entry = catalog.find((e) => e.name === currentKey);
        if (tokens === undefined) {
          note("usage: /context <tokens>, for example /context 131072 or /context 128k");
          return;
        }
        session.setContextWindow(tokens);
        setWindowVersion((v) => v + 1);
        if (entry?.provider !== undefined) {
          const provider = entry.withModel?.(session.model, effortRef.current) ?? entry.provider;
          onProviderSwitch?.({ ...entry, provider, contextWindow: tokens });
        }
      }
      const usage = session.contextUsage();
      note(`context window: ${usage.window} tokens, ${Math.round(usage.fraction * 100)}% used`);
      return;
    }

    // /resume — list saved sessions or resume one by number/id
    if (text === "/resume" || text.startsWith("/resume ")) {
      const arg = text.slice("/resume".length).trim();
      if (arg === "") {
        const summaries = listSessions(cwd);
        if (summaries.length === 0) {
          setItems((prev) => [
            ...prev,
            nextItem("system", "no saved sessions yet — conversations persist under .shepherd/sessions/ when saving is on"),
          ]);
          return;
        }
        resumeList.current = summaries;
        const lines = summaries.map(
          (s, i) => `  ${i + 1}. ${s.sessionId} · ${s.provider}/${s.model} · ${s.messageCount} msgs · ${s.updatedAt}`,
        );
        setItems((prev) => [
          ...prev,
          nextItem("system", `saved sessions (resume with /resume <n>):\n${lines.join("\n")}`),
        ]);
        return;
      }
      const summaries = resumeList.current.length > 0 ? resumeList.current : listSessions(cwd);
      let target: SessionSummary | undefined;
      if (/^\d+$/.test(arg)) target = summaries[Number(arg) - 1];
      else target = summaries.find((s) => s.sessionId === arg);
      if (target === undefined) {
        setItems((prev) => [...prev, nextItem("system", `no saved session matching "${arg}" — /resume to list`)]);
        return;
      }
      const loaded = loadSession(cwd, target.sessionId);
      if (loaded === null) {
        setItems((prev) => [...prev, nextItem("system", `session '${target.sessionId}' could not be loaded`)]);
        return;
      }
      // C7 (R6): the resumed session rehydrates the log's reconstructed
      // checkpoints — /checkpoints and /rewind work on resumed sessions too.
      const next = makeSession({
        sessionId: loaded.sessionId,
        messages: loaded.messages,
        checkpoints: loaded.checkpoints,
        intent: loaded.intent,
      });
      setSession(next);
      setAttachments([]); // C3: the resumed history decides — the pending queue drops
      setItems((prev) => [
        ...prev,
        nextItem("system", `resumed session ${loaded.sessionId} (${loaded.messages.length} messages)`),
      ]);
      return;
    }

    // /fork — D5: branch the live conversation into a new independent session.
    // Idle-gated like /resume (submit() is busy/pending-gated) — a fork
    // mid-turn is not allowed; the conversation must be at rest to branch
    // cleanly. The history is deep-copied under a fresh id so both branches
    // diverge independently, and the parent session + its log stay untouched.
    // The fork rides the existing resumeFrom + makeSession seams; when saving
    // is on, the session.fork marker makes the fork's log self-contained
    // (resumable standalone). Composition: /resume <id> then /fork branches a
    // saved conversation.
    if (text === "/fork" || text.startsWith("/fork ")) {
      const arg = text.slice("/fork".length).trim();
      if (arg !== "") {
        setItems((prev) => [
          ...prev,
          nextItem("system", "/fork takes no arguments — it branches the current conversation into a new session"),
        ]);
        return;
      }
      if (session.messages.length === 0) {
        setItems((prev) => [...prev, nextItem("system", "nothing to fork yet — the conversation has no messages")]);
        return;
      }
      const forkId = crypto.randomUUID();
      const messages = structuredClone(session.messages);
      const intent = session.auto.intent;
      const next = makeSession({ sessionId: forkId, messages, intent });
      if (persisted) {
        try {
          appendSessionEvent(cwd, forkId, {
            type: "session.fork",
            parentId: session.sessionId,
            messages,
            intent,
            at: new Date().toISOString(),
          });
        } catch (err) {
          setItems((prev) => [
            ...prev,
            nextItem("system", `fork log write failed (${err instanceof Error ? err.message : String(err)}) — the fork is in memory only`),
          ]);
        }
      }
      setSession(next);
      setAttachments([]); // C3: the forked history decides — the pending queue drops
      setItems((prev) => [
        ...prev,
        nextItem("system", `forked session ${forkId} from ${session.sessionId} (${messages.length} messages)`),
      ]);
      return;
    }

    // /checkpoints + /rewind — C7: list the session's rewind checkpoints or
    // restore one by listing number. The listing is read FRESH at selection
    // time (no stale ref — captures only append, so numbering is stable);
    // the handler only runs when idle (submit() is busy/pending-gated).
    if (text === "/checkpoints" || text === "/rewind" || text.startsWith("/rewind ")) {
      const isRewind = text !== "/checkpoints";
      const arg = isRewind ? text.slice("/rewind".length).trim() : "";
      const list = session.checkpoints(); // fresh newest-first read
      if (!isRewind) {
        if (list.length === 0) {
          setItems((prev) => [
            ...prev,
            nextItem("system", "no checkpoints yet — a checkpoint is captured before every turn"),
          ]);
          return;
        }
        const lines = list.map((c, i) => `  ${i + 1}. ${c.preview} · ${c.at}`);
        setItems((prev) => [
          ...prev,
          nextItem("system", `checkpoints (rewind with /rewind <n>):\n${lines.join("\n")}`),
        ]);
        return;
      }
      if (arg === "" || !/^\d+$/.test(arg)) {
        setItems((prev) => [
          ...prev,
          nextItem("system", "/rewind takes a checkpoint number — /checkpoints to list"),
        ]);
        return;
      }
      const target = list[Number(arg) - 1];
      if (target === undefined) {
        setItems((prev) => [...prev, nextItem("system", `no checkpoint ${arg} — /checkpoints to list`)]);
        return;
      }
      try {
        session.rewindToCheckpoint(target.checkpointId);
        setItems((prev) => [
          ...prev,
          nextItem("system", `⟲ rewound to checkpoint ${arg} — history restored ("${target.preview}")`),
        ]);
      } catch (err) {
        setItems((prev) => [
          ...prev,
          nextItem("error", `rewind failed (${err instanceof Error ? err.message : String(err)})`),
        ]);
      }
      return;
    }

    // /cost — C8: per-model token usage + dollar estimates (ONLY from the
    // config pricing: table — the harness never invents prices). Read-only
    // display; the handler runs only when idle (submit() is busy/pending-gated).
    if (text === "/cost") {
      const lines = costReportLines(session.costUsage());
      setItems((prev) => [
        ...prev,
        nextItem("system", `cost (this session — process-local, survives /clear):\n${lines.join("\n")}`),
      ]);
      return;
    }

    // /skills — a searchable picker over every source; choosing one fills the input
    if (text === "/skills" || text.startsWith("/skills ")) {
      if (skills.length === 0) {
        setItems((prev) => [
          ...prev,
          nextItem("system", "no skills found — add markdown to .shepherd/skills/ or install Claude Code skills"),
        ]);
      } else setSkillPick({ query: text.slice("/skills".length).trim(), index: 0 });
      return;
    }

    // /remember — writable workspace memory (B4): show the store, or append a
    // dated fact to .shepherd/memory.md. Refusals (duplicate/full/too-long)
    // are rendered, never thrown — the input loop stays alive.
    if (text === "/remember" || text.startsWith("/remember ")) {
      const arg = text.slice("/remember".length).trim();
      if (arg === "") {
        const memory = loadMemory(cwd);
        setItems((prev) => [
          ...prev,
          nextItem(
            "system",
            memory === ""
              ? "no memories yet — /remember <fact> appends a dated fact to .shepherd/memory.md (injected into every session)"
              : `workspace memory (${memoryFilePath(cwd)}):\n${memory}`,
          ),
        ]);
        return;
      }
      const result = rememberFact(cwd, arg);
      setItems((prev) => [
        ...prev,
        nextItem(
          "system",
          result.status === "remembered"
            ? `remembered: "${arg}" → ${result.detail} (${result.factCount} ${result.factCount === 1 ? "fact" : "facts"}, ${result.chars}/${MEMORY_MAX_CHARS} chars)`
            : `${result.status}: ${result.detail}`,
        ),
      ]);
      return;
    }

    // /permissions — current mode + effective rules, tagged by source
    if (text === "/permissions") {
      let localRules: PermissionRule[] = [];
      let sourceNote: string;
      try {
        localRules = loadPermissionRules(cwd);
        sourceNote = `saved "always allow" rules live in ${permissionsFilePath(cwd)} (gitignored)`;
      } catch (err) {
        sourceNote = `could not read ${permissionsFilePath(cwd)}: ${err instanceof Error ? err.message : String(err)}`;
      }
      const ruleKey = (r: PermissionRule): string => `${r.action}|${r.resource ?? ""}|${r.effect}`;
      const localKeys = new Set(localRules.map(ruleKey));
      const ruleLine = (r: PermissionRule): string =>
        `  ${(localKeys.has(ruleKey(r)) ? "[local] " : "[config]").padEnd(9)}${r.effect.padEnd(6)} ${r.action}${
          r.resource !== undefined ? ` ${truncate(r.resource, 48)}` : r.local === true ? " (all commands)" : ""
        }`;
      const rulesText = permissions.length === 0 ? "  (no rules — defaults apply)" : permissions.map(ruleLine).join("\n");
      setItems((prev) => [
        ...prev,
        nextItem(
          "system",
          `permission mode: ${modeRef.current} (shift+tab or /mode cycles default → auto-edits → plan → auto → bypass)\n` +
            `auto mode classifier: ${autoModel}${session.auto.paused ? " — paused, asking you" : ""}\n` +
            (session.auto.recentBlocks.length > 0
              ? `recently blocked:\n${session.auto.recentBlocks.map((b) => `  ${truncate(b, 100)}`).join("\n")}\n`
              : "") +
            `rules (ordered, last match wins):\n${rulesText}\n${sourceNote}\n` +
            "hard rails: banned interpreter/shell wrappers are never granted; deny rules always win over asks",
        ),
      ]);
      return;
    }

    // /mode — encoding-independent alternative to Shift+Tab: cycle (no arg)
    // or set directly (default | edits | plan | auto | bypass). Some terminals'
    // Shift+Tab bytes never reach the parser as tab+shift, so this command is
    // the guaranteed way to switch modes.
    if (text === "/mode" || text.startsWith("/mode ")) {
      const arg = text.slice("/mode".length).trim();
      const named: PermissionMode | null =
        arg === "default"
          ? "default"
          : arg === "edits"
            ? "edits"
            : arg === "plan"
              ? "plan"
              : arg === "auto"
                ? "auto"
                : arg === "bypass"
                  ? "bypass"
                  : null;
      if (arg !== "" && named === null) {
        setItems((prev) => [
          ...prev,
          nextItem("system", `unknown mode "${arg}" — use /mode (cycle) or /mode default|edits|plan|auto|bypass`),
        ]);
        return;
      }
      const target = named ?? cyclePermissionMode(modeRef.current);
      modeRef.current = target;
      setMode(target);
      bridge.mode = target; // resumed sessions inherit the choice
      session.setMode(target);
      return;
    }

    // /theme (D7) — session-local color theme: status (no arg) or switch
    // (default | colorblind). Display-only — handleThemeCommand is pure; the
    // TUI applies the result. Nothing persists, and NO_COLOR wins over any
    // theme at render time (resolveTheme reads the env live).
    if (text === "/theme" || text.startsWith("/theme ")) {
      const arg = text.slice("/theme".length).trim();
      const result = handleThemeCommand(arg, themeName);
      if (result.kind === "switch") setThemeName(result.theme);
      setItems((prev) => [...prev, nextItem("system", result.note)]);
      return;
    }

    // /compact — manual compaction: preview the summary, then confirm BEFORE
    // replacing history (Claude Code SummarizePreview pattern). Anything other
    // than an explicit "apply compaction" answer discards — the safe direction.
    if (text === "/compact") {
      setBusy(true);
      setStatus("compacting context…");
      try {
        const before = session.contextUsage();
        const summary = await session.previewCompact();
        if (summary === null) {
          setItems((prev) => [...prev, nextItem("system", "nothing to compact yet — send a message or two first")]);
          return;
        }
        setItems((prev) => [...prev, nextItem("system", `compaction summary preview:\n${summary}`)]);
        const question = bridge.question;
        const answer =
          question !== null
            ? await question({
                question: "apply compaction? history is replaced by the summary above + the recent turns",
                options: ["apply compaction", "discard — keep history"],
              })
            : "(no question seam — discarding)";
        const pctOf = (fraction: number): string => `${Math.round(fraction * 100)}%`;
        if (answer === "apply compaction" && session.applyCompact(summary)) {
          const after = session.contextUsage();
          setItems((prev) => [
            ...prev,
            nextItem("system", `context compacted: ${pctOf(before.fraction)} → ${pctOf(after.fraction)}`),
          ]);
        } else {
          setItems((prev) => [...prev, nextItem("system", "history unchanged")]);
        }
      } catch (err) {
        setItems((prev) => [
          ...prev,
          nextItem("error", `compaction failed (${err instanceof Error ? err.message : String(err)}) — history unchanged`),
        ]);
      } finally {
        setBusy(false);
        setStatus(null);
      }
      return;
    }

    // /attach — queue an image for the next message (C3 multimodal). The
    // queue is snapshot-consumed on submit below; a rejected attachment is
    // never queued (honest error item instead). Mid-turn /attach text is
    // steering like every other command — the busy guard above blocks it.
    if (text === "/attach" || text.startsWith("/attach ")) {
      const arg = text.slice("/attach".length).trim();
      if (arg === "") {
        setItems((prev) => [
          ...prev,
          nextItem("system", "usage: /attach <path> — queue an image (png, jpg, jpeg, gif, webp) for your next message"),
        ]);
        return;
      }
      const { feedback, block } = evaluateAttach(arg, cwd);
      if (block === null) {
        setItems((prev) => [...prev, nextItem("error", feedback)]);
        return;
      }
      setAttachments((prev) => [...prev, block]);
      setItems((prev) => [...prev, nextItem("system", feedback)]);
      return;
    }

    // C9: MCP prompt slash commands — /mcp_<server>_<prompt> [key=value ...].
    // The rendered template rides as ONE user turn (the echoed line is what the
    // user typed, same pattern as skill invocation). Parse/invoke failures are
    // honest error items — no turn is sent on a failed render. Dispatched here
    // (before the skill fallback): server prompt names can contain characters
    // the skill regex [a-z0-9-]+ never matches, so the two can't collide.
    const firstToken = text.split(/\s+/)[0] ?? "";
    const promptCmd = mcpPrompts.find((p) => p.command === firstToken);
    if (promptCmd !== undefined) {
      const rest = text.slice(firstToken.length).trim();
      const tokens = rest === "" ? [] : rest.split(/\s+/);
      const parsed = parsePromptArgs(tokens, promptCmd.arguments);
      if (!parsed.ok) {
        setItems((prev) => [...prev, nextItem("error", parsed.error)]);
        return;
      }
      const rendered = await promptCmd.invoke(parsed.args);
      if (!rendered.ok) {
        setItems((prev) => [...prev, nextItem("error", `prompt failed: ${rendered.error}`)]);
        return;
      }
      const renderedText = renderPromptText(rendered.messages);
      if (renderedText === "") {
        setItems((prev) => [...prev, nextItem("error", `prompt '${promptCmd.command}' rendered no text — nothing sent`)]);
        return;
      }
      // C3: snapshot-consume the queue — the prompt turn rides with the queued
      // images exactly once; the auto-continue effect carries none.
      const queued = attachments;
      setAttachments([]);
      void runTurn(text, renderedText, true, queued, text); // server text stays literal
      return;
    }

    if (text.startsWith("/")) {
      // D1 + skills: /<name> args — resolveSlashInvocation prefers a custom
      // command over a same-name skill. The command turn renders its template
      // (an empty render is an honest error, nothing sent — the C9 precedent);
      // both kinds snapshot-consume the attachment queue exactly once (C3).
      const resolution = resolveSlashInvocation(text, customCommands, skills);
      if (resolution !== null) {
        if (resolution.kind === "command") {
          const rendered = renderCustomCommand(resolution.command, resolution.args);
          if (rendered === "") {
            setItems((prev) => [...prev, nextItem("error", `command '/${resolution.command.name}' rendered no text — nothing sent`)]);
            return;
          }
          // C3: snapshot-consume the queue — the command turn rides with the
          // queued images exactly once; clearing before the async turn drops
          // the indicator immediately and the auto-continue effect carries none.
          const queued = attachments;
          setAttachments([]);
          void runTurn(text, rendered, true, queued, text);
          return;
        }
        // Skill invocation (unchanged behavior): the skill message rides the turn.
        const queued = attachments;
        setAttachments([]);
        void runTurn(text, buildSkillMessage(resolution.skill, resolution.args), true, queued, text); // skill text stays literal
        return;
      }
      setItems((prev) => [...prev, nextItem("system", `unknown command "${text}" — /help for commands`)]);
      return;
    }

    // C3: snapshot-consume the queue (same pattern as the skill invocation).
    const queued = attachments;
    setAttachments([]);
    void runTurn(text, text, true, queued);
  }, [value, busy, pending, session, currentKey, catalog, skills, customCommands, cwd, permissions, makeSession, runTurn, exit, onProviderSwitch, attachments, mcpPrompts, persisted]);

  // Slash hints while typing a single-token command: built-ins + custom commands + skills, prefix-matched.
  // Never during a question — the input answers the question, not commands.
  // C1: never during a turn either — busy text is steering, not commands.
  const hints: Array<[string, string]> = [];
  if (!busy && pendingQuestion === null && value.startsWith("/") && !value.includes(" ") && value.length >= 2) {
    const word = value.toLowerCase();
    for (const [cmd, desc] of BUILTIN_HINTS) if (cmd.startsWith(word)) hints.push([cmd, desc]);
    // D1: custom commands — listed before skills (the dispatch precedence).
    for (const c of customCommands) {
      const cmd = `/${c.name}`;
      if (cmd.startsWith(word)) hints.push([cmd, truncate(c.description, 48)]);
    }
    for (const s of skills) {
      const cmd = `/${s.name}`;
      if (cmd.startsWith(word)) hints.push([cmd, truncate(s.description, 48)]);
    }
    // C9: MCP prompt commands — matched lowercased (sanitize preserves the
    // server/prompt's own capitalization, the typed prefix may not).
    for (const p of mcpPrompts) {
      if (p.command.toLowerCase().startsWith(word)) hints.push([p.command, truncate(p.description ?? "", 48)]);
    }
    if (hints.length > 6) hints.length = 6;
  }

  // C10: @mention hints — cached candidates whose path starts with the typed
  // token (case-insensitive), capped at 6. Mutually exclusive with slash hints
  // BY CONSTRUCTION: slash hints require a single-token value starting with
  // "/", which can never end with an @token. Same gates (!busy, no question).
  const mentionHints: Array<[string, string]> = [];
  if (!busy && pendingQuestion === null) {
    const token = lastAtToken(value);
    if (token !== null) {
      const prefix = token.slice(1).toLowerCase();
      for (const candidate of mentionCandidates) {
        if (candidate.toLowerCase().startsWith(prefix)) mentionHints.push([candidate, ""]);
        if (mentionHints.length >= 6) break;
      }
    }
  }
  // The hint box shows whichever set is live — caret math and Tab use the same.
  const visibleHints = hints.length > 0 ? hints : mentionHints;

  // Tab completion: the first command matching a single-token slash prefix.
  const completePrefix = (text: string): string | null => {
    if (!text.startsWith("/") || text.includes(" ") || text.length < 2) return null;
    const word = text.toLowerCase();
    for (const [cmd] of BUILTIN_HINTS) if (cmd.startsWith(word)) return `${cmd} `;
    // D1: custom commands complete before skills (the dispatch precedence).
    for (const c of customCommands) {
      const cmd = `/${c.name}`;
      if (cmd.startsWith(word)) return `${cmd} `;
    }
    for (const s of skills) {
      const cmd = `/${s.name}`;
      if (cmd.startsWith(word)) return `${cmd} `;
    }
    for (const p of mcpPrompts) {
      if (p.command.toLowerCase().startsWith(word)) return `${p.command} `;
    }
    return null;
  };

  // C10: Tab completion for mentions — replace the trailing @token with the
  // first matching candidate (keeping the `@`, so the result stays a mention).
  const completeTrailingMention = (text: string): string | null => {
    const token = lastAtToken(text);
    if (token === null) return null;
    const prefix = token.slice(1).toLowerCase();
    for (const candidate of mentionCandidates) {
      if (candidate.toLowerCase().startsWith(prefix)) return replaceTrailingToken(text, `@${candidate}`);
    }
    return null;
  };

  useInput((input, key) => {
    // Approval prompt swallows all input until decided (keys: ./approval).
    if (pending !== null) {
      const result = approvalKey(pending.tool, families, pointer, input, key);
      if (result === null) return;
      if ("choice" in result) resolveApproval(result.choice);
      else setPointer(result.pointer);
      return;
    }
    // Question prompt swallows all input until answered: a number picks an
    // option, typed text + Enter answers, esc skips. Enter on empty input does
    // nothing — an accidental return must never answer on the user's behalf.
    // Everything else is swallowed too: no tab completion, no submit mid-question.
    if (pendingQuestion !== null) {
      const opts = pendingQuestion.options;
      if (/^[1-9]$/.test(input) && opts !== undefined) {
        const picked = opts[Number(input) - 1];
        if (picked !== undefined) {
          resolveQuestion(picked);
          return;
        }
      }
      if (key.escape) {
        resolveQuestion("(skipped by the user)");
        return;
      }
      if (key.return) {
        const typed = value.trim();
        if (typed !== "") resolveQuestion(typed);
        return;
      }
      if (key.backspace || key.delete) {
        setValue((prev) => prev.slice(0, -1));
        return;
      }
      if (input !== "" && !key.ctrl && !key.meta) {
        // Coalesced chunks (fast typing, paste) can carry newlines — flatten to
        // spaces so a pasted "option2\n" answers instead of leaking the newline.
        if (/[\r\n]/.test(input)) {
          const combined = `${value} ${input.replace(/[\r\n]+/g, " ")}`.trim();
          if (combined !== "") resolveQuestion(combined);
          return;
        }
        setValue((prev) => prev + input);
        return;
      }
      return;
    }
    // /setup takes every key, so a typed API key reaches nothing but its field.
    if (setup !== null) {
      const step = setupKey(setup, input, key, SERVICES);
      if ("state" in step) setSetup(step.state);
      else {
        setSetup(null);
        void finishSetup(step.chosen, step.key);
      }
      return;
    }
    // Restarting a server cuts off whatever else is using it: only y does it.
    if (restart !== null) {
      if (input === "y" || input === "Y") {
        setRestart(null);
        restartServer(restart);
      } else if (input === "n" || input === "N" || key.escape) setRestart(null);
      return;
    }
    // The skill picker: typing filters, Enter puts the command in the input.
    if (skillPick !== null) {
      const typed = key.ctrl || key.meta || key.tab || key.return ? "" : input.replace(/[\r\n\t]+/g, "");
      const query = key.backspace || key.delete ? skillPick.query.slice(0, -1) : `${skillPick.query}${key.upArrow || key.downArrow || key.escape ? "" : typed}`;
      const matches = filterSkills(skills, query);
      const index = query === skillPick.query ? skillPick.index : 0;
      if (key.escape) setSkillPick(null);
      else if (key.return || /[\r\n]/.test(input)) {
        const chosen = matches[index];
        if (chosen !== undefined) {
          setSkillPick(null);
          setValue(`/${chosen.name} `);
        }
      } else if (key.upArrow || key.downArrow) {
        const step = key.upArrow ? -1 : 1;
        if (matches.length > 0) setSkillPick({ query, index: (index + step + matches.length) % matches.length });
      } else setSkillPick({ query, index });
      return;
    }
    // The model picker takes every key until a model is chosen or it is closed.
    if (picker !== null) {
      const { choices, index } = picker;
      const digit = /^[1-9]$/.test(input) ? Number(input) - 1 : -1;
      const chosen = key.return ? choices[index] : choices[digit];
      if (chosen !== undefined) {
        setPicker(null);
        switchModel(chosen);
      } else if (key.escape) setPicker(null);
      else if (key.upArrow || key.downArrow) {
        const step = key.upArrow ? -1 : 1;
        setPicker({ choices, index: (index + step + choices.length) % choices.length });
      }
      return;
    }
    // C1: while a turn runs the user can still steer. Esc requests an
    // interrupt at the next safe boundary (an in-flight tool finishes first);
    // typed text + Enter queues steering that the loop injects at its next
    // iteration boundary. Slash commands are NOT executed mid-turn — busy
    // text is steering — so no tab completion, no hint, no command dispatch.
    if (busy) {
      if (key.escape) {
        if (!interruptPending) {
          session.requestInterrupt();
          setInterruptPending(true);
        }
        return;
      }
      if (key.return) {
        const typed = value.trim();
        if (typed !== "") {
          session.queueSteering(typed);
          continueStalls.current = 0;
          lastContinueKey.current = null;
          setValue("");
          setItems((prev) => [...prev, nextItem("user", `${typed} (queued)`)]);
        }
        return;
      }
      if (key.backspace || key.delete) {
        setValue((prev) => prev.slice(0, -1));
        return;
      }
      if (input !== "" && !key.ctrl && !key.meta) {
        // Coalesced chunks (fast typing, paste) can carry newlines — flatten
        // to spaces so a pasted steer queues instead of leaking control
        // characters into the input.
        if (/[\r\n]/.test(input)) {
          const flat = input.replace(/[\r\n]+/g, " ").trim();
          const combined = `${value} ${flat}`.trim();
          if (combined !== "") {
            session.queueSteering(combined);
            continueStalls.current = 0;
            lastContinueKey.current = null;
            setValue("");
            setItems((prev) => [...prev, nextItem("user", `${combined} (queued)`)]);
          }
          return;
        }
        setValue((prev) => prev + input);
        return;
      }
      return;
    }
    // Shift+Tab cycles the permission mode (Claude Code style) — idle only.
    // Checked BEFORE plain tab completion: ink reports Shift+Tab as key.tab +
    // key.shift with empty input. launchChat's stdin patch normalizes the
    // non-xterm encodings ('\x1bOZ', '\x1b[9;2~') to the canonical '\x1b[Z'.
    if (key.tab && key.shift) {
      const next = cyclePermissionMode(modeRef.current);
      modeRef.current = next;
      setMode(next);
      bridge.mode = next; // resumed sessions inherit the choice
      session.setMode(next);
      return;
    }
    if (key.return) {
      void submit();
      return;
    }
    if (key.tab) {
      // Slash completion first — a single-token slash value can never end with
      // an @token, so the two completions are mutually exclusive by construction.
      if (hints.length > 0) {
        const first = hints[0];
        if (first !== undefined) setValue(`${first[0]} `);
        return;
      }
      // C10: mention completion — replace the trailing @token with the first match.
      const done = completeTrailingMention(value);
      if (done !== null) setValue(done);
      return;
    }
    if (key.backspace || key.delete) {
      setValue((prev) => prev.slice(0, -1));
      return;
    }
    if (input !== "" && !key.ctrl && !key.meta) {
      // Coalesced chunks (fast typing, paste) can carry control characters:
      // ink only names a LONE '\r'/'\t' chunk as return/tab, so embedded ones
      // would otherwise land in the input verbatim and never fire their
      // action. An embedded tab completes the slash prefix formed by
      // everything typed so far; newlines flatten to spaces and submit.
      const hasReturn = /[\r\n]/.test(input);
      const tabAt = input.indexOf("\t");
      if (tabAt !== -1) {
        const head = input.slice(0, tabAt).replace(/[\r\n]+/g, " ").trim();
        const done = completePrefix(`${value}${head}`);
        // C10: embedded tabs complete slash prefixes only — @mention completion
        // is lone-Tab (spec out-of-scope); an unmatched embedded tab stays literal.
        if (done !== null) {
          const tail = input.slice(tabAt + 1).replace(/[\r\n]+/g, " ").trim();
          const next = `${done}${tail}`;
          if (hasReturn) void submit(next.trim());
          else setValue(next);
          return;
        }
        if (!hasReturn) {
          setValue((prev) => prev + input); // no match: keep the tab as literal text
          return;
        }
        // No match but the chunk carries a newline: fall through to flatten+submit.
      }
      if (hasReturn) {
        const flat = input.replace(/[\r\n]+/g, " ").trim();
        void submit(value === "" ? flat : `${value} ${flat}`);
        return;
      }
      setValue((prev) => prev + input);
    }
  });

  // Piped stdout / unset winsize report columns 0 — match ink's own fallback
  // (getWindowSize treats 0 as "unknown") so the separator stays aligned.
  const rawCols = process.stdout.columns ?? 0;
  const cols = rawCols > 0 ? rawCols : 80;
  // Read on every render: the ledger grows during a turn and holds a few rows.
  let written = 0;
  for (const { tokens } of session.costUsage()) written += tokens.output;
  const rail = fitFooter({
    width: Math.max(0, cols - 2),
    fraction: usage.fraction,
    warnAt: CLEAR_START_FRACTION,
    mode,
    model: session.model,
  });
  const ruleLine = "─".repeat(Math.max(0, cols));

  // C1 busy-block content — computed ONCE so the caret-height math and the
  // render below use identical strings (identical wrap model, identical rows).
  const spinnerDetail = [
    ...(elapsed > 0 ? [`${String(elapsed)}s`] : []),
    ...(written > 0 ? [`↓ ${formatTokenCount(written)} tokens`] : []),
    interruptPending ? "interrupting at the next safe point" : "esc to interrupt",
  ].join(" · ");
  const spinnerLine = waiting
    ? ""
    : truncateEnd(`${SPINNER[spin] ?? "·"} ${status ?? "Working…"} (${spinnerDetail})`, Math.max(1, cols - 2));
  // Only the last few ROWS of what is streaming: the finished reply is printed whole.
  const streamTail =
    streamText === ""
      ? ""
      : tailLines(wrapAnsi(renderMarkdown(streamText.trimEnd()), Math.max(1, cols - 4), { trim: false, hard: true }), LIVE_MAX_LINES);
  const queuedCount = session.queuedSteering;
  const controlIndicator =
    queuedCount > 0 ? `${String(queuedCount)} message${queuedCount === 1 ? "" : "s"} queued — joins the running turn` : "";

  // C2: checklist panel content — computed ONCE so the caret math and the
  // render below use identical rows/widths.
  // A finished checklist has nothing left to show.
  const shownTodos = todos.some((t) => t.status !== "completed") ? todos : [];
  const todoRows = todoPanelRows(shownTodos, cols - 3);
  const todoHeader = todoPanelHeader(shownTodos, cols - 2);

  // Put the hardware cursor at the insertion point. Writing the position during
  // render makes ink's useCursor insertion effect apply it in the SAME commit,
  // so the caret tracks every keystroke — a passive effect would lag one render
  // behind and the caret would trail the text by a character. While an approval
  // waits, the input is hidden: nothing to type into, hide the cursor (ink
  // restores the shell cursor automatically on unmount). Otherwise the caret
  // accounts for everything drawn above the input: the busy block, the C2
  // checklist, the C3 attachment indicator, a pending question and the rule.
  if (pending === null && picker === null && restart === null && skillPick === null && setup === null) {
    let above = 1; // the rule over the input; hints and footer sit below it
    above += todoPanelLines(shownTodos);
    above += attachmentIndicatorLines(attachments.length); // C3: indicator rows — idle or busy
    if (pendingQuestion !== null) above += questionPanelRows(pendingQuestion, cols);
    if (busy) {
      const rows = busyBlockLines([streamTail, spinnerLine, controlIndicator], cols);
      above += rows > 0 ? rows + 1 : 0; // + its top margin
    }
    setCursorPosition(caretPosition(value, cols, 0, above));
  } else {
    setCursorPosition(undefined);
  }

  return (
    <Box flexDirection="column">
      <Static items={items}>
        {(item) => (
          <Box key={item.id} paddingX={1} marginTop={item.kind === "brand" ? 0 : item.kind === "system" ? 0 : 1}>
            {item.kind === "brand" && (
              <Box flexDirection="column" borderStyle="round" borderDimColor paddingX={1}>
                <Text>
                  ✻ <Text bold>shepherd</Text>
                  <Text dimColor> {pkg.version}</Text>
                </Text>
                <Text dimColor>{item.text}</Text>
              </Box>
            )}
            {item.kind === "user" && (
              <Box>
                <Box width={2} flexShrink={0}>
                  <Text dimColor>&gt;</Text>
                </Box>
                <Text dimColor>{item.text}</Text>
              </Box>
            )}
            {item.kind === "assistant" && (
              <Box>
                <Box width={2} flexShrink={0}>
                  <Text>⏺</Text>
                </Box>
                <Box flexShrink={1}>
                  <Text>{renderMarkdown(item.text)}</Text>
                </Box>
              </Box>
            )}
            {item.kind === "tool" && <ToolRow item={item} palette={palette} width={Math.max(1, cols - 4)} />}
            {(item.kind === "system" || item.kind === "error") && (
              <Box>
                <Box width={5} flexShrink={0}>
                  <Text dimColor>  ⎿</Text>
                </Box>
                <Box flexShrink={1}>
                  {item.kind === "system" ? (
                    <Text dimColor>{item.text}</Text>
                  ) : (
                    <Text color={palette.error}>✗ {item.text}</Text>
                  )}
                </Box>
              </Box>
            )}
          </Box>
        )}
      </Static>
      {busy && (streamTail !== "" || spinnerLine !== "" || controlIndicator !== "") && (
        <Box flexDirection="column" paddingX={1} marginTop={1}>
          {streamTail !== "" && <Text dimColor>{streamTail}</Text>}
          {spinnerLine !== "" && <Text dimColor>{spinnerLine}</Text>}
          {/* C1: queued-steering indicator. */}
          {controlIndicator !== "" && <Text dimColor>{controlIndicator}</Text>}
        </Box>
      )}
      {/* C2: live checklist — one line per row by construction. */}
      {shownTodos.length > 0 && (
        <Box flexDirection="column" paddingX={1}>
          <Text dimColor>{todoHeader}</Text>
          {todoRows.map((row, i) => (
            <Box key={i} paddingLeft={1}>
              <Text bold={row.status === "in_progress"} dimColor={row.status !== "in_progress"}>
                {row.marker}
                {row.content !== "" && ` ${row.content}`}
              </Text>
            </Box>
          ))}
        </Box>
      )}
      {/* C3: pending image attachments — one truncated line above the input. */}
      {attachments.length > 0 && (
        <Box paddingX={1}>
          <Text dimColor>{attachmentIndicator(attachments.length, cols)}</Text>
        </Box>
      )}
      {pending !== null && <ApprovalBox request={pending} index={pointer.index} families={families} palette={palette} />}
      {skillPick !== null && pending === null && (
        <SkillPicker query={skillPick.query} index={skillPick.index} skills={skills} color={palette.accent} />
      )}
      {restart !== null && pending === null && (
        <Decision color={palette.warn}>
          <Text bold>Restart {restart.provider} with {restart.model}?</Text>
          <Box marginTop={1}>
            <Text>This stops the model it is serving now, for everything using it. Loading can take a few minutes.</Text>
          </Box>
          <Box flexDirection="column" marginTop={1}>
            <Choice keys="y">Restart and switch</Choice>
            <Choice keys="n">Keep the current model</Choice>
          </Box>
        </Decision>
      )}
      {setup !== null && pending === null && <SetupPanel state={setup} />}
      {picker !== null && pending === null && (
        <Decision color={palette.accent}>
          <Text bold>Choose a model</Text>
          <Box flexDirection="column" marginTop={1}>
            {picker.choices.map((c, i) => {
              const { start, end } = pickerWindow(picker.index, picker.choices.length);
              if (i < start || i >= end) return null;
              const active = c.provider === currentKey && c.model === session.model;
              return (
                <Text key={`${c.provider}/${c.model}`} bold={i === picker.index} dimColor={i !== picker.index} wrap="truncate-end">
                  {i === picker.index ? "❯" : " "} {String(i + 1).padStart(2)}  {c.provider.padEnd(10)} {c.model}
                  {active ? "   (current)" : ""}
                  {c.restart === true ? "   (restart)" : ""}
                </Text>
              );
            })}
          </Box>
          <Box marginTop={1}>
            <Text dimColor>↑↓ to move, Enter to select, 1-9 to pick, Esc to close.</Text>
          </Box>
        </Decision>
      )}
      {pendingQuestion !== null && (
        <Decision color={palette.accent}>
          <Text bold>{pendingQuestion.question}</Text>
          {pendingQuestion.options !== undefined && pendingQuestion.options.length > 0 && (
            <Box flexDirection="column" marginTop={1}>
              {pendingQuestion.options.map((o, i) => (
                <Choice key={i} keys={String(i + 1)}>
                  {o}
                </Choice>
              ))}
            </Box>
          )}
          <Box marginTop={1}>
            <Text dimColor>{questionHint(pendingQuestion)}</Text>
          </Box>
        </Decision>
      )}
      <Box>
        <Text dimColor>{ruleLine}</Text>
      </Box>
      {/* C1: the input stays visible during a turn — Esc interrupts, typed text steers.
          It also stays visible during a question (the user types an answer). Only an
          approval prompt hides it. */}
      {pending === null && picker === null && restart === null && skillPick === null && setup === null && (
        <Box paddingX={1}>
          <Text bold>
            {PROMPT}
          </Text>
          {/* Fixed width makes the wrap point deterministic: prompt + this Box
              fills the row exactly (cols - 2), so Yoga never shrinks the prompt
              and the value wraps at the width caretPosition computes. */}
          <Box width={Math.max(1, cols - 2 - PROMPT_WIDTH)}>
            <Text>{value}</Text>
          </Box>
        </Box>
      )}
      {pending === null && picker === null && restart === null && skillPick === null && setup === null && (
        <Box>
          <Text dimColor>{ruleLine}</Text>
        </Box>
      )}
      {visibleHints.length > 0 && (
        <Box flexDirection="column" paddingX={1}>
          {visibleHints.map(([cmd, desc]) => (
            <Text key={cmd} dimColor wrap="truncate-end">
              {`  ${cmd}`.padEnd(18)} {desc}
            </Text>
          ))}
        </Box>
      )}
      {visibleHints.length === 0 && (
        <Box paddingX={1} justifyContent="space-between">
          <Text
            color={mode === "bypass" ? palette.error : mode === "plan" ? palette.highlight : mode === "edits" || mode === "auto" ? palette.warn : undefined}
            dimColor={mode === "default"}
          >
            {rail.left}
          </Text>
          <Text
            color={meterColor(usage.fraction) === "success" ? undefined : palette[meterColor(usage.fraction)]}
            dimColor={meterColor(usage.fraction) === "success"}
          >
            {rail.right}
          </Text>
        </Box>
      )}
    </Box>
  );
}

/**
 * Launch the interactive TUI. Returns the ink instance — callers await
 * `instance.waitUntilExit()` before tearing down side resources (MCP servers).
 */
export function launchChat(options: ChatLaunchOptions): Instance {
  const bridge: ChatBridge = { approval: null, onEvent: null, question: null, mode: "default" };
  // Terminals disagree on the Shift+Tab bytes — patch stdin so every encoding
  // reaches ink's parser as the canonical tab+shift sequence (see
  // normalizeShiftTab). Idempotent across repeated launches in one process.
  patchShiftTabEncoding(process.stdin);
  // /model hot-swaps update this, so resumed sessions inherit the chosen provider.
  let currentProvider = options.provider;
  let currentWindow = options.contextWindow;
  // Skills are discovered once at launch (builtin + workspace + Claude Code dirs)
  // and shared by the session (catalog + use_skill tool) and the /skills listing.
  const skills = loadSkills(options.cwd);
  // D1: custom slash commands are discovered once at launch beside skills
  // (workspace + Claude Code command dirs) — interactive-chat only; print
  // mode and the task runner never load them.
  const commands = loadCustomCommands(options.cwd);
  const makeSession = (
    resumeFrom?: {
      sessionId: string;
      messages: Anthropic.Beta.BetaMessageParam[];
      checkpoints?: readonly CheckpointEntry[];
    intent?: readonly IntentEntry[];
    },
  ): ChatSession =>
    new ChatSession({
      provider: currentProvider,
      cwd: options.cwd,
      permissions: options.permissions,
      permissionMode: bridge.mode,
      approval: async (request) => (bridge.approval !== null ? bridge.approval(request) : false),
      question: async (request) =>
        bridge.question !== null ? bridge.question(request) : "(question skipped — no interactive handler)",
      onEvent: (event) => {
        bridge.onEvent?.(event);
      },
      persist: options.persist === true,
      skills,
      ...(resumeFrom !== undefined ? { resumeFrom } : {}),
      ...(currentWindow !== undefined ? { contextWindow: currentWindow } : {}),
      ...(options.fanOutCap !== undefined ? { fanOutCap: options.fanOutCap } : {}),
      ...(options.extraTools !== undefined ? { extraTools: options.extraTools } : {}),
      ...(options.toolHooks !== undefined ? { toolHooks: options.toolHooks } : {}),
      ...(options.stopHooks !== undefined ? { stopHooks: options.stopHooks } : {}),
      ...(options.docs !== undefined ? { docs: options.docs } : {}),
      ...(options.jobs !== undefined ? { jobs: options.jobs } : {}),
      // C8: pricing reaches every session the TUI builds (fresh AND resumed
      // alike) — print mode and the task runner never pass it.
      ...(options.pricing !== undefined ? { pricing: options.pricing } : {}),
      // C11: the notifier reaches every session the TUI builds (fresh AND
      // resumed alike) — print mode and the task runner never pass it
      // (inactive by absence).
      ...(options.notify !== undefined ? { notify: options.notify } : {}),
      ...(options.autoMode !== undefined ? { autoMode: options.autoMode } : {}),
      ...(options.turnTimeoutMs !== undefined ? { turnTimeoutMs: options.turnTimeoutMs } : {}),
      ...(options.checkCommands !== undefined ? { checkCommands: options.checkCommands } : {}),
      ...(options.verify !== undefined ? { verify: options.verify } : {}),
      // C7: the interactive chat enables checkpoints for every session it
      // builds — fresh AND resumed alike (the resumed store rehydrates).
      ...(options.checkpoints === true ? { checkpoints: true } : {}),
    });
  const instance = render(
    <ChatApp
      initialSession={makeSession(options.resumeFrom)}
      makeSession={makeSession}
      bridge={bridge}
      cwd={options.cwd}
      permissions={options.permissions}
      persisted={options.persist === true}
      providerName={options.providerName}
      catalog={options.catalog ?? [{ name: options.providerName, provider: options.provider }]}
      reloadCatalog={options.reloadCatalog}
      skills={skills}
      localModels={options.localModels ?? []}
      mcpNotes={options.mcpNotes ?? []}
      mcpPrompts={options.mcpPrompts ?? []}
      customCommands={commands}
      theme={options.theme}
      stallLimit={options.stallLimit}
      {...(options.autoMode?.settings?.provider !== undefined
        ? {
            autoModel: [options.autoMode.settings.provider, options.autoMode.settings.model]
              .filter(Boolean)
              .join(" "),
          }
        : {})}
      onProviderSwitch={(entry) => {
        if (entry.provider !== undefined) {
          currentProvider = entry.provider;
          currentWindow = entry.contextWindow;
        }
      }}
    />,
  );
  return instance;
}