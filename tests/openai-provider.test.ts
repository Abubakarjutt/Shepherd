/**
 * OpenAI-compatible provider tests — request/response translation at the
 * Provider seam, error classification, and `kind: openai` config resolution.
 *
 * All HTTP goes to a local Bun.serve mock bound to 127.0.0.1 on an ephemeral
 * port; the suite never makes live external calls (zero-live-call invariant).
 */

import { test, expect, afterEach } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenAICompatProvider, DEFAULT_MAX_TOKENS } from "../src/providers/openai";
import { ProviderError } from "../src/providers/types";
import { ProviderResolutionError, resolveProvider, resolveProviderEntry } from "../src/providers";
import { validateToolInput } from "../src/tools";
import { ConfigError, defaultConfig, loadConfig } from "../src/config";

const TEST_KEY_ENV = "SHEPHERD_TEST_OPENAI_KEY";
const savedAnthropicKey = process.env["ANTHROPIC_API_KEY"];
const savedTestKey = process.env["SHEPHERD_TEST_OPENAI_KEY"];

const servers: Array<{ stop(force?: boolean): void }> = [];
afterEach(() => {
  for (const s of servers.splice(0)) {
    try {
      s.stop(true);
    } catch {
      // already stopped
    }
  }
  if (savedAnthropicKey === undefined) delete process.env["ANTHROPIC_API_KEY"];
  else process.env["ANTHROPIC_API_KEY"] = savedAnthropicKey;
  if (savedTestKey === undefined) delete process.env[TEST_KEY_ENV];
  else process.env[TEST_KEY_ENV] = savedTestKey;
});

// ── Mock server harness ────────────────────────────────────────────────

interface RecordedRequest {
  url: string;
  headers: Headers;
  body: unknown;
}

function mockServer(handler: (req: RecordedRequest) => Response | Promise<Response>): {
  url: string;
  requests: RecordedRequest[];
  stop(force?: boolean): void;
} {
  const requests: RecordedRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = await req.json().catch(() => undefined);
      const record: RecordedRequest = { url: req.url, headers: req.headers, body };
      requests.push(record);
      return handler(record);
    },
  });
  const handle = {
    url: `http://127.0.0.1:${server.port}/v1`,
    requests,
    stop: (force?: boolean) => server.stop(force),
  };
  servers.push(handle);
  return handle;
}

function chatCompletion(opts: {
  content?: string | null;
  toolCalls?: Array<Record<string, unknown>> | null;
  finish?: string | null;
  usage?: Record<string, unknown>;
}): Response {
  return Response.json({
    id: "chatcmpl-test",
    object: "chat.completion",
    model: "test-model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: opts.content ?? null,
          tool_calls: opts.toolCalls ?? null,
        },
        finish_reason: opts.finish ?? "stop",
      },
    ],
    usage: opts.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  });
}

const stepOptions = {
  system: "You are Shepherd.",
  messages: [{ role: "user", content: "fix the tests" }] as Anthropic.Beta.BetaMessageParam[],
  tools: [] as Anthropic.Beta.BetaTool[],
};

/** Raw view of synthesized content blocks — the SDK's beta block types carry
 *  fields (citations, signatures) this wire protocol never produces. */
type RawBlock = { type: string; text?: string; id?: string; name?: string; input?: unknown };

function rawBlocks(content: Anthropic.Beta.BetaMessage["content"]): RawBlock[] {
  return content as unknown as RawBlock[];
}

async function captureError(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (e) {
    expect(e).toBeInstanceOf(ProviderError);
    return e as ProviderError;
  }
  throw new Error("expected the provider call to reject");
}

// ── Request translation ────────────────────────────────────────────────

