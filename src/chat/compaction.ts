/**
 * Auto-compaction engine (researched blueprint — Anthropic context-management
 * cookbook, Codex compact.rs, OpenCode session/compaction.ts, Crush internal/
 * compaction/*.go, Microsoft Agent Framework compaction strategies):
 *
 *  - STAGED PIPELINE: stale tool outputs are CLEARED first (free, lossless for
 *    re-fetchable output — the Anthropic cookbook reclaims most of the window
 *    with zero inference), and only history still past the summarization
 *    threshold gets an LLM summary. Clearing batches into ONE pass so the
 *    prompt-cache prefix stays stable afterwards (cache-aware scheduling).
 *  - VERBATIM TAIL: the recent turns survive compaction untouched — cuts only
 *    at atomic group boundaries (a tool_result never gets cut away from the
 *    assistant tool_use that produced it), never orphaning tool pairs.
 *  - SUMMARY FIDELITY: structured handoff sections (Objective / Work State /
 *    Files & Changes / Technical Context / Next Steps / Important Context),
 *    constraints quoted verbatim, rejected approaches with reasons, exact
 *    identifiers — the "goal drift is the most insidious failure mode"
 *    defense (LangChain Deep Agents).
 *  - FALLBACK LADDER: if the summarizer fails, the transcript is shortened in
 *    levels (clipped tool outputs → removed outputs → text-only dialogue) and
 *    retried; the backstop is a no-LLM truncation that drops the oldest
 *    groups — never "continue with the full history" (that was a failure
 *    storm: the next send re-triggered compaction on the same oversized
 *    history).
 *  - MEASURED TOKENS: the provider-reported prompt size (input + cache tokens)
 *    drives the thresholds and the TUI meter; chars/4 estimates only fill the
 *    gaps between measurements (OpenCode hybrid).
 */

import type Anthropic from "@anthropic-ai/sdk";
import { IMAGE_TOKEN_ESTIMATE } from "./images";

type Message = Anthropic.Beta.BetaMessageParam;
type ContentBlock = Anthropic.Beta.BetaContentBlockParam;

/** Anthropic image content block — the C3 token-accounting seam (spec R4). */
export function isImageBlock(block: unknown): boolean {
  return typeof block === "object" && block !== null && (block as { type?: unknown }).type === "image";
}

/**
 * Rough token estimate: ~4 characters per token over the JSON-serialized
 * history. C3 multimodal (spec R4): image blocks are EXCLUDED from character
 * accounting and charged the fixed IMAGE_TOKEN_ESTIMATE instead — base64
 * payload length says nothing about visual-token cost (Anthropic charges by
 * resolution tier), and charging it would spike the context meter and
 * spuriously trip compaction thresholds. Messages WITHOUT image blocks keep
 * the exact JSON.stringify fast path (existing tests pin that value); each
 * image adds exactly IMAGE_TOKEN_ESTIMATE × 4 chars — divisible by 4 — so the
 * ceil lands on an exact K × constant delta regardless of payload size.
 */
export function estimateTokens(messages: Message[]): number {
  let chars = 0;
  let images = 0;
  for (const m of messages) {
    const content = m.content;
    if (typeof content === "string" || !Array.isArray(content) || !content.some(isImageBlock)) {
      chars += JSON.stringify(m).length;
      continue;
    }
    images += content.filter(isImageBlock).length;
    const rest = content.filter((b) => !isImageBlock(b));
    chars += JSON.stringify({ role: m.role, content: rest }).length;
  }
  return Math.ceil((chars + images * IMAGE_TOKEN_ESTIMATE * 4) / 4);
}

/** thinking / redacted_thinking blocks — stripped from summarizer transcripts. */
export function isThinkingBlock(block: unknown): boolean {
  if (typeof block !== "object" || block === null) return false;
  const type = (block as { type?: unknown }).type;
  return type === "thinking" || type === "redacted_thinking";
}

/** Anthropic's own reasoning, which it checks against the history; other servers' is kept under an "openai" mark. */
export function isSignedThinking(block: unknown): boolean {
  if (!isThinkingBlock(block)) return false;
  const data = (block as { data?: unknown }).data;
  return !(typeof data === "string" && data.startsWith("openai"));
}

