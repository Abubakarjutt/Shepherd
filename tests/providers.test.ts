/**
 * Provider seam tests — Anthropic request shape, error classification, and
 * config resolution. All client calls go through MockStreamClient; no live
 * API requests are made (resolveProvider only constructs a client).
 */

import { test, expect, afterEach } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import { AnthropicProvider, DEFAULT_MODEL } from "../src/providers/anthropic";
import { ProviderResolutionError, resolveProvider } from "../src/providers";
import { ProviderError } from "../src/providers/types";
import type { ProviderErrorKind } from "../src/providers/types";
import { defaultConfig, validateConfig } from "../src/config";
import { MockStreamClient, mockMessage } from "./mockProvider";

const TEST_KEY_ENV = "SHEPHERD_TEST_API_KEY";
const savedAnthropicKey = process.env["ANTHROPIC_API_KEY"];

afterEach(() => {
  if (savedAnthropicKey === undefined) delete process.env["ANTHROPIC_API_KEY"];
  else process.env["ANTHROPIC_API_KEY"] = savedAnthropicKey;
  delete process.env[TEST_KEY_ENV];
});

const stepOptions = {
  system: "You are Shepherd.",
  messages: [{ role: "user", content: "fix the tests" }] as Anthropic.Beta.BetaMessageParam[],
  tools: [] as Anthropic.Beta.BetaTool[],
};

test("DEFAULT_MODEL is claude-opus-5-5", () => {
  expect(DEFAULT_MODEL).toBe("claude-opus-5-5");
  expect(new AnthropicProvider({ client: new MockStreamClient() }).model).toBe(DEFAULT_MODEL);
});

test("step() builds the Opus 5.5 streaming request shape", async () => {
  const client = new MockStreamClient();
  client.enqueue(mockMessage());
  const provider = new AnthropicProvider({ client });
  const result = await provider.step({
    ...stepOptions,
    tools: [
      {
        name: "read_file",
        description: "Read a file",
        input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
        strict: true,
      },
    ],
  });
  expect(result.message.stop_reason).toBe("end_turn");

  const params = client.calls[0];
  expect(params).toBeDefined();
  const p = params!;
  expect(p.stream).toBe(true);
  expect(p.model).toBe(DEFAULT_MODEL);
  expect(p.max_tokens).toBe(64_000);
  expect(p.thinking).toEqual({ type: "adaptive" });
  expect(p.output_config).toEqual({ effort: "high" });
  expect(p.fallbacks).toBe("default");
  expect(p.betas).toEqual(["server-side-fallback-2026-07-01"]);
  expect(p.messages).toEqual(stepOptions.messages);
  // Opus 5.5 rejects forced tool_choice — the loop must never send it.
  expect("tool_choice" in p).toBe(false);

  const system = p.system as unknown as Array<{ type: string; text: string; cache_control: { type: string } }>;
  expect(system).toHaveLength(1);
  expect(system[0]!.text).toBe("You are Shepherd.");
  expect(system[0]!.cache_control).toEqual({ type: "ephemeral" });

  const tools = p.tools as unknown as Array<{ name: string; strict: boolean; eager_input_streaming: boolean }>;
  expect(tools).toHaveLength(1);
  expect(tools[0]!.name).toBe("read_file");
  expect(tools[0]!.strict).toBe(true);
  // eager_input_streaming: inputs stream as generated; the client owns validation.
  expect(tools[0]!.eager_input_streaming).toBe(true);
});

test("model override flows into the request", async () => {
  const client = new MockStreamClient();
  client.enqueue(mockMessage());
  const provider = new AnthropicProvider({ client, model: "claude-sonnet-5-5" });
  expect(provider.model).toBe("claude-sonnet-5-5");
  await provider.step(stepOptions);
  expect(client.calls[0]!.model).toBe("claude-sonnet-5-5");
});

// ── M6 streaming deltas ────────────────────────────────────────────────

