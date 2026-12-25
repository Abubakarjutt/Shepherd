/** Hosted-service presets (spec .shepherd/specs/provider-presets.md). Fake servers only. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { validateConfig } from "../src/config";
import { providerModels, resolveProviderEntry } from "../src/providers";
import { AnthropicProvider } from "../src/providers/anthropic";
import { listServedModels } from "../src/providers/discovery";
import { OpenAICompatProvider } from "../src/providers/openai";

const KEYS = ["GEMINI_API_KEY", "OLLAMA_API_KEY", "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY"];
const before = new Map(KEYS.map((k) => [k, process.env[k]]));
beforeAll(() => {
  for (const k of KEYS) process.env[k] = "test-key";
});
afterAll(() => {
  for (const [k, v] of before) v === undefined ? delete process.env[k] : (process.env[k] = v);
});

const tools = [
  {
    name: "run_command",
    description: "run",
    input_schema: {
      type: "object" as const,
      properties: { command: { type: "string" }, timeout_ms: { type: ["integer", "null"] } },
      required: ["command", "timeout_ms"],
    },
  },
];

function fake(answer: () => Response): { bodies: any[]; urls: string[]; fetchImpl: typeof fetch } {
  const bodies: any[] = [];
  const urls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    urls.push(String(url));
    if (init?.body !== undefined) bodies.push(JSON.parse(String(init.body)));
    return answer();
  }) as typeof fetch;
  return { bodies, urls, fetchImpl };
}

const signature = { google: { thought_signature: "sig" } };
const reply = (calls: unknown[]) =>
  Response.json({ choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: calls } }] });
const call = { id: "c1", type: "function", function: { name: "run_command", arguments: '{"command":"ls"}' }, extra_content: signature };

const ask = (messages: unknown[]) => ({ system: "s", messages: messages as never, tools });
const turn = (content: unknown) => [
  { role: "user", content: "go" },
  { role: "assistant", content },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "ok" }] },
];

test("each preset needs only its name and key", () => {
  for (const [kind, url] of [
    ["google", "https://generativelanguage.googleapis.com/v1beta/openai"],
    ["ollama-cloud", "https://ollama.com/v1"],
    ["openrouter", "https://openrouter.ai/api/v1"],
  ] as const) {
    const config = validateConfig({ providers: { p: { kind, model: "m" } } });
    expect(resolveProviderEntry(config, "p").provider.model).toBe("m");
    expect(providerModels(config, "p").baseUrl).toBe(url);
  }
  const config = validateConfig({ providers: { p: { kind: "google", apiKeyEnv: "NOT_SET_ANYWHERE", model: "m" } } });
  expect(() => resolveProviderEntry(config, "p")).toThrow(/NOT_SET_ANYWHERE is not set/);
});

test("google: plain types out, nulls restored, the signature echoed back", async () => {
  const server = fake(() => reply([call]));
  const provider = new OpenAICompatProvider({ model: "m", baseUrl: "http://g", dialect: "google", fetchImpl: server.fetchImpl });
  const { message } = await provider.step(ask([{ role: "user", content: "go" }]));
  const sent = server.bodies[0].tools[0].function.parameters;
  expect(sent.properties.timeout_ms.type).toBe("integer");
  expect(sent.required).toEqual(["command"]);
  expect(message.content[0]).toMatchObject({ type: "tool_use", input: { command: "ls", timeout_ms: null } });

  await provider.step(ask(turn(message.content)));
  const assistant = server.bodies[1].messages[2];
  expect(assistant.tool_calls[0].extra_content).toEqual(signature);
  expect("content" in assistant).toBe(false);
});

test("other servers get the schema as written and no extra fields", async () => {
  const server = fake(() => reply([call]));
  const provider = new OpenAICompatProvider({ model: "m", baseUrl: "http://o", fetchImpl: server.fetchImpl });
  const { message } = await provider.step(ask([{ role: "user", content: "go" }]));
  await provider.step(ask(turn(message.content)));
  expect(server.bodies[0].tools[0].function.parameters.properties.timeout_ms.type).toEqual(["integer", "null"]);
  expect(server.bodies[1].messages[2].tool_calls[0].extra_content).toBeUndefined();
  expect(server.bodies[1].messages[2].content).toBeNull();
});

test("streamed calls without an index stay separate and keep their signatures", async () => {
  const delta = (id: string) => ({
    choices: [{ delta: { tool_calls: [{ id, function: { name: "run_command", arguments: `{"command":"${id}"}` }, extra_content: signature }] } }],
  });
  const stream = [delta("a"), delta("b")].map((d) => `data: ${JSON.stringify(d)}\n\n`).join("") + "data: [DONE]\n\n";
  const server = fake(() => new Response(stream));
  const provider = new OpenAICompatProvider({ model: "m", baseUrl: "http://g", dialect: "google", fetchImpl: server.fetchImpl });
  const { message } = await provider.step({ ...ask([{ role: "user", content: "go" }]), onDelta: () => {} });
  expect(message.content).toMatchObject([
    { id: "a", input: { command: "a", timeout_ms: null }, extra_content: signature },
    { id: "b", input: { command: "b", timeout_ms: null } },
  ]);
});

test("a history from Google can move to Anthropic", async () => {
  let sent: any;
  const provider = new AnthropicProvider({
    client: { beta: { messages: { stream: (p: any) => ((sent = p), { finalMessage: async () => ({}) as never }) } } },
  });
  const content = [{ type: "tool_use", id: "c1", name: "run_command", input: {}, extra_content: signature }];
  await provider.step(ask(turn(content)));
  expect(JSON.stringify(sent.messages)).not.toContain("extra_content");
});

test("anthropic models can be listed and switched", async () => {
  const config = validateConfig({ providers: { a: {} } });
  const live = providerModels(config, "a");
  expect(live.baseUrl).toBe("https://api.anthropic.com");
  expect(live.withModel?.("claude-x").model).toBe("claude-x");
  const server = fake(() => Response.json({ data: [{ id: "claude-x", max_input_tokens: 200000 }, { id: "models/g" }] }));
  expect(await listServedModels("http://x/v1", undefined, server.fetchImpl, { "x-api-key": "k" })).toEqual([
    { id: "claude-x", contextWindow: 200000 },
    { id: "g" },
  ]);
});
