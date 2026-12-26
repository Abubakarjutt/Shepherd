/**
 * OpenAI-compatible provider — wire-protocol adapter at the Provider seam.
 *
 * For self-hosted / local inference servers that speak OpenAI's
 * chat/completions protocol: oMLX, vLLM, Ollama's OpenAI endpoint, LM
 * Studio, etc. The translation lives entirely at this boundary:
 *
 *   Anthropic-shaped input (system + BetaMessageParam history + BetaTool
 *   definitions)  →  OpenAI chat/completions request
 *   OpenAI response  →  synthesized Anthropic BetaMessage
 *
 * …so the agent loop (loop/step.ts), guards, history, and the AI review
 * gate consume the result unchanged — they only ever see the Provider seam.
 * The Anthropic SDK is never used here: the wire protocol is plain
 * fetch/JSON, provider-neutral by design.
 *
 * Strict-config philosophy applies: unsupported history block types,
 * malformed responses, and missing configuration fail loudly as typed
 * ProviderErrors — never silently.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { Provider, ProviderStepOptions, ProviderStepResult } from "./types";
import { ProviderError, isOverflowMessage, retryAfterMs } from "./types";
import type { ProviderErrorKind } from "./types";

/** Default output cap per step. Generous for verdict JSON / tool calls;
 *  truncation is handled by the loop's max_tokens feedback path. */
export const DEFAULT_MAX_TOKENS = 16_000;

/** Per-request timeout. Local-model generation on long diffs can be slow. */
const DEFAULT_REQUEST_TIMEOUT_MS = 600_000;

export interface OpenAICompatProviderOptions {
  /** Google's endpoint: single-type schemas, no null content, signatures echoed back. */
  dialect?: "google";
  /** Sent as `reasoning_effort`; unset leaves the server\'s default. */
  reasoningEffort?: string;
  /** Model id exactly as the server lists it (GET {baseUrl}/models) — e.g.
   *  "Qwen4-35B-A3B-oQ3e-mtp". Required: there is no universal default. */
  model: string;
  /** OpenAI-compatible base url — e.g. "http://localhost:8000/v1".
   *  "/chat/completions" is appended. */
  baseUrl: string;
  /** Explicit Bearer token. Local servers usually need no auth. */
  apiKey?: string;
  maxTokens?: number;
  requestTimeoutMs?: number;
  /** Test seam: injected fetch. The suite never makes live external calls. */
  fetchImpl?: typeof fetch;
}

// ── OpenAI wire shapes ─────────────────────────────────────────────────

interface OpenAIChatTool {
  type: "function";
  function: { name: string; description?: string; parameters?: unknown };
}

interface OpenAIToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  /** Google's thought signature: returned with a call, required back with it. */
  extra_content?: unknown;
}

interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

interface OpenAIChatRequest {
  model: string;
  messages: OpenAIMessage[];
  max_tokens: number;
  tools?: OpenAIChatTool[];
}

// ── Request translation ────────────────────────────────────────────────

/** Reasoning is carried in history as a redacted_thinking block (stripped when the
 *  turn ends) and sent back under the field the server used. */
const REASONING_MARK = "openai-reasoning-text:";
const REASONING_FIELDS = ["reasoning_content", "reasoning"] as const;
type ReasoningField = (typeof REASONING_FIELDS)[number];

const reasoningBlock = (field: ReasoningField, text: string): Record<string, unknown> => ({
  type: "redacted_thinking",
  data: REASONING_MARK + JSON.stringify({ field, text }),
});

/** tool_use input round-trip: blocks synthesized by this adapter may carry a
 *  raw (unparseable) argument string — pass it through verbatim; otherwise
 *  serialize the structured input. */
function toolArgumentsToString(input: unknown): string {
  if (typeof input === "string") return input;
  return JSON.stringify(input ?? {});
}

/** tool_result content is either a string or an array of text blocks on the
 *  Anthropic side; OpenAI tool messages carry a plain string. */
function flattenResultContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text") {
        parts.push(String((part as { text?: unknown }).text ?? ""));
      } else {
        throw new ProviderError(
          "bad-request",
          "openai provider: unsupported tool_result content — only text blocks are translated",
        );
      }
    }
    return parts.join("\n");
  }
  throw new ProviderError(
    "bad-request",
    "openai provider: tool_result content must be a string or an array of text blocks",
  );
}

const extraOf = (block: unknown): { extra_content?: unknown } => {
  const extra = (block as { extra_content?: unknown }).extra_content;
  return extra !== undefined ? { extra_content: extra } : {};
};

/** `["string","null"]` → `"string"`: Google has rejected type lists. */
function singleTypes(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(singleTypes);
  if (typeof schema !== "object" || schema === null) return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "type" && Array.isArray(value)) out[key] = value.find((t) => t !== "null") ?? "string";
    else out[key] = singleTypes(value);
  }
  const required = out["required"];
  const properties = (schema as { properties?: Record<string, unknown> }).properties;
  if (Array.isArray(required) && properties !== undefined) {
    out["required"] = required.filter((name) => !nullable(properties[String(name)]));
  }
  return out;
}

const nullable = (schema: unknown): boolean => {
  const type = (schema as { type?: unknown } | undefined)?.type;
  return Array.isArray(type) && type.includes("null");
};

/** The model could not send null there, so a nullable field it left out becomes one again. */
function restoreNulls(message: Anthropic.Beta.BetaMessage, tools: Anthropic.Beta.BetaTool[]): Anthropic.Beta.BetaMessage {
  for (const block of message.content) {
    if (block.type !== "tool_use" || typeof block.input !== "object" || block.input === null) continue;
    const schema = tools.find((t) => t.name === block.name)?.input_schema;
    const input = block.input as Record<string, unknown>;
    for (const [name, property] of Object.entries((schema?.properties ?? {}) as Record<string, unknown>)) {
      if (!(name in input) && nullable(property)) input[name] = null;
    }
  }
  return message;
}

/** Anthropic conversation history → OpenAI messages.
 *
 *  - system prompt leads as a role:"system" message
 *  - assistant text blocks → content string; tool_use blocks → tool_calls
 *  - user tool_result blocks fan out into role:"tool" messages (OpenAI has no
 *    tool_result block); user text blocks become one user message
 */
function toOpenAIMessages(
  system: string,
  messages: Anthropic.Beta.BetaMessageParam[],
  dialect?: "google",
): OpenAIMessage[] {
  const out: OpenAIMessage[] = [{ role: "system", content: system }];

  for (const msg of messages) {
    const role = msg.role === "assistant" ? "assistant" : "user";
    const content = msg.content;

    if (typeof content === "string") {
      out.push({ role, content });
      continue;
    }
    if (!Array.isArray(content)) {
      throw new ProviderError(
        "bad-request",
        "openai provider: message content must be a string or an array of content blocks",
      );
    }

    if (role === "assistant") {
      const texts: string[] = [];
      const toolCalls: OpenAIToolCall[] = [];
      const reasoning: Partial<Record<ReasoningField, string>> = {};
      for (const block of content) {
        if (block.type === "text") {
          texts.push(block.text);
        } else if (block.type === "redacted_thinking" && block.data.startsWith(REASONING_MARK)) {
          const { field, text } = JSON.parse(block.data.slice(REASONING_MARK.length)) as { field: ReasoningField; text: string };
          reasoning[field] = (reasoning[field] ?? "") + text;
        } else if (block.type === "tool_use") {
          toolCalls.push({
            id: block.id,
            type: "function",
            function: { name: block.name, arguments: toolArgumentsToString(block.input) },
            ...(dialect === "google" ? extraOf(block) : {}),
          });
        } else {
          throw new ProviderError(
            "bad-request",
            `openai provider: unsupported assistant content block type "${block.type}" — ` +
              "the OpenAI wire protocol has no equivalent (Anthropic-side thinking/image blocks)",
          );
        }
      }
      const assistantMsg: OpenAIMessage = { role: "assistant", ...reasoning };
      if (texts.length > 0) assistantMsg.content = texts.join("\n");
      if (toolCalls.length > 0) {
        if (texts.length === 0 && dialect !== "google") assistantMsg.content = null;
        assistantMsg.tool_calls = toolCalls;
      }
      out.push(assistantMsg);
    } else {
      // user turn: tool results first (they must follow the assistant's
      // tool_calls), then any text as a single user message
      const pendingText: string[] = [];
      for (const block of content) {
        if (block.type === "tool_result") {
          out.push({
            role: "tool",
            tool_call_id: block.tool_use_id,
            content: flattenResultContent(block.content),
          });
        } else if (block.type === "text") {
          pendingText.push(block.text);
        } else {
          throw new ProviderError(
            "bad-request",
            `openai provider: unsupported user content block type "${block.type}"`,
          );
        }
      }
      if (pendingText.length > 0) out.push({ role: "user", content: pendingText.join("\n") });
    }
  }

  return out;
}