test("onDelta: text deltas stream live; thinking/JSON deltas stay internal", async () => {
  const client = new MockStreamClient();
  client.enqueue(
    mockMessage({ content: [{ type: "text", text: "Hello world", citations: null }] }),
    [
      { type: "message_start" },
      { type: "contentBlockStart", index: 0 },
      { type: "contentBlockDelta", delta: { type: "thinking_delta", thinking: "hidden reasoning" } },
      { type: "contentBlockDelta", delta: { type: "text_delta", text: "Hello " } },
      { type: "contentBlockDelta", delta: { type: "input_json_delta", partial_json: '{"' } },
      { type: "contentBlockDelta", delta: null }, // malformed delta — skipped, not fatal
      { type: "contentBlockDelta", delta: { type: "text_delta", text: "world" } },
      { type: "contentBlockStop" },
      { type: "message_stop" },
    ],
  );
  const provider = new AnthropicProvider({ client });
  const deltas: string[] = [];
  const result = await provider.step({ ...stepOptions, onDelta: (t) => deltas.push(t) });
  expect(deltas).toEqual(["Hello ", "world"]);
  // finalMessage() after iteration returns the accumulated message.
  expect(result.message.content).toEqual([{ type: "text", text: "Hello world", citations: null }]);
});

test("no onDelta → the event stream is not iterated; final message still returned", async () => {
  const client = new MockStreamClient();
  client.enqueue(mockMessage());
  const provider = new AnthropicProvider({ client });
  const result = await provider.step(stepOptions);
  expect(result.message.stop_reason).toBe("end_turn");
  expect(result.message.content).toEqual([{ type: "text", text: "done", citations: null }]);
});

test("stream without an async iterator skips delta iteration safely", async () => {
  // Older/structural mocks may expose finalMessage() without Symbol.asyncIterator;
  // the provider's guard must not throw when onDelta is set.
  const final = mockMessage();
  const client = {
    beta: { messages: { stream: () => ({ finalMessage: async () => final }) } },
  } as unknown as import("../src/providers/types").StreamMessagesClient;
  const provider = new AnthropicProvider({ client });
  const deltas: string[] = [];
  const result = await provider.step({ ...stepOptions, onDelta: (t) => deltas.push(t) });
  expect(deltas).toEqual([]);
  expect(result.message).toBe(final);
});

// ── C1 live thinking display ──────────────────────────────────────────

test("onThinking: thinking_delta streams live alongside text_delta", async () => {
  const client = new MockStreamClient();
  client.enqueue(
    mockMessage({ content: [{ type: "text", text: "Hello world", citations: null }] }),
    [
      { type: "message_start" },
      { type: "contentBlockStart", index: 0 },
      { type: "contentBlockDelta", delta: { type: "thinking_delta", thinking: "let me think" } },
      { type: "contentBlockDelta", delta: { type: "text_delta", text: "Hello " } },
      { type: "contentBlockDelta", delta: { type: "thinking_delta", thinking: " about the answer" } },
      { type: "contentBlockDelta", delta: { type: "input_json_delta", partial_json: '{"' } },
      { type: "contentBlockDelta", delta: { type: "text_delta", text: "world" } },
      { type: "contentBlockStop" },
      { type: "message_stop" },
    ],
  );
  const provider = new AnthropicProvider({ client });
  const deltas: string[] = [];
  const thinking: string[] = [];
  const result = await provider.step({
    ...stepOptions,
    onDelta: (t) => deltas.push(t),
    onThinking: (t) => thinking.push(t),
  });
  expect(thinking).toEqual(["let me think", " about the answer"]);
  // Text deltas keep flowing unchanged — thinking never steals text events.
  expect(deltas).toEqual(["Hello ", "world"]);
  expect(result.message.content).toEqual([{ type: "text", text: "Hello world", citations: null }]);
});

test("drain fires when only onThinking is set (no onDelta)", async () => {
  const client = new MockStreamClient();
  client.enqueue(
    mockMessage(),
    [{ type: "contentBlockDelta", delta: { type: "thinking_delta", thinking: "silent reasoning" } }],
  );
  const provider = new AnthropicProvider({ client });
  const thinking: string[] = [];
  const result = await provider.step({ ...stepOptions, onThinking: (t) => thinking.push(t) });
  expect(thinking).toEqual(["silent reasoning"]);
  expect(result.message.stop_reason).toBe("end_turn");
});