/** `message` without the blocks `drop` matches; null when an assistant turn would be left empty. */
export function withoutThinking(message: Message, drop: (block: unknown) => boolean = isThinkingBlock): Message | null {
  const { content } = message;
  if (message.role !== "assistant" || !Array.isArray(content) || !content.some(drop)) return message;
  const kept = content.filter((b) => !drop(b));
  // The API rejects an empty assistant message.
  return kept.length > 0 ? { ...message, content: kept } : null;
}

/** Plain-text view of a message content (string, or joined text blocks). */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "object" && block !== null) {
      const b = block as { type?: unknown; text?: unknown };
      if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : JSON.stringify(content);
}

// ── Structured handoff prompt ──────────────────────────────────────────

/**
 * The summarizer prompt — a CONTEXT CHECKPOINT handoff (Codex), with the
 * structured sections from OpenCode/Crush and the verbatim rules that keep
 * goal drift down. The resuming model sees this summary PLUS the verbatim
 * recent tail; everything older is replaced.
 */
export const SUMMARY_PROMPT = [
  "You are performing a CONTEXT CHECKPOINT COMPACTION for a coding assistant.",
  "Write a handoff summary: another model will resume the task reading ONLY your summary,",
  "followed by the recent turns kept verbatim below it. Everything older is replaced.",
  "",
  "Structure the summary with exactly these sections:",
  "",
  "## Objective",
  "The user's current goal. Quote their requests, constraints, and preferences VERBATIM — exact wording — and carry any unanswered request forward.",
  "",
  "## Work State",
  "What is completed, active, and blocked. Report only what actually happened — never guess that a step succeeded.",
  "",
  "## Files & Changes",
  "Exact file paths, symbols, identifiers, and line numbers touched or read, and what changed in each.",
  "",
  "## Technical Context",
  "Decisions made and WHY; approaches tried and rejected with the reason each was dropped;",
  "commands that worked AND failed, with exact error strings.",
  "",
  "## Next Steps",
  'Ordered, concrete next actions naming files, paths, and commands (e.g. "add JWT middleware to src/auth.ts:15")',
  '— not vague goals ("implement authentication").',
  "",
  "## Important Context",
  "Everything else the resuming model needs: environment facts, constraints that must not change,",
  "values quoted rather than paraphrased.",
  "",
  "Rules:",
  "- Keep names, paths, commands, error strings, and identifiers VERBATIM — one verbatim string is worth a paragraph.",
  "- Assume everything above your summary is about to be deleted except the verbatim turns that follow.",
  "- Do not mention the summary process itself.",
  "- Output only the summary — no preamble, no questions.",
].join("\n");

// ── Thresholds ─────────────────────────────────────────────────────────

/** Clearing pass start (Crush PruneStartRatio): reclaim tool outputs before paying for a summary. */
export const CLEAR_START_FRACTION = 0.7;

/**
 * A pass must free this share of the window to be worth running: every pass
 * rewrites earlier history, so the server rereads it from there on.
 */
export const CLEAR_MIN_FRACTION = 0.15;

/** Full compaction threshold (unchanged from the original session behavior). */
export const SUMMARIZE_THRESHOLD_FRACTION = 0.85;

/** Verbatim tail target (tokens) — Codex 20k, OpenCode 15k, Crush 20k. */
export const TAIL_TOKEN_BUDGET = 20_000;

/** The tail never exceeds this fraction of the transcript (Crush TailWindowRatio cap). */
export const TAIL_MAX_FRACTION = 0.5;

/** Absolute floor for the tail cap so tiny histories still get a sensible cut. */
const TAIL_CAP_FLOOR = 4_096;

/** Most-recent tool_result blocks kept verbatim when clearing (Anthropic cookbook default). */
export const KEEP_RECENT_TOOL_RESULTS = 3;

/** Recent results stay while they fit this share of the window, up to the cap. */
export const KEEP_RESULTS_FRACTION = 0.15;
export const KEEP_RESULTS_MAX_TOKENS = 20_000;
export const keepResultTokens = (contextWindow: number): number =>
  Math.min(KEEP_RESULTS_MAX_TOKENS, Math.floor(contextWindow * KEEP_RESULTS_FRACTION));

/**
 * Tools whose results are never cleared: question (the user's own answers) and
 * task (expensive subagent reports). Everything else is re-fetchable output.
 */
export const PROTECTED_TOOLS: ReadonlySet<string> = new Set(["question", "task"]);