/** BetaTool definitions → OpenAI function tools. `strict` / `cache_control`
 *  are Anthropic-side fields with no OpenAI equivalent and are dropped;
 *  schema enforcement stays client-side (loop/step.ts validateToolInput). */
function toOpenAITools(tools: Anthropic.Beta.BetaTool[], dialect?: "google"): OpenAIChatTool[] {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      ...(tool.description !== undefined ? { description: tool.description } : {}),
      parameters: dialect === "google" ? singleTypes(tool.input_schema) : tool.input_schema,
    },
  }));
}

// ── Response translation ───────────────────────────────────────────────

/** finish_reason → Anthropic stop_reason. Unknown values pass through so the
 *  loop's default branch raises a provider error — loud, never guessed. */
function mapFinishReason(
  finish: unknown,
  hasToolCalls: boolean,
): Anthropic.Beta.BetaMessage["stop_reason"] {
  if (typeof finish === "string") {
    switch (finish) {
      case "stop":
        return "end_turn";
      case "tool_calls":
        return hasToolCalls ? "tool_use" : "end_turn";
      case "length":
        return "max_tokens";
      case "content_filter":
        return "refusal";
      default:
        return finish as Anthropic.Beta.BetaMessage["stop_reason"];
    }
  }
  // The spec permits finish_reason null on non-streaming responses; infer
  // from the presence of tool calls.
  return hasToolCalls ? "tool_use" : "end_turn";
}