test("translates a simple turn and synthesizes a BetaMessage", async () => {
  const server = mockServer(() =>
    chatCompletion({ content: "All tests pass.", finish: "stop", usage: { prompt_tokens: 42, completion_tokens: 7 } }),
  );
  const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });
  const result = await provider.step(stepOptions);

  expect(result.message.type).toBe("message");
  expect(result.message.role).toBe("assistant");
  expect(result.message.stop_reason).toBe("end_turn");
  expect(rawBlocks(result.message.content)).toEqual([{ type: "text", text: "All tests pass." }]);
  const usage = result.message.usage as { input_tokens: number; output_tokens: number };
  expect(usage.input_tokens).toBe(42);
  expect(usage.output_tokens).toBe(7);

  const req = server.requests[0];
  expect(req?.url).toBe(`${server.url}/chat/completions`);
  const body = req?.body as { model: string; max_tokens: number; messages: unknown[]; tools?: unknown };
  expect(body?.model).toBe("test-model");
  expect(body?.max_tokens).toBe(DEFAULT_MAX_TOKENS);
  expect(body?.messages).toEqual([
    { role: "system", content: "You are Shepherd." },
    { role: "user", content: "fix the tests" },
  ]);
  expect(body?.tools).toBeUndefined(); // no tools → no tools key (minimal request surface)
});

test("maps cached prompt tokens to cache_read — budgets count new work, not re-sent context", async () => {
  const server = mockServer(() =>
    chatCompletion({
      content: "All tests pass.",
      finish: "stop",
      usage: {
        prompt_tokens: 100,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 60 },
      },
    }),
  );
  const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });
  const result = await provider.step(stepOptions);

  const usage = result.message.usage as {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number;
  };
  // 100 prompt − 60 cached = 40 new-work input tokens; cached reported separately.
  expect(usage.input_tokens).toBe(40);
  expect(usage.output_tokens).toBe(5);
  expect(usage.cache_read_input_tokens).toBe(60);
});

test("translates tool definitions, assistant tool_use history, and tool_result fan-out", async () => {
  const server = mockServer(() => chatCompletion({ content: "ok" }));
  const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });
  await provider.step({
    system: "You are Shepherd.",
    messages: [
      { role: "user", content: "fix the tests" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "running the suite" },
          { type: "tool_use", id: "tu_1", name: "bash", input: { command: "bun test" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu_1", content: [{ type: "text", text: "2 failures" }] }],
      },
    ] as Anthropic.Beta.BetaMessageParam[],
    tools: [
      {
        name: "bash",
        description: "Run a shell command",
        input_schema: {
          type: "object",
          properties: { command: { type: "string" } },
          required: ["command"],
          additionalProperties: false,
        },
      },
    ],
  });

  const body = server.requests[0]?.body as {
    messages: Array<Record<string, unknown>>;
    tools: Array<Record<string, unknown>>;
  };
  expect(body?.messages).toEqual([
    { role: "system", content: "You are Shepherd." },
    { role: "user", content: "fix the tests" },
    {
      role: "assistant",
      content: "running the suite",
      tool_calls: [{ id: "tu_1", type: "function", function: { name: "bash", arguments: "{\"command\":\"bun test\"}" } }],
    },
    { role: "tool", tool_call_id: "tu_1", content: "2 failures" },
  ]);
  // Anthropic-side fields (strict / cache_control) are dropped; schema passes through
  expect(body?.tools).toEqual([
    {
      type: "function",
      function: {
        name: "bash",
        description: "Run a shell command",
        parameters: {
          type: "object",
          properties: { command: { type: "string" } },
          required: ["command"],
          additionalProperties: false,
        },
      },
    },
  ]);
});

test("passes raw unparseable tool arguments through verbatim on re-send", async () => {
  const server = mockServer(() => chatCompletion({ content: "ok" }));
  const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });
  await provider.step({
    system: "s",
    messages: [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu_x", name: "bash", input: "{broken" }],
      } as unknown as Anthropic.Beta.BetaMessageParam,
    ],
    tools: [],
  });
  const body = server.requests[0]?.body as { messages: Array<Record<string, unknown>> };
  const assistant = body?.messages[1] as { tool_calls?: Array<{ function?: { arguments?: string } }> };
  expect(assistant?.tool_calls?.[0]?.function?.arguments).toBe("{broken");
});

// ── Response translation ───────────────────────────────────────────────