/** Summarizer-ladder clip size for oversized tool outputs (OpenCode TRANSCRIPT_LEVELS). */
export const CLIP_CHARS = 2_000;

/** Error-output preview kept when clearing (Crush: errors keep a short preview). */
export const ERROR_PREVIEW_CHARS = 200;

/** Placeholder written into cleared tool results (Anthropic cookbook wording). */
export const CLEAR_PLACEHOLDER = "[cleared to save context]";

/** Placeholder written into removed tool results at ladder level 2. */
export const REMOVED_PLACEHOLDER = "[tool output removed to save context]";

// ── Atomic groups + verbatim tail ──────────────────────────────────────

/** True when the message carries tool_result blocks (it belongs to its assistant turn). */
function carriesToolResults(m: Message): boolean {
  if (typeof m.content === "string" || !Array.isArray(m.content)) return false;
  return m.content.some(
    (b) => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "tool_result",
  );
}

/**
 * Group boundary indices. A user message carrying tool_result blocks is bound
 * to the assistant message before it (the tool_use that produced them) — the
 * boundary sits at the assistant, so a cut can never orphan a tool call from
 * its results (Microsoft Agent Framework atomic message groups).
 */
export function groupStarts(messages: Message[]): number[] {
  const starts: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m === undefined) continue;
    if (m.role === "user" && carriesToolResults(m) && i > 0 && messages[i - 1]?.role === "assistant") {
      continue; // boundary is at the assistant message (i - 1)
    }
    starts.push(i);
  }
  return starts;
}

export interface TailSelection {
  /** Index where the verbatim tail starts; messages before it are summarized/dropped. */
  cutIndex: number;
  /** The tail messages (kept verbatim). */
  tail: Message[];
  /** Estimated tokens of the tail. */
  tailTokens: number;
}

/**
 * Select the verbatim tail: the largest suffix of atomic groups whose estimate
 * fits the budget (capped at half the transcript). Cuts only land on group
 * boundaries, so tool pairs stay intact. The last group is always kept even
 * if oversized — the latest user message must survive.
 */
export function selectTail(
  messages: Message[],
  budgetTokens: number = TAIL_TOKEN_BUDGET,
  maxFraction: number = TAIL_MAX_FRACTION,
): TailSelection {
  const starts = groupStarts(messages);
  if (starts.length === 0) return { cutIndex: messages.length, tail: [], tailTokens: 0 };
  const total = estimateTokens(messages);
  const cap = Math.max(TAIL_CAP_FLOOR, Math.floor(total * maxFraction));
  const effective = Math.min(budgetTokens, cap);
  let idx = starts.length - 1;
  let lastStart = starts[idx];
  if (lastStart === undefined) return { cutIndex: messages.length, tail: [], tailTokens: 0 };
  let acc = estimateTokens(messages.slice(lastStart));
  while (idx > 0) {
    const prevStart = starts[idx - 1];
    if (prevStart === undefined) break;
    const prevTokens = estimateTokens(messages.slice(prevStart, lastStart));
    if (acc + prevTokens > effective) break;
    acc += prevTokens;
    idx--;
    lastStart = prevStart;
  }
  return { cutIndex: lastStart, tail: messages.slice(lastStart), tailTokens: acc };
}

// ── Clearing pass (stage 1 — free, cache-aware) ───────────────────────

interface ResultLocation {
  msg: number;
  block: number;
  name: string;
  isError: boolean;
}

/**
 * Replace stale tool_result contents with placeholders, in place. Keeps the
 * most recent `keepRecent` results verbatim, skips PROTECTED_TOOLS (question /
 * task), keeps a short preview for errored outputs, and never re-clears an
 * existing placeholder (idempotent). tool_use blocks are untouched — the
 * model still sees call names and inputs. Returns the number of results
 * actually cleared (0 = nothing changed, safe to skip the event).
 */