/** OpenAI chat.completion body → synthesized Anthropic BetaMessage. */
function toBetaMessage(body: unknown, requestedModel: string): Anthropic.Beta.BetaMessage {
  if (typeof body !== "object" || body === null) {
    throw new ProviderError("api", "openai provider: malformed response — expected a JSON object");
  }
  const rec = body as Record<string, unknown>;

  const choices = rec["choices"];
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new ProviderError("api", "openai provider: malformed response — choices[] is missing or empty");
  }
  const first = choices[0];
  if (typeof first !== "object" || first === null) {
    throw new ProviderError("api", "openai provider: malformed response — choices[0] is not an object");
  }
  const choice = first as Record<string, unknown>;
  const rawMessage = choice["message"];
  if (typeof rawMessage !== "object" || rawMessage === null) {
    throw new ProviderError("api", "openai provider: malformed response — choices[0].message is missing");
  }
  const message = rawMessage as Record<string, unknown>;

  const blocks: Array<Record<string, unknown>> = [];

  for (const field of REASONING_FIELDS) {
    const thought = message[field];
    if (typeof thought !== "string" || thought === "") continue;
    blocks.push(reasoningBlock(field, thought));
    break;
  }

  // text content → text blocks (null content is valid for tool-call turns)
  const rawContent = message["content"];
  if (typeof rawContent === "string" && rawContent !== "") {
    blocks.push({ type: "text", text: rawContent });
  } else if (Array.isArray(rawContent)) {
    for (const part of rawContent) {
      if (typeof part === "object" && part !== null && (part as Record<string, unknown>)["type"] === "text") {
        blocks.push({ type: "text", text: String((part as Record<string, unknown>)["text"] ?? "") });
      } else {
        throw new ProviderError(
          "api",
          "openai provider: unsupported response content part — only text is translated",
        );
      }
    }
  }

  // tool_calls → tool_use blocks
  const rawToolCalls = Array.isArray(message["tool_calls"]) ? message["tool_calls"] : [];
  for (let i = 0; i < rawToolCalls.length; i++) {
    const rawCall = rawToolCalls[i];
    if (typeof rawCall !== "object" || rawCall === null) {
      throw new ProviderError("api", `openai provider: malformed tool_call at index ${i}`);
    }
    const call = rawCall as Record<string, unknown>;
    const rawFn = call["function"];
    if (typeof rawFn !== "object" || rawFn === null) {
      throw new ProviderError("api", `openai provider: malformed tool_call at index ${i} — function object missing`);
    }
    const fn = rawFn as Record<string, unknown>;
    const id = call["id"];
    const name = fn["name"];
    if (typeof id !== "string" || id === "") {
      throw new ProviderError("api", `openai provider: tool_call at index ${i} has no id — tool results cannot be paired`);
    }
    if (typeof name !== "string" || name === "") {
      throw new ProviderError("api", `openai provider: tool_call at index ${i} has no function name`);
    }
    const rawArgs =
      typeof fn["arguments"] === "string"
        ? (fn["arguments"] as string)
        : fn["arguments"] === undefined
          ? ""
          : JSON.stringify(fn["arguments"]);

    // Parse arguments: a valid JSON object becomes structured input; anything
    // else passes through as raw text so loop/step.ts validateToolInput flags
    // INVALID_JSON and feeds the error back to the model as a tool_result —
    // the same recovery path as Anthropic eager-streaming truncated input.
    let input: unknown = rawArgs;
    try {
      const parsed: unknown = JSON.parse(rawArgs);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) input = parsed;
    } catch {
      // keep rawArgs — the INVALID_JSON path owns recovery
    }
    blocks.push({ type: "tool_use", id, name, input, ...extraOf(call) });
  }

  const hasToolCalls = blocks.some((b) => b["type"] === "tool_use");

  // usage: OpenAI token names → Anthropic token names (guards.noteUsage).
  // Cached prompt tokens map to cache_read_input_tokens and are subtracted
  // from input_tokens, so token budgets count new work rather than the full
  // re-sent context (guards.ts already excludes cache_read from usageTokens).
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens: number | undefined;
  const rawUsage = rec["usage"];
  if (typeof rawUsage === "object" && rawUsage !== null) {
    const usage = rawUsage as Record<string, unknown>;
    if (typeof usage["prompt_tokens"] === "number") inputTokens = usage["prompt_tokens"] as number;
    if (typeof usage["completion_tokens"] === "number") outputTokens = usage["completion_tokens"] as number;
    const details = usage["prompt_tokens_details"];
    if (typeof details === "object" && details !== null) {
      const cached = (details as Record<string, unknown>)["cached_tokens"];
      if (typeof cached === "number" && cached > 0) {
        cacheReadTokens = cached;
        inputTokens = Math.max(0, inputTokens - cached);
      }
    }
  }

  // The synthesized message is structurally a BetaMessage; the SDK's beta
  // block types carry extra optional/required fields (citations, signatures)
  // that this wire protocol never produces — hence the double cast.
  return {
    id: typeof rec["id"] === "string" ? (rec["id"] as string) : `msg_shepherd_${Date.now()}`,
    type: "message",
    role: "assistant",
    model: typeof rec["model"] === "string" ? (rec["model"] as string) : requestedModel,
    content: blocks,
    stop_reason: mapFinishReason(choice["finish_reason"], hasToolCalls),
    stop_sequence: null,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      ...(cacheReadTokens !== undefined ? { cache_read_input_tokens: cacheReadTokens } : {}),
    },
  } as unknown as Anthropic.Beta.BetaMessage;
}