test("synthesizes tool_use blocks from tool_calls with parsed arguments", async () => {
  const server = mockServer(() =>
    chatCompletion({
      finish: "tool_calls",
      toolCalls: [
        { id: "call_9", type: "function", function: { name: "read_file", arguments: "{\"path\":\"src/x.ts\"}" } },
      ],
    }),
  );
  const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });
  const result = await provider.step(stepOptions);

  expect(result.message.stop_reason).toBe("tool_use");
  expect(result.message.content).toEqual([
    { type: "tool_use", id: "call_9", name: "read_file", input: { path: "src/x.ts" } },
  ]);
});

test("unparseable tool arguments pass through as raw input — the INVALID_JSON recovery path", async () => {
  const server = mockServer(() =>
    chatCompletion({
      finish: "tool_calls",
      toolCalls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: "{broken" } }],
    }),
  );
  const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });
  const result = await provider.step(stepOptions);

  const blocks = rawBlocks(result.message.content);
  expect(blocks[0]?.input).toBe("{broken");
  // loop/step.ts validateToolInput flags non-object input as INVALID_JSON
  expect(validateToolInput({ type: "object" }, blocks[0]?.input)).toBe(
    "INVALID_JSON: tool input is not a JSON object",
  );
});

test("maps finish reasons: stop→end_turn, length→max_tokens, content_filter→refusal", async () => {
  for (const [finish, expected] of [
    ["stop", "end_turn"],
    ["length", "max_tokens"],
    ["content_filter", "refusal"],
  ] as Array<[string, string]>) {
    const server = mockServer(() => chatCompletion({ content: "x", finish }));
    const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });
    const result = await provider.step(stepOptions);
    expect(result.message.stop_reason as string | null).toBe(expected);
  }
});

test("tool_calls finish with no calls degrades to end_turn; unknown finish reasons pass through", async () => {
  const server = mockServer((req) =>
    req.url.includes("/unknown") ? chatCompletion({ content: "x", finish: "weird_reason" }) : chatCompletion({ finish: "tool_calls", toolCalls: [] }),
  );
  const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });

  const empty = await provider.step(stepOptions);
  expect(empty.message.stop_reason).toBe("end_turn");

  const unknown = await new OpenAICompatProvider({ model: "m", baseUrl: `${server.url}/unknown` }).step(stepOptions);
  // passes through — the loop's default branch raises a provider error (loud, never guessed)
  expect(unknown.message.stop_reason as string | null).toBe("weird_reason");
});

test("throws loudly on unsupported history block types", async () => {
  const server = mockServer(() => chatCompletion({ content: "ok" }));
  const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });

  const thinking = await captureError(
    provider.step({
      system: "s",
      messages: [
        { role: "assistant", content: [{ type: "thinking", thinking: "hmm", signature: "sig" }] },
      ] as Anthropic.Beta.BetaMessageParam[],
      tools: [],
    }),
  );
  expect(thinking.kind).toBe("bad-request");
  expect(thinking.message).toContain("thinking");

  const image = await captureError(
    provider.step({
      system: "s",
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
          ],
        },
      ] as Anthropic.Beta.BetaMessageParam[],
      tools: [],
    }),
  );
  expect(image.kind).toBe("bad-request");
  expect(image.message).toContain("image");
});

// ── Error classification ───────────────────────────────────────────────

test("classifies HTTP errors: 400→bad-request, 401→authentication, 429→rate-limit, 5xx→api, other→unknown", async () => {
  const server = mockServer((req) => {
    if (req.url.includes("/e400")) return Response.json({ error: { message: "bad model" } }, { status: 400 });
    if (req.url.includes("/e401")) return Response.json({ error: { message: "invalid key" } }, { status: 401 });
    if (req.url.includes("/e429")) return new Response("slow down", { status: 429 });
    if (req.url.includes("/e500")) return Response.json({ error: { message: "internal" } }, { status: 500 });
    return new Response("teapot", { status: 418 });
  });

  const cases: Array<[string, ProviderError["kind"], string]> = [
    ["/e400", "bad-request", "bad model"],
    ["/e401", "authentication", "invalid key"],
    ["/e429", "rate-limit", "slow down"],
    ["/e500", "api", "internal"],
    ["/e418", "unknown", "teapot"],
  ];
  for (const [path, kind, detail] of cases) {
    const provider = new OpenAICompatProvider({ model: "m", baseUrl: `${server.url}${path}` });
    const err = await captureError(provider.step(stepOptions));
    expect(err.kind).toBe(kind);
    expect(err.message).toContain(`HTTP`);
    expect(err.message).toContain(detail);
  }
});