export function clearStaleToolResults(
  messages: Message[],
  opts: { keepRecent?: number; keepTokens?: number; protectedTools?: ReadonlySet<string> } = {},
): number {
  const keepRecent = opts.keepRecent ?? KEEP_RECENT_TOOL_RESULTS;
  const protectedTools = opts.protectedTools ?? PROTECTED_TOOLS;

  // tool_use_id → tool name (results don't carry names).
  const names = new Map<string, string>();
  for (const m of messages) {
    if (m.role !== "assistant" || typeof m.content === "string") continue;
    for (const block of m.content) {
      if (typeof block !== "object" || block === null) continue;
      const b = block as { type?: unknown; id?: unknown; name?: unknown };
      if (b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
        names.set(b.id, b.name);
      }
    }
  }

  // Collect tool_result locations, newest first (messages reversed, blocks reversed).
  const locations: ResultLocation[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m === undefined || m.role !== "user" || typeof m.content === "string" || !Array.isArray(m.content)) continue;
    for (let j = m.content.length - 1; j >= 0; j--) {
      const block = m.content[j];
      if (typeof block !== "object" || block === null) continue;
      const b = block as { type?: unknown; tool_use_id?: unknown; is_error?: unknown };
      if (b.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
      locations.push({ msg: i, block: j, name: names.get(b.tool_use_id) ?? "", isError: b.is_error === true });
    }
  }

  let cleared = 0;
  let kept = 0; // estimated tokens of the results seen so far, newest first
  for (let k = 0; k < locations.length; k++) {
    const loc = locations[k];
    if (loc === undefined) continue;
    if (protectedTools.has(loc.name)) continue;
    const m = messages[loc.msg];
    if (m === undefined || typeof m.content === "string" || !Array.isArray(m.content)) continue;
    const block = m.content[loc.block];
    if (typeof block !== "object" || block === null) continue;
    const b = block as { type?: unknown; content?: unknown };
    if (b.type !== "tool_result") continue;
    kept += Math.ceil(contentText(b.content).length / 4);
    if (k < keepRecent || kept <= (opts.keepTokens ?? 0)) continue;
    // Idempotent: never re-clear an existing placeholder.
    if (typeof b.content === "string" && b.content.startsWith("[cleared")) continue;
    if (typeof b.content === "string" && b.content.startsWith("[tool output pruned")) continue;
    if (loc.isError) {
      const raw = contentText(b.content);
      const preview = raw.length > ERROR_PREVIEW_CHARS ? `${raw.slice(0, ERROR_PREVIEW_CHARS)}…` : raw;
      (block as { content?: unknown }).content = `[tool output pruned — error preview: ${preview}]`;
    } else {
      (block as { content?: unknown }).content = CLEAR_PLACEHOLDER;
    }
    cleared++;
  }
  return cleared;
}

/** Tokens a clearing pass would free now; the history is left as it is. */
export function reclaimableTokens(messages: Message[], keepTokens = 0): number {
  const copy = structuredClone(messages);
  return clearStaleToolResults(copy, { keepTokens }) === 0 ? 0 : estimateTokens(messages) - estimateTokens(copy);
}

// ── Summarizer transcript ladder ───────────────────────────────────────

/** Copy with thinking/redacted_thinking blocks stripped (summarizer input only). */
export function stripThinkingBlocks(messages: Message[]): Message[] {
  return messages.map((m) => {
    if (m.role !== "assistant" || typeof m.content === "string" || !Array.isArray(m.content)) return m;
    if (!m.content.some(isThinkingBlock)) return m;
    const filtered = m.content.filter((b) => !isThinkingBlock(b));
    return { role: m.role, content: filtered.length > 0 ? filtered : "" };
  });
}

/** Collapse consecutive same-role messages (join their text) — valid summarizer input. */
export function mergeTranscript(messages: Message[]): Message[] {
  const out: Message[] = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    if (last !== undefined && last.role === m.role) {
      const joined = `${contentText(last.content)}\n\n${contentText(m.content)}`.trim();
      out[out.length - 1] = { role: m.role, content: joined };
    } else {
      out.push(m);
    }
  }
  return out;
}

/** Head+tail clip — the shared shape for capping oversized text: keep the first
 * `headChars` and last `tailChars` characters, replace the middle with the
 * caller's marker (which receives the omitted count). Callers keep their own
 * thresholds; the transcript clip (below) and the retro digest share this shape
 * so the two truncation markers can never drift apart structurally. */
export function clipHeadTail(text: string, headChars: number, tailChars: number, marker: (omittedChars: number) => string): string {
  const omitted = text.length - headChars - tailChars;
  const tail = tailChars > 0 ? text.slice(-tailChars) : "";
  return `${text.slice(0, headChars)}\n${marker(omitted)}\n${tail}`;
}