// ── Streaming (M6): SSE accumulation ───────────────────────────────────

/** One streamed tool_call: fragments arrive split across chunks (id in the
 *  first, name/arguments dribbled in) and are reassembled per `index`. */
interface StreamToolFrag {
  id?: string;
  name?: string;
  args: string;
  extra?: unknown;
}

interface StreamAccumulator {
  text: string;
  finish: string | undefined;
  id: string | undefined;
  usageInput: number | undefined;
  usageOutput: number | undefined;
  usageCacheRead?: number;
  toolFrags: Map<number, StreamToolFrag>;
  thought?: { field: ReasoningField; text: string };
}

/**
 * One SSE line: `data:` payloads are JSON chunks; everything else (comment
 * pings, `event:`/`id:`/`retry:` fields, blank separators) is ignored.
 * Malformed data lines fail loudly — a silently-skipped chunk would corrupt
 * the synthesized message.
 */
function ingestSseLine(
  line: string,
  acc: StreamAccumulator,
  onDelta: (text: string) => void,
  onThinking?: (text: string) => void,
): void {
  const trimmed = line.trimEnd();
  if (!trimmed.startsWith("data:")) return;
  const data = trimmed.slice("data:".length).trimStart();
  if (data === "[DONE]") return;

  let obj: unknown;
  try {
    obj = JSON.parse(data);
  } catch {
    throw new ProviderError("api", `openai provider: malformed SSE data line — ${data.slice(0, 120)}`);
  }
  if (typeof obj !== "object" || obj === null) {
    throw new ProviderError("api", "openai provider: SSE chunk is not a JSON object");
  }
  const rec = obj as Record<string, unknown>;
  if (typeof rec["id"] === "string" && acc.id === undefined) acc.id = rec["id"];

  const choices = rec["choices"];
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0];
    if (typeof first === "object" && first !== null) {
      const choice = first as Record<string, unknown>;
      if (typeof choice["finish_reason"] === "string") acc.finish = choice["finish_reason"] as string;
      const delta = choice["delta"];
      if (typeof delta === "object" && delta !== null) {
        const d = delta as Record<string, unknown>;
        // Reasoning text: `reasoning_content` (Splash, vLLM) or `reasoning`
        // (Ollama): shown live, and kept for the rest of the turn.
        const field = REASONING_FIELDS.find((f) => typeof d[f] === "string" && d[f] !== "");
        if (field !== undefined) {
          const thought = d[field] as string;
          onThinking?.(thought);
          acc.thought = { field, text: (acc.thought?.text ?? "") + thought };
        }
        if (typeof d["content"] === "string" && d["content"] !== "") {
          onDelta(d["content"] as string);
          acc.text += d["content"];
        }
        const rawFragments = d["tool_calls"];
        if (Array.isArray(rawFragments)) {
          for (const rawFrag of rawFragments) {
            if (typeof rawFrag !== "object" || rawFrag === null) continue;
            const frag = rawFrag as Record<string, unknown>;
            const index = typeof frag["index"] === "number" ? (frag["index"] as number) : 0;
            let at = index;
            let slot = acc.toolFrags.get(at);
            // A new id under a used index is another call (Google omits the index).
            const id = typeof frag["id"] === "string" && frag["id"] !== "" ? frag["id"] : undefined;
            while (slot !== undefined && id !== undefined && slot.id !== undefined && slot.id !== id) slot = acc.toolFrags.get(++at);
            if (slot === undefined) {
              slot = { args: "" };
              acc.toolFrags.set(at, slot);
            }
            if (slot.id === undefined && id !== undefined) slot.id = id;
            if (frag["extra_content"] !== undefined) slot.extra = frag["extra_content"];
            const rawFn = frag["function"];
            if (typeof rawFn === "object" && rawFn !== null) {
              const fn = rawFn as Record<string, unknown>;
              if (slot.name === undefined && typeof fn["name"] === "string") slot.name = fn["name"];
              if (typeof fn["arguments"] === "string") slot.args += fn["arguments"];
            }
          }
        }
      }
    }
  }

  // Token counts: servers honoring stream_options.include_usage send one
  // final chunk with empty choices and the usage object. Cached prompt tokens
  // are captured so budgets count new work rather than the re-sent context.
  const rawUsage = rec["usage"];
  if (typeof rawUsage === "object" && rawUsage !== null) {
    const usage = rawUsage as Record<string, unknown>;
    if (typeof usage["prompt_tokens"] === "number") acc.usageInput = usage["prompt_tokens"] as number;
    if (typeof usage["completion_tokens"] === "number") acc.usageOutput = usage["completion_tokens"] as number;
    const details = usage["prompt_tokens_details"];
    if (typeof details === "object" && details !== null) {
      const cached = (details as Record<string, unknown>)["cached_tokens"];
      if (typeof cached === "number" && cached > 0) acc.usageCacheRead = cached;
    }
  }
}