test("classifies connection failure (dead port) as connection", async () => {
  const tmp = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  const deadUrl = `http://127.0.0.1:${tmp.port}/v1`;
  tmp.stop(true);

  const provider = new OpenAICompatProvider({ model: "m", baseUrl: deadUrl });
  const err = await captureError(provider.step(stepOptions));
  expect(err.kind).toBe("connection");
  expect(err.message).toContain("connection failed");
});

test("classifies request timeout as connection (real AbortSignal + hung server)", async () => {
  const server = mockServer(() => new Promise<Response>(() => {}));
  const provider = new OpenAICompatProvider({ model: "m", baseUrl: server.url, requestTimeoutMs: 100 });
  const err = await captureError(provider.step(stepOptions));
  expect(err.kind).toBe("connection");
  expect(err.message).toContain("timed out");
});

test("classifies malformed 200 responses as api", async () => {
  const server = mockServer((req) => {
    if (req.url.includes("/nochoices")) return Response.json({ foo: 1 });
    return new Response("<html>not json</html>", { status: 200, headers: { "content-type": "text/html" } });
  });

  const noChoices = await captureError(
    new OpenAICompatProvider({ model: "m", baseUrl: `${server.url}/nochoices` }).step(stepOptions),
  );
  expect(noChoices.kind).toBe("api");
  expect(noChoices.message).toContain("choices");

  const notJson = await captureError(
    new OpenAICompatProvider({ model: "m", baseUrl: `${server.url}/html` }).step(stepOptions),
  );
  expect(notJson.kind).toBe("api");
  expect(notJson.message).toContain("not valid JSON");
});

// ── Auth ───────────────────────────────────────────────────────────────

test("sends Bearer auth when apiKey is set; omits the header otherwise", async () => {
  const server = mockServer(() => chatCompletion({ content: "ok" }));

  await new OpenAICompatProvider({ model: "m", baseUrl: server.url, apiKey: "sk-test-123" }).step(stepOptions);
  expect(server.requests[0]?.headers.get("authorization")).toBe("Bearer sk-test-123");

  await new OpenAICompatProvider({ model: "m", baseUrl: server.url }).step(stepOptions);
  expect(server.requests[1]?.headers.get("authorization")).toBeNull();
});

// ── resolveProvider: kind openai ───────────────────────────────────────

test("resolveProvider constructs the OpenAI-compatible provider without any auth requirement", () => {
  delete process.env["ANTHROPIC_API_KEY"];
  const config = defaultConfig();
  config.providers = { omlx: { kind: "openai", baseUrl: "http://localhost:8000/v1" } };
  config.defaultModel = "Qwen4-35B-A3B-oQ3e-mtp";

  const resolved = resolveProvider(config);
  expect(resolved?.name).toBe("omlx");
  expect(resolved?.provider.name).toBe("openai");
  expect(resolved?.provider.model).toBe("Qwen4-35B-A3B-oQ3e-mtp");
});

test("resolveProvider: openai kind requires baseUrl and defaultModel — loud, never silent", () => {
  const noBaseUrl = defaultConfig();
  noBaseUrl.providers = { omlx: { kind: "openai" } };
  noBaseUrl.defaultModel = "m";
  expect(() => resolveProvider(noBaseUrl)).toThrow(ProviderResolutionError);
  expect(() => resolveProvider(noBaseUrl)).toThrow(/requires baseUrl/);

  const noModel = defaultConfig();
  noModel.providers = { omlx: { kind: "openai", baseUrl: "http://localhost:8000/v1" } };
  expect(() => resolveProvider(noModel)).toThrow(/requires a model/);
});