test("thinking seam without an async iterator skips iteration safely", async () => {
  const final = mockMessage();
  const client = {
    beta: { messages: { stream: () => ({ finalMessage: async () => final }) } },
  } as unknown as import("../src/providers/types").StreamMessagesClient;
  const provider = new AnthropicProvider({ client });
  const thinking: string[] = [];
  const result = await provider.step({ ...stepOptions, onThinking: (t) => thinking.push(t) });
  expect(thinking).toEqual([]);
  expect(result.message).toBe(final);
});

test("providers without the thinking seam behave identically (no onThinking passed)", async () => {
  const client = new MockStreamClient();
  client.enqueue(mockMessage(), [{ type: "contentBlockDelta", delta: { type: "thinking_delta", thinking: "hidden" } }]);
  const provider = new AnthropicProvider({ client });
  // No callbacks at all → the stream is not iterated, the final message is returned.
  const result = await provider.step(stepOptions);
  expect(result.message.content).toEqual([{ type: "text", text: "done", citations: null }]);
});

test("SDK errors classify into ProviderError kinds (most-specific-first chain)", async () => {
  const cases: Array<[unknown, ProviderErrorKind]> = [
    [new Anthropic.BadRequestError(400, {}, "bad", new Headers()), "bad-request"],
    [new Anthropic.AuthenticationError(401, {}, "auth", new Headers()), "authentication"],
    [new Anthropic.RateLimitError(429, {}, "rate", new Headers()), "rate-limit"],
    [new Anthropic.APIConnectionError({ message: "conn" }), "connection"],
    [new Anthropic.APIError(500, {}, "srv", new Headers()), "api"],
    [new Error("plain"), "unknown"],
  ];
  for (const [err, kind] of cases) {
    const client = new MockStreamClient();
    client.enqueueError(err);
    const provider = new AnthropicProvider({ client });
    let caught: unknown = null;
    try {
      await provider.step(stepOptions);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    const pe = caught as ProviderError;
    expect(pe.name).toBe("ProviderError");
    expect(pe.kind).toBe(kind);
    expect(pe.cause).toBe(err);
  }
});

test("resolveProvider: no providers configured → null (fix loop inactive)", () => {
  expect(resolveProvider(defaultConfig())).toBeNull();
});

test("resolveProvider: missing API-key env raises loudly, naming the env var", () => {
  delete process.env["ANTHROPIC_API_KEY"];
  const config = validateConfig({ providers: { anthropic: {} }, defaultProvider: "anthropic" });
  let caught: unknown = null;
  try {
    resolveProvider(config);
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(ProviderResolutionError);
  expect((caught as Error).message).toContain("ANTHROPIC_API_KEY");
});

test("resolveProvider: env set → anthropic provider with the default model", () => {
  process.env["ANTHROPIC_API_KEY"] = "sk-test-not-real";
  const config = validateConfig({ providers: { anthropic: {} }, defaultProvider: "anthropic" });
  const resolved = resolveProvider(config);
  expect(resolved?.name).toBe("anthropic");
  expect(resolved?.provider.name).toBe("anthropic");
  expect(resolved?.provider.model).toBe(DEFAULT_MODEL);
});

test("resolveProvider: defaultModel override flows through", () => {
  process.env["ANTHROPIC_API_KEY"] = "sk-test-not-real";
  const config = validateConfig({
    providers: { anthropic: {} },
    defaultProvider: "anthropic",
    defaultModel: "claude-sonnet-5-5",
  });
  expect(resolveProvider(config)?.provider.model).toBe("claude-sonnet-5-5");
});

test("resolveProvider: without defaultProvider the first configured key wins", () => {
  process.env[TEST_KEY_ENV] = "sk-test-not-real";
  const config = validateConfig({ providers: { zeta: { apiKeyEnv: TEST_KEY_ENV }, anthropic: {} } });
  expect(resolveProvider(config)?.name).toBe("zeta");
});

test("resolveProvider: custom apiKeyEnv missing → error names that env var", () => {
  delete process.env[TEST_KEY_ENV];
  const config = validateConfig({ providers: { zeta: { apiKeyEnv: TEST_KEY_ENV } } });
  let caught: unknown = null;
  try {
    resolveProvider(config);
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(ProviderResolutionError);
  expect((caught as Error).message).toContain(TEST_KEY_ENV);
});