/** SSE accumulation → synthesized BetaMessage. Argument parsing mirrors the
 *  non-streaming path: parseable JSON objects become structured input;
 *  anything else passes through raw so validateToolInput's INVALID_JSON
 *  recovery path owns it. */
function streamAccumulatorToBetaMessage(
  acc: StreamAccumulator,
  requestedModel: string,
  estimatedInputTokens: number,
  estimatedOutputTokens: number,
): Anthropic.Beta.BetaMessage {
  const blocks: Array<Record<string, unknown>> = [];
  if (acc.thought !== undefined) blocks.push(reasoningBlock(acc.thought.field, acc.thought.text));
  if (acc.text !== "") blocks.push({ type: "text", text: acc.text });

  const indices = [...acc.toolFrags.keys()].sort((a, b) => a - b);
  for (const index of indices) {
    const slot = acc.toolFrags.get(index);
    if (slot === undefined || slot.id === undefined || slot.name === undefined) {
      throw new ProviderError(
        "api",
        `openai provider: streaming tool_call at index ${index} is incomplete — missing id or function name`,
      );
    }
    let input: unknown = slot.args;
    try {
      const parsed: unknown = JSON.parse(slot.args);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) input = parsed;
    } catch {
      // keep raw args — the INVALID_JSON path owns recovery
    }
    blocks.push({ type: "tool_use", id: slot.id, name: slot.name, input, ...(slot.extra !== undefined ? { extra_content: slot.extra } : {}) });
  }

  const hasToolCalls = blocks.some((b) => b["type"] === "tool_use");
  // Real counts when the server sent them; otherwise a chars/4 estimate so
  // guards.noteUsage keeps working against a bounded budget. Cached prompt
  // tokens map to cache_read_input_tokens and are subtracted from input_tokens
  // (guards.ts excludes cache_read, so budgets count new work, not re-sent context).
  const cacheRead = acc.usageCacheRead;
  let inputTokens = acc.usageInput ?? estimatedInputTokens;
  const outputTokens = acc.usageOutput ?? estimatedOutputTokens;
  if (cacheRead !== undefined && cacheRead > 0) inputTokens = Math.max(0, inputTokens - cacheRead);
  return {
    id: acc.id ?? `msg_shepherd_${Date.now()}`,
    type: "message",
    role: "assistant",
    model: requestedModel,
    content: blocks,
    stop_reason: mapFinishReason(acc.finish, hasToolCalls),
    stop_sequence: null,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      ...(cacheRead !== undefined && cacheRead > 0 ? { cache_read_input_tokens: cacheRead } : {}),
    },
  } as unknown as Anthropic.Beta.BetaMessage;
}