test("resolveProvider: per-entry model beats defaultModel; contextWindow flows through", () => {
  const config = defaultConfig();
  config.providers = {
    omlx: { kind: "openai", baseUrl: "http://localhost:8000/v1", model: "entry-model", contextWindow: 32_000 },
  };
  config.defaultModel = "global-model";

  const resolved = resolveProvider(config);
  expect(resolved?.provider.model).toBe("entry-model");
  expect(resolved?.contextWindow).toBe(32_000);

  // entry model wins over defaultModel even when both are set
  const both = defaultConfig();
  both.providers = { a: { kind: "openai", baseUrl: "http://x/v1", model: "m1" } };
  both.defaultModel = "m2";
  expect(resolveProvider(both)?.provider.model).toBe("m1");

  // resolveProviderEntry targets a named entry directly (M6 /model registry)
  const multi = defaultConfig();
  multi.providers = {
    first: { kind: "openai", baseUrl: "http://x/v1", model: "fm" },
    second: { kind: "openai", baseUrl: "http://y/v1", model: "sm" },
  };
  expect(resolveProviderEntry(multi, "second")?.provider.model).toBe("sm");
  expect(() => resolveProviderEntry(multi, "missing")).toThrow(/not present in providers/);
});

test("resolveProvider: openai kind enforces apiKeyEnv only when configured", () => {
  delete process.env[TEST_KEY_ENV];

  const unset = defaultConfig();
  unset.defaultModel = "m";
  unset.providers = { omlx: { kind: "openai", baseUrl: "http://localhost:8000/v1", apiKeyEnv: TEST_KEY_ENV } };
  expect(() => resolveProvider(unset)).toThrow(new RegExp(`${TEST_KEY_ENV} is not set`));

  process.env[TEST_KEY_ENV] = "sk-local";
  const set = defaultConfig();
  set.defaultModel = "m";
  set.providers = { omlx: { kind: "openai", baseUrl: "http://localhost:8000/v1", apiKeyEnv: TEST_KEY_ENV } };
  const resolved = resolveProvider(set);
  expect(resolved?.provider.name).toBe("openai");
});

test("resolveProvider: explicit anthropic kind keeps the BYOK behavior; unknown kinds are rejected", () => {
  delete process.env["ANTHROPIC_API_KEY"];
  const config = defaultConfig();
  config.providers = { a: { kind: "anthropic" } };
  expect(() => resolveProvider(config)).toThrow(/ANTHROPIC_API_KEY is not set/);

  // config validation rejects invalid kinds at load time; this is defense in
  // depth for programmatically built configs
  const weird = defaultConfig();
  weird.providers = { w: { kind: "bogus" as "anthropic" | "openai" } };
  expect(() => resolveProvider(weird)).toThrow(/unknown kind 'bogus'/);
});

// ── Config validation: kind ────────────────────────────────────────────

test("config loads kind: openai provider entries and rejects invalid kinds", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shepherd-openai-config-"));
  try {
    const valid = join(dir, "valid.yaml");
    await writeFile(
      valid,
      `gates:
  tests:
    command: "bun test"
providers:
  omlx:
    kind: openai
    baseUrl: "http://localhost:8000/v1"
defaultProvider: omlx
defaultModel: "Qwen4-35B-A3B-oQ3e-mtp"
`,
    );
    const c = loadConfig(valid);
    expect(c.providers["omlx"]?.kind).toBe("openai");
    expect(c.providers["omlx"]?.baseUrl).toBe("http://localhost:8000/v1");
    expect(c.defaultModel).toBe("Qwen4-35B-A3B-oQ3e-mtp");

    const invalid = join(dir, "invalid.yaml");
    await writeFile(
      invalid,
      `gates:
  tests:
    command: "bun test"
providers:
  omlx:
    kind: bogus
    baseUrl: "http://localhost:8000/v1"
`,
    );
    expect(() => loadConfig(invalid)).toThrow(ConfigError);
    expect(() => loadConfig(invalid)).toThrow(/kind must be "anthropic" or "openai"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
// ── M6 streaming (SSE) ─────────────────────────────────────────────────

function sseResponse(lines: string[], status = 200): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(enc.encode(line));
      controller.close();
    },
  });
  return new Response(stream, { status, headers: { "content-type": "text/event-stream" } });
}

