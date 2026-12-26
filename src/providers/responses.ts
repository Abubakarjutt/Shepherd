/**
 * OpenAI Responses API adapter at the Provider seam, used with an API key and
 * with a ChatGPT sign-in. History stays Anthropic-shaped; translation lives
 * here. Every request streams and stores nothing on the server, so reasoning
 * items travel back inside the history (as redacted_thinking blocks, which the
 * chat drops at the end of the turn).
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { Provider, ProviderStepOptions, ProviderStepResult, ProviderErrorKind } from "./types";
import { ProviderError, isOverflowMessage, retryAfterMs } from "./types";
import { DEFAULT_MAX_TOKENS } from "./openai";

const REQUEST_TIMEOUT_MS = 600_000;
const REASONING_MARK = "openai-reasoning:";
/** The ChatGPT route takes function tools only inside a namespace. */
const NAMESPACE = "shepherd";

export interface ResponsesProviderOptions {
  model: string;
  baseUrl: string;
  apiKey?: string;
  /** ChatGPT sign-in: a current token; given the refused one, a new one. */
  token?: (stale?: string) => Promise<string>;
  reasoningEffort?: string;
  fetchImpl?: typeof fetch;
}

type Item = Record<string, unknown>;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part as { text?: string }).text ?? "").join("\n");
}

/** Anthropic history → Responses input items, in order. */
export function toInput(messages: Anthropic.Beta.BetaMessageParam[], namespace?: string): Item[] {
  const input: Item[] = [];
  for (const message of messages) {
    const assistant = message.role === "assistant";
    const blocks: Anthropic.Beta.BetaContentBlockParam[] =
      typeof message.content === "string" ? [{ type: "text", text: message.content }] : (message.content ?? []);
    let parts: Item[] = [];
    const flush = (): void => {
      if (parts.length > 0) input.push({ role: message.role, content: parts });
      parts = [];
    };
    for (const block of blocks) {
      if (block.type === "text") {
        parts.push({ type: assistant ? "output_text" : "input_text", text: block.text });
      } else if (block.type === "image" && block.source.type === "base64") {
        parts.push({ type: "input_image", image_url: `data:${block.source.media_type};base64,${block.source.data}` });
      } else if (block.type === "tool_use") {
        flush();
        input.push({
          type: "function_call",
          call_id: block.id,
          name: block.name,
          arguments: typeof block.input === "string" ? block.input : JSON.stringify(block.input ?? {}),
          ...(namespace !== undefined ? { namespace } : {}),
        });
      } else if (block.type === "tool_result") {
        flush();
        input.push({ type: "function_call_output", call_id: block.tool_use_id, output: textOf(block.content) });
      } else if (block.type === "redacted_thinking" && block.data.startsWith(REASONING_MARK)) {
        flush();
        input.push(JSON.parse(block.data.slice(REASONING_MARK.length)) as Item);
      } else if (block.type !== "thinking" && block.type !== "redacted_thinking") {
        throw new ProviderError("bad-request", `responses provider: unsupported content block type "${block.type}"`);
      }
    }
    flush();
  }
  return input;
}

function toTools(tools: Anthropic.Beta.BetaTool[], namespace?: string): Item[] {
  // strict is off: these schemas have optional properties, which strict mode refuses.
  const functions = tools.map((t) => ({
    type: "function",
    name: t.name,
    description: t.description ?? "",
    parameters: t.input_schema,
    strict: false,
  }));
  return namespace !== undefined
    ? [{ type: "namespace", name: namespace, description: "Tools of the coding workspace.", tools: functions }]
    : functions;
}

/** The output items of a finished response → an assistant message. */
function toMessage(items: Item[], response: Item, model: string): Anthropic.Beta.BetaMessage {
  const content: Item[] = [];
  let refused = false;
  for (const item of items) {
    if (item["type"] === "reasoning") {
      content.push({ type: "redacted_thinking", data: REASONING_MARK + JSON.stringify(item) });
    } else if (item["type"] === "message") {
      for (const part of (item["content"] as Item[] | undefined) ?? []) {
        if (part["type"] === "refusal") refused = true;
        const text = part["text"] ?? part["refusal"];
        if (typeof text === "string" && text !== "") content.push({ type: "text", text });
      }
    } else if (item["type"] === "function_call") {
      const { call_id: id, name, arguments: raw } = item;
      if (typeof id !== "string" || typeof name !== "string") {
        throw new ProviderError("api", "responses provider: a function call without a call_id or name");
      }
      let input: unknown = raw;
      try {
        const parsed: unknown = JSON.parse(String(raw));
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) input = parsed;
      } catch {
        // left raw: the loop reports INVALID_JSON back to the model
      }
      content.push({ type: "tool_use", id, name, input });
    }
  }
  const usage = (response["usage"] ?? {}) as {
    input_tokens?: number;
    output_tokens?: number;
    input_tokens_details?: { cached_tokens?: number };
  };
  const cached = usage.input_tokens_details?.cached_tokens ?? 0;
  const incomplete = (response["incomplete_details"] as { reason?: string } | null | undefined)?.reason;
  const stop =
    incomplete === "max_output_tokens"
      ? "max_tokens"
      : incomplete !== undefined || refused
        ? "refusal"
        : content.some((b) => b["type"] === "tool_use")
          ? "tool_use"
          : "end_turn";
  return {
    id: String(response["id"] ?? `resp_${Date.now()}`),
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: {
      input_tokens: Math.max(0, (usage.input_tokens ?? 0) - cached),
      output_tokens: usage.output_tokens ?? 0,
      ...(cached > 0 ? { cache_read_input_tokens: cached } : {}),
    },
  } as unknown as Anthropic.Beta.BetaMessage;
}