// ── Error classification ───────────────────────────────────────────────

async function classifyHttpError(res: Response): Promise<ProviderError> {
  let detail = "";
  try {
    const text = await res.text();
    if (text !== "") {
      try {
        const parsed = JSON.parse(text) as { error?: { message?: unknown } };
        const serverMessage = parsed?.error?.message;
        detail = typeof serverMessage === "string" ? ` — ${serverMessage}` : ` — ${text.slice(0, 300)}`;
      } catch {
        detail = ` — ${text.slice(0, 300)}`;
      }
    }
  } catch {
    // body unreadable; the status alone is enough to classify
  }
  const kind: ProviderErrorKind =
    res.status === 400 || res.status === 422
      ? "bad-request"
      : res.status === 401 || res.status === 403
        ? "authentication"
        : res.status === 429
          ? "rate-limit"
          : res.status >= 500
            ? "api"
            : "unknown";
  return new ProviderError(kind, `openai provider: HTTP ${res.status}${detail}`, {
    retryable: res.status >= 500,
    retryAfterMs: retryAfterMs(res.headers.get("retry-after")),
    overflow: res.status === 413 || isOverflowMessage(detail),
  });
}

function classifyNetworkError(e: unknown, timeoutMs: number): ProviderError {
  // Duck-typed name check: Bun rejects aborted fetches with a DOMException
  // named "TimeoutError".
  const name =
    e instanceof Error
      ? e.name
      : typeof e === "object" && e !== null && "name" in e
        ? String((e as { name?: unknown }).name)
        : "";
  if (name === "TimeoutError" || name === "AbortError") {
    return new ProviderError(
      "connection",
      `openai provider: request timed out after ${timeoutMs}ms`,
      { cause: e },
    );
  }
  // Every other fetch rejection happens before any response is received —
  // DNS, connection refused, TLS, protocol. Bun throws a plain Error,
  // Node/undici a TypeError; the kind is connection-level either way (and
  // the loop re-issues connection errors up to maxConsecutiveRetries).
  const message = e instanceof Error ? e.message : String(e);
  return new ProviderError("connection", `openai provider: connection failed — ${message}`, {
    cause: e,
  });
}

/** Aborts when either does. */
const either = (own: AbortSignal, user: AbortSignal | undefined): AbortSignal =>
  user === undefined ? own : AbortSignal.any([own, user]);

/** An abort signal that fires after `ms` without `heard()`. */
function idleSignal(ms: number): { signal: AbortSignal; heard: () => void; done: () => void } {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const heard = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new DOMException("no data from the server", "TimeoutError")), ms);
  };
  heard();
  return { signal: controller.signal, heard, done: () => clearTimeout(timer) };
}

// ── Provider ───────────────────────────────────────────────────────────