const chunk = (obj: Record<string, unknown>): string => `data: ${JSON.stringify(obj)}\n`;

test("streaming happy path: deltas, reassembled text, usage, finish mapping", async () => {
  const server = mockServer(() =>
    sseResponse([
      ": ping\n", // SSE comment — ignored
      chunk({ id: "chatcmpl-s1", choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }),
      chunk({ id: "chatcmpl-s1", choices: [{ index: 0, delta: { content: "Hello " }, finish_reason: null }] }),
      chunk({ id: "chatcmpl-s1", choices: [{ index: 0, delta: { content: "world" }, finish_reason: null }] }),
      chunk({ id: "chatcmpl-s1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 3 } }),
      "data: [DONE]\n",
    ]),
  );
  const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });
  const deltas: string[] = [];
  const result = await provider.step({ ...stepOptions, onDelta: (t) => deltas.push(t) });

  expect(deltas).toEqual(["Hello ", "world"]); // empty content never fires a delta
  expect(result.message.stop_reason).toBe("end_turn");
  const blocks = rawBlocks(result.message.content);
  expect(blocks).toEqual([{ type: "text", text: "Hello world" }]);
  const usage = result.message.usage as unknown as { input_tokens: number; output_tokens: number };
  expect(usage.input_tokens).toBe(12);
  expect(usage.output_tokens).toBe(3);
  expect(result.message.id).toBe("chatcmpl-s1");
  // The request carried streaming params.
  expect(server.requests[0]?.body).toMatchObject({ stream: true, stream_options: { include_usage: true } });
});

test("streaming maps cached prompt tokens to cache_read — budgets count new work", async () => {
  const server = mockServer(() =>
    sseResponse([
      chunk({ id: "chatcmpl-s1", choices: [{ index: 0, delta: { content: "Hello world" }, finish_reason: null }] }),
      chunk({
        id: "chatcmpl-s1",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 60 } },
      }),
      "data: [DONE]\n",
    ]),
  );
  const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });
  const result = await provider.step({ ...stepOptions, onDelta: () => {} });

  const usage = result.message.usage as {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number;
  };
  expect(usage.input_tokens).toBe(40);
  expect(usage.output_tokens).toBe(5);
  expect(usage.cache_read_input_tokens).toBe(60);
});

test("the C1 thinking seam is never called — the OpenAI wire protocol has no equivalent", async () => {
  // Plain path: with only onThinking set, onDelta stays undefined → stepPlain runs,
  // and the callback is simply ignored (providers must behave identically without the seam).
  const server = mockServer(() => chatCompletion({ content: "All tests pass.", finish: "stop" }));
  const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });
  const thinking: string[] = [];
  const result = await provider.step({ ...stepOptions, onThinking: (t) => thinking.push(t) });
  expect(thinking).toEqual([]);
  expect(result.message.stop_reason).toBe("end_turn");

  // Streaming path: onDelta present → SSE iteration runs; onThinking still never fires.
  const streamServer = mockServer(() =>
    sseResponse([
      chunk({ id: "chatcmpl-s1", choices: [{ index: 0, delta: { content: "Hello" }, finish_reason: null }] }),
      chunk({ id: "chatcmpl-s1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      "data: [DONE]\n",
    ]),
  );
  const streamProvider = new OpenAICompatProvider({ model: "test-model", baseUrl: streamServer.url });
  const deltas: string[] = [];
  await streamProvider.step({
    ...stepOptions,
    onDelta: (t) => deltas.push(t),
    onThinking: (t) => thinking.push(t),
  });
  expect(deltas).toEqual(["Hello"]);
  expect(thinking).toEqual([]);
});