function failure(code: string, message: string, status?: number, after?: string | null): ProviderError {
  const kind: ProviderErrorKind =
    status === 401 || status === 403
      ? "authentication"
      : status === 429 || /rate_limit|usage_limit|usage_unavailable|quota/.test(code)
        ? "rate-limit"
        : status === 400 || status === 422 || code === "context_length_exceeded"
          ? "bad-request"
          : status === undefined || status >= 500
            ? "api"
            : "unknown";
  const hint = code.startsWith("subscription_sharing") ? " — see chatgpt.com/settings/usage" : "";
  return new ProviderError(kind, `responses provider: ${status !== undefined ? `HTTP ${status} ` : ""}${code}: ${message}${hint}`, {
    retryable: (status ?? 0) >= 500 || /overloaded|server_error/.test(code),
    retryAfterMs: retryAfterMs(after),
    overflow: status === 413 || isOverflowMessage(`${code} ${message}`),
  });
}

export class ResponsesProvider implements Provider {
  readonly name = "openai-responses";
  readonly model: string;
  private readonly options: ResponsesProviderOptions;

  constructor(options: ResponsesProviderOptions) {
    if (options.model === "") throw new ProviderError("bad-request", "responses provider: model is required");
    this.model = options.model;
    this.options = options;
  }

  private async post(body: string, token: string | undefined, signal: AbortSignal): Promise<Response> {
    try {
      return await (this.options.fetchImpl ?? fetch)(`${this.options.baseUrl.replace(/\/+$/, "")}/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
        },
        body,
        signal,
      });
    } catch (err) {
      throw new ProviderError("connection", `responses provider: connection failed — ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  }

  async step(step: ProviderStepOptions): Promise<ProviderStepResult> {
    const { token, apiKey, reasoningEffort } = this.options;
    const subscription = token !== undefined;
    const namespace = subscription ? NAMESPACE : undefined;
    const body = JSON.stringify({
      model: this.model,
      instructions: step.system,
      input: toInput(step.messages, namespace),
      ...(step.tools.length > 0 ? { tools: toTools(step.tools, namespace) } : {}),
      ...(reasoningEffort !== undefined ? { reasoning: { effort: reasoningEffort } } : {}),
      // A ChatGPT sign-in refuses an output cap.
      ...(subscription ? {} : { max_output_tokens: DEFAULT_MAX_TOKENS }),
      store: false,
      stream: true,
    });

    let bearer = subscription ? await token() : apiKey;
    // A stream may run long; only silence ends it.
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const heard = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new DOMException("no data from the server", "TimeoutError")), REQUEST_TIMEOUT_MS);
    };
    const items: Item[] = [];
    let finished: Item | undefined;
    const take = (line: string): void => {
      if (!line.startsWith("data:")) return;
      let event: Item;
      try {
        event = JSON.parse(line.slice(5).trim()) as Item;
      } catch {
        return; // keep-alives and [DONE]
      }
      const type = event["type"];
      if (type === "response.output_text.delta") step.onDelta?.(String(event["delta"] ?? ""));
      else if (type === "response.output_item.done") items.push(event["item"] as Item);
      else if (type === "response.completed" || type === "response.incomplete") finished = event["response"] as Item;
      else if (type === "response.failed" || type === "error") {
        const error = (((event["response"] as Item | undefined)?.["error"] ?? event["error"] ?? event) as {
          code?: string;
          message?: string;
        });
        throw failure(error.code ?? "unknown_error", error.message ?? "the response failed");
      }
    };
    const decoder = new TextDecoder();
    let buffer = "";
    heard();
    try {
      const signal = step.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, step.signal]);
      let res = await this.post(body, bearer, signal);
      if (res.status === 401 && subscription) {
        bearer = await token(bearer);
        res = await this.post(body, bearer, signal);
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        let error: { code?: string; message?: string } = {};
        try {
          error = (JSON.parse(text) as { error?: typeof error }).error ?? {};
        } catch {
          // not JSON: the status and the start of the body say what there is to say
        }
        throw failure(error.code ?? "error", error.message ?? text.slice(0, 300), res.status, res.headers.get("retry-after"));
      }
      if (res.body === null) throw new ProviderError("api", "responses provider: the response has no body");

      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          heard();
          buffer += decoder.decode(chunk, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          lines.forEach(take);
        }
      } catch (err) {
        if (err instanceof ProviderError) throw err;
        throw new ProviderError("connection", `responses provider: the stream broke — ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      }
    } finally {
      clearTimeout(timer);
    }
    take(buffer + decoder.decode());
    if (finished === undefined) {
      throw new ProviderError("connection", "responses provider: the stream ended before the response was complete");
    }
    return { message: toMessage(items, finished, this.model) };
  }
}