/** Ladder level 1: clip oversized tool outputs to head+tail (OpenCode clips). */
export function clipToolOutputs(messages: Message[], clipChars: number = CLIP_CHARS): Message[] {
  return messages.map((m) => {
    if (m.role !== "user" || typeof m.content === "string" || !Array.isArray(m.content)) return m;
    let changed = false;
    const content: ContentBlock[] = m.content.map((block) => {
      if (typeof block !== "object" || block === null || (block as { type?: unknown }).type !== "tool_result") {
        return block;
      }
      const b = block as { tool_use_id?: unknown; content?: unknown; is_error?: unknown };
      const text = contentText(b.content);
      if (text.length <= clipChars || typeof b.tool_use_id !== "string") return block;
      changed = true;
      const clipped = clipHeadTail(text, clipChars, clipChars, (n) => `…[clipped ${n} chars]…`);
      return {
        tool_use_id: b.tool_use_id,
        type: "tool_result",
        ...(b.is_error === true ? { is_error: true } : {}),
        content: clipped,
      };
    });
    return changed ? { role: m.role, content } : m;
  });
}

/** Ladder level 2: remove tool outputs entirely; keep the calls visible. */
export function removeToolOutputs(messages: Message[]): Message[] {
  return messages.map((m) => {
    if (m.role !== "user" || typeof m.content === "string" || !Array.isArray(m.content)) return m;
    let changed = false;
    const content: ContentBlock[] = m.content.map((block) => {
      if (typeof block !== "object" || block === null || (block as { type?: unknown }).type !== "tool_result") {
        return block;
      }
      const b = block as { tool_use_id?: unknown; is_error?: unknown };
      if (typeof b.tool_use_id !== "string") return block;
      changed = true;
      return {
        tool_use_id: b.tool_use_id,
        type: "tool_result",
        ...(b.is_error === true ? { is_error: true } : {}),
        content: REMOVED_PLACEHOLDER,
      };
    });
    return changed ? { role: m.role, content } : m;
  });
}

/** Ladder level 3 (final): text-only dialogue — drop ALL tool blocks, both sides. */
export function textOnlyTranscript(messages: Message[]): Message[] {
  const out: Message[] = [];
  for (const m of messages) {
    if (typeof m.content === "string") {
      if (m.content.trim() !== "") out.push({ role: m.role, content: m.content });
      continue;
    }
    if (!Array.isArray(m.content)) continue;
    // Only string-text blocks count; a message with none leaves the dialogue
    // entirely (contentText's JSON fallback would otherwise leak "[]" into it).
    const textBlocks = m.content.filter(
      (b) =>
        typeof b === "object" &&
        b !== null &&
        (b as { type?: unknown }).type === "text" &&
        typeof (b as { text?: unknown }).text === "string",
    );
    if (textBlocks.length === 0) continue;
    const text = contentText(textBlocks);
    if (text.trim() !== "") out.push({ role: m.role, content: text });
  }
  return out;
}

// ── Replacement building ───────────────────────────────────────────────

/**
 * Build the post-compaction history: a user message carrying `headText`
 * (summary or truncation note), followed by the verbatim tail. When the tail
 * starts with a user message, head and tail merge into one message so roles
 * keep alternating (a leading assistant tail needs no merge).
 */
export function buildReplacement(headText: string, tail: Message[]): Message[] {
  const out: Message[] = [{ role: "user", content: headText }];
  for (const m of tail) {
    const last = out[out.length - 1];
    if (last !== undefined && last.role === "user" && m.role === "user") {
      out[out.length - 1] = { role: "user", content: mergeUserContent(last.content, m.content) };
    } else {
      out.push(m);
    }
  }
  return out;
}

function mergeUserContent(a: string | ContentBlock[], b: string | ContentBlock[]): string | ContentBlock[] {
  if (typeof a === "string" && typeof b === "string") return `${a}\n\n${b}`;
  const toBlocks = (v: string | ContentBlock[]): ContentBlock[] =>
    typeof v === "string" ? [{ type: "text", text: v }] : v;
  return [...toBlocks(a), ...toBlocks(b)];
}

/** Truncation backstop note (no LLM): the oldest history was dropped to fit. */
export function buildTruncationNote(droppedCount: number, pointer: string | undefined): string {
  const where = pointer !== undefined ? ` — the full transcript remains in ${pointer}` : "";
  return `[Oldest history dropped: ${droppedCount} messages removed to fit the context window${where}. Continue the task from the turns below.]`;
}