test("streaming reassembles split tool_call fragments into a tool_use block", async () => {
  const server = mockServer(() =>
    sseResponse([
      chunk({ id: "c2", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_9", function: { name: "run_command", arguments: "{\"com" } }] }, finish_reason: null }] }),
      chunk({ id: "c2", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "mand\": \"ls\"}" } }] }, finish_reason: null }] }),
      chunk({ id: "c2", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
      "data: [DONE]\n",
    ]),
  );
  const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });
  const result = await provider.step({ ...stepOptions, onDelta: () => {} });
  expect(result.message.stop_reason).toBe("tool_use");
  const blocks = rawBlocks(result.message.content);
  expect(blocks).toEqual([{ type: "tool_use", id: "call_9", name: "run_command", input: { command: "ls" } }]);
});

test("streaming reassembles SSE lines split across chunks, incl. a final line without newline", async () => {
  const server = mockServer(() =>
    sseResponse([
      // One logical line split mid-JSON across two chunks.
      `data: {"choices":[{"delta":{"content":"Hel",`,
      `"finish_reason":null}}]}\n`,
      `data: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}`, // no trailing \n
    ]),
  );
  const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });
  const deltas: string[] = [];
  const result = await provider.step({ ...stepOptions, onDelta: (t) => deltas.push(t) });
  expect(deltas).toEqual(["Hel", "lo"]);
  expect(rawBlocks(result.message.content)).toEqual([{ type: "text", text: "Hello" }]);
  expect(result.message.stop_reason).toBe("end_turn");
});

test("streaming 400/422 falls back to one plain non-streaming request", async () => {
  const server = mockServer((req) => {
    const body = req.body as { stream?: boolean };
    if (body?.stream === true) {
      return Response.json({ error: { message: "streaming not supported" } }, { status: 400 });
    }
    return chatCompletion({ content: "plain fallback works", finish: "stop" });
  });
  const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });
  const deltas: string[] = [];
  const result = await provider.step({ ...stepOptions, onDelta: (t) => deltas.push(t) });
  expect(deltas).toEqual([]); // the fallback path never streams
  expect(server.requests.length).toBe(2);
  expect(server.requests[0]?.body).toMatchObject({ stream: true });
  expect(server.requests[1]?.body).not.toHaveProperty("stream");
  expect(rawBlocks(result.message.content)).toEqual([{ type: "text", text: "plain fallback works" }]);
});

test("streaming 429 does NOT fall back — classified as rate-limit", async () => {
  const server = mockServer(() => new Response("slow down", { status: 429 }));
  const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });
  const err = await captureError(provider.step({ ...stepOptions, onDelta: () => {} }));
  expect(err.kind).toBe("rate-limit");
  expect(server.requests.length).toBe(1);
});

test("malformed SSE data line fails loudly (api)", async () => {
  const server = mockServer(() => sseResponse(["data: {not json}\n"]));
  const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });
  const err = await captureError(provider.step({ ...stepOptions, onDelta: () => {} }));
  expect(err.kind).toBe("api");
  expect(err.message).toMatch(/malformed SSE data line/);
});

test("incomplete streamed tool_call (missing id) fails loudly", async () => {
  const server = mockServer(() =>
    sseResponse([
      chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "x", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }),
      "data: [DONE]\n",
    ]),
  );
  const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });
  const err = await captureError(provider.step({ ...stepOptions, onDelta: () => {} }));
  expect(err.kind).toBe("api");
  expect(err.message).toMatch(/incomplete/);
});

test("streaming without server usage falls back to chars/4 estimates", async () => {
  const server = mockServer(() =>
    sseResponse([
      chunk({ choices: [{ index: 0, delta: { content: "Hello world" }, finish_reason: "stop" }] }),
      "data: [DONE]\n",
    ]),
  );
  const provider = new OpenAICompatProvider({ model: "test-model", baseUrl: server.url });
  const result = await provider.step({ ...stepOptions, onDelta: () => {} });
  const usage = result.message.usage as unknown as { input_tokens: number; output_tokens: number };
  expect(usage.output_tokens).toBe(Math.ceil("Hello world".length / 4)); // 3
  expect(usage.input_tokens).toBeGreaterThan(0);
});