export class OpenAICompatProvider implements Provider {
  readonly name = "openai";
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly maxTokens: number;
  private readonly reasoningEffort: string | undefined;
  private readonly dialect: "google" | undefined;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAICompatProviderOptions) {
    if (options.model === "") {
      throw new ProviderError("bad-request", "openai provider: model is required — set defaultModel to the id your server lists");
    }
    if (options.baseUrl === "") {
      throw new ProviderError("bad-request", "openai provider: baseUrl is required — the OpenAI-compatible server address");
    }
    this.model = options.model;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.reasoningEffort = options.reasoningEffort;
    this.dialect = options.dialect;
  }

  async step(options: ProviderStepOptions): Promise<ProviderStepResult> {
    // M6: live display routing — a caller that wants deltas gets SSE; everyone
    // else keeps the plain request (identical results either way).
    if (options.onDelta !== undefined) return this.stepStreaming(options);
    return this.stepPlain(options);
  }

  /** Shared POST: one chat/completions request, streaming params optional. */
  private async post(options: ProviderStepOptions, streaming: boolean, signal?: AbortSignal): Promise<Response> {
    const request: Record<string, unknown> = {
      model: this.model,
      messages: toOpenAIMessages(options.system, options.messages, this.dialect),
      max_tokens: this.maxTokens,
      ...(this.reasoningEffort !== undefined ? { reasoning_effort: this.reasoningEffort } : {}),
      ...(options.tools.length > 0 ? { tools: toOpenAITools(options.tools, this.dialect) } : {}),
      ...(streaming ? { stream: true, stream_options: { include_usage: true } } : {}),
    };

    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey !== undefined) headers["authorization"] = `Bearer ${this.apiKey}`;

    try {
      return await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(request),
        signal: either(signal ?? AbortSignal.timeout(this.requestTimeoutMs), options.signal),
      });
    } catch (e) {
      throw classifyNetworkError(e, this.requestTimeoutMs);
    }
  }

  private async stepPlain(options: ProviderStepOptions): Promise<ProviderStepResult> {
    const res = await this.post(options, false);
    if (!res.ok) throw await classifyHttpError(res);

    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new ProviderError("api", "openai provider: response body is not valid JSON");
    }

    return { message: restoreNulls(toBetaMessage(body, this.model), options.tools) };
  }

  /**
   * SSE streaming path. Servers that reject the streaming params (400/422 —
   * some OpenAI-compatible servers don't implement stream_options) fall back
   * to one plain non-streaming request: deltas are best-effort display,
   * correctness of the final message is not.
   */
  private async stepStreaming(options: ProviderStepOptions): Promise<ProviderStepResult> {
    const onDelta = options.onDelta;
    if (onDelta === undefined) {
      throw new ProviderError("api", "openai provider: internal error — stepStreaming called without onDelta");
    }
    // A stream may run long; only silence ends it.
    const idle = idleSignal(this.requestTimeoutMs);
    let res: Response;
    try {
      res = await this.post(options, true, idle.signal);
    } catch (err) {
      idle.done();
      throw err;
    }
    if (!res.ok) {
      idle.done();
      if (res.status === 400 || res.status === 422) return this.stepPlain(options);
      throw await classifyHttpError(res);
    }
    if (res.body === null) {
      idle.done();
      throw new ProviderError("api", "openai provider: streaming response has no body");
    }

    const acc: StreamAccumulator = {
      text: "",
      finish: undefined,
      id: undefined,
      usageInput: undefined,
      usageOutput: undefined,
      toolFrags: new Map(),
    };
    const decoder = new TextDecoder();
    let buffer = "";
    // NDJSON-style SSE: split on newlines, keep the partial tail for the next
    // chunk (a single `data:` line can straddle any chunk boundary).
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        idle.heard();
        buffer += decoder.decode(chunk, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          ingestSseLine(buffer.slice(0, newline), acc, onDelta, options.onThinking);
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
        }
      }
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      throw classifyNetworkError(e, this.requestTimeoutMs);
    } finally {
      idle.done();
    }
    buffer += decoder.decode();
    if (buffer.trimEnd() !== "") ingestSseLine(buffer, acc, onDelta, options.onThinking); // final line without trailing newline

    // Fallback usage estimate when the server sent no token counts (~4 chars/token).
    const estimatedInput = Math.ceil(JSON.stringify(toOpenAIMessages(options.system, options.messages)).length / 4);
    let argsChars = 0;
    for (const slot of acc.toolFrags.values()) argsChars += slot.args.length;
    const estimatedOutput = Math.ceil((acc.text.length + argsChars) / 4);

    const message = streamAccumulatorToBetaMessage(acc, this.model, estimatedInput, estimatedOutput);
    return { message: restoreNulls(message, options.tools) };
  }
}