/**
 * The Responses adapter and Sign in with ChatGPT (spec .shepherd/specs/chatgpt-provider.md).
 * A fake OpenAI only: no network, no real account.
 */
import { afterAll, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig } from "../src/config";
import { providerModels, resolveProviderEntry } from "../src/providers";
import { accessToken, credentialsFile, login, logout } from "../src/providers/chatgpt";
import { listServedModels } from "../src/providers/discovery";
import { ResponsesProvider } from "../src/providers/responses";

const root = mkdtempSync(join(tmpdir(), "shepherd-chatgpt-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const home = () => mkdtempSync(join(root, "h-"));

type Call = { url: string; body: string; headers: Record<string, string> };

function fake(answer: (call: Call) => Response): { calls: Call[]; fetchImpl: typeof fetch } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = {
      url: String(input),
      body: String(init?.body ?? ""),
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const sse = (...events: unknown[]) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "opaque", summary: [] };
const done = (item: unknown) => ({ type: "response.output_item.done", item });
const completed = {
  type: "response.completed",
  response: { id: "r1", usage: { input_tokens: 100, output_tokens: 7, input_tokens_details: { cached_tokens: 60 } } },
};

const tools = [{ name: "read_file", description: "read", input_schema: { type: "object" as const, properties: {} } }];
const ask = (messages: unknown[]) => ({ system: "be brief", messages: messages as never, tools });

test("a sign-in request: namespaced tools, instructions, nothing stored, no output cap", async () => {
  const { calls, fetchImpl } = fake(() =>
    sse(
      { type: "response.output_text.delta", delta: "Look" },
      done(reasoning),
      done({ type: "message", content: [{ type: "output_text", text: "Looking." }] }),
      done({ type: "function_call", call_id: "c1", name: "read_file", arguments: '{"path":"a"}', namespace: "shepherd" }),
      completed,
    ),
  );
  const provider = new ResponsesProvider({
    model: "gpt-x",
    baseUrl: "https://api.openai.com/v1",
    token: async () => "tok",
    reasoningEffort: "high",
    fetchImpl,
  });
  let streamed = "";
  const { message } = await provider.step({ ...ask([{ role: "user", content: "hi" }]), onDelta: (d) => (streamed += d) });
  const sent = JSON.parse(calls[0]?.body ?? "{}");
  expect(calls[0]?.url).toBe("https://api.openai.com/v1/responses");
  expect(calls[0]?.headers["authorization"]).toBe("Bearer tok");
  expect(sent).toMatchObject({ instructions: "be brief", store: false, stream: true, reasoning: { effort: "high" } });
  expect(sent.tools[0]).toMatchObject({ type: "namespace", name: "shepherd" });
  expect(sent.tools[0].tools[0]).toMatchObject({ type: "function", name: "read_file", strict: false });
  expect(sent.max_output_tokens).toBeUndefined();
  expect(streamed).toBe("Look");
  expect(message.stop_reason).toBe("tool_use");
  expect(message.usage).toMatchObject({ input_tokens: 40, output_tokens: 7, cache_read_input_tokens: 60 });
  expect(message.content.map((b) => b.type)).toEqual(["redacted_thinking", "text", "tool_use"]);

  // The next step sends the reasoning item back, then the call and its result.
  await provider.step(
    ask([
      { role: "user", content: "hi" },
      { role: "assistant", content: message.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "file text" }] },
    ]),
  );
  const input = JSON.parse(calls[1]?.body ?? "{}").input;
  expect(input.map((i: { type?: string; role?: string }) => i.type ?? i.role)).toEqual([
    "user",
    "reasoning",
    "assistant",
    "function_call",
    "function_call_output",
  ]);
  expect(input[1]).toEqual(reasoning);
  expect(input[3]).toMatchObject({ call_id: "c1", namespace: "shepherd", arguments: '{"path":"a"}' });
});

test("an API key request: plain function tools and an output cap", async () => {
  const { calls, fetchImpl } = fake(() => sse(completed));
  await new ResponsesProvider({ model: "m", baseUrl: "http://x/v1/", apiKey: "k", fetchImpl }).step(ask([]));
  const sent = JSON.parse(calls[0]?.body ?? "{}");
  expect(calls[0]?.url).toBe("http://x/v1/responses");
  expect(sent.tools[0]).toMatchObject({ type: "function", name: "read_file" });
  expect(sent.max_output_tokens).toBeGreaterThan(0);
});

test("a refused token is replaced once", async () => {
  const { calls, fetchImpl } = fake((c) =>
    c.headers["authorization"] === "Bearer old" ? new Response("{}", { status: 401 }) : sse(completed),
  );
  const provider = new ResponsesProvider({
    model: "m",
    baseUrl: "http://x/v1",
    token: async (stale) => (stale === "old" ? "new" : "old"),
    fetchImpl,
  });
  await provider.step(ask([]));
  expect(calls.length).toBe(2);
});

test("failures are typed, and a cut stream is not success", async () => {
  const run = (res: () => Response) =>
    new ResponsesProvider({ model: "m", baseUrl: "http://x/v1", apiKey: "k", fetchImpl: fake(res).fetchImpl }).step(ask([]));
  await expect(run(() => new Response('{"error":{"message":"no"}}', { status: 429 }))).rejects.toMatchObject({ kind: "rate-limit" });
  await expect(run(() => new Response("bad", { status: 400 }))).rejects.toMatchObject({ kind: "bad-request" });
  const limit = { type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded", message: "full" } } };
  await expect(run(() => sse(limit))).rejects.toThrow(/chatgpt\.com\/settings\/usage/);
  await expect(run(() => sse(done(reasoning)))).rejects.toMatchObject({ kind: "connection" });
  const cut = { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } };
  expect((await run(() => sse(cut))).message.stop_reason).toBe("max_tokens");
});

const keys = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...keys.publicKey.export({ format: "jwk" }), kid: "k1" };

function idToken(claims: Record<string, unknown>): string {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const signed = `${part({ alg: "RS256", kid: "k1" })}.${part(claims)}`;
  return `${signed}.${crypto.sign("RSA-SHA256", Buffer.from(signed), keys.privateKey).toString("base64url")}`;
}

/** A fake auth.openai.com; `open` plays the browser. */
function openai(change: { scope?: string; nonce?: string } = {}) {
  let authorize = new URL("http://unset");
  const server = fake((call) => {
    if (call.url.endsWith("openid-configuration")) {
      return Response.json({
        jwks_uri: "https://auth.openai.com/jwks",
        revocation_endpoint: "https://auth.openai.com/revoke",
      });
    }
    if (call.url.endsWith("/jwks")) return Response.json({ keys: [jwk] });
    if (call.url.endsWith("/revoke")) return new Response("");
    const form = new URLSearchParams(call.body);
    return Response.json({
      access_token: form.get("grant_type") === "refresh_token" ? "access-2" : "access-1",
      refresh_token: form.get("grant_type") === "refresh_token" ? "refresh-2" : "refresh-1",
      expires_in: 3600,
      scope: change.scope ?? "openid chatgpt.tokens.use.direct",
      id_token: idToken({
        iss: "https://auth.openai.com",
        aud: "oaiapp_1",
        sub: "user-1",
        email: "person@example.com",
        exp: Math.floor(Date.now() / 1000) + 600,
        nonce: change.nonce ?? authorize.searchParams.get("nonce"),
      }),
    });
  });
  const open = (url: string) => {
    authorize = new URL(url);
    const back = authorize.searchParams.get("redirect_uri") ?? "";
    void (async () => {
      // A stray request with the wrong state is ignored.
      await fetch(`${back}?code=evil&state=wrong`);
      await fetch(`${back}?code=c&client_id=oaiapp_1&state=${authorize.searchParams.get("state")}`);
    })();
  };
  return { ...server, open, authorize: () => authorize };
}

test("sign-in registers, keeps the tokens private, refreshes and signs out", async () => {
  const h = home();
  const auth = openai();
  expect(await login({ home: h, fetchImpl: auth.fetchImpl, open: auth.open, port: 0 })).toEqual({ email: "person@example.com" });
  const q = auth.authorize().searchParams;
  expect(auth.authorize().origin).toBe("https://auth.openai.com");
  expect(q.get("client_id")).toBe("dynamic_agent_client");
  expect(q.get("redirect_uri")).toStartWith("http://127.0.0.1:");
  expect(q.get("code_challenge_method")).toBe("S256");
  expect(q.get("scope")).toContain("chatgpt.tokens.use.direct");
  const exchange = new URLSearchParams(auth.calls.find((c) => c.url.endsWith("/oauth/token"))?.body);
  expect(exchange.get("client_id")).toBe("oaiapp_1");
  expect(exchange.get("code")).toBe("c");

  const file = credentialsFile(h);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(await accessToken({ home: h, fetchImpl: auth.fetchImpl })).toBe("access-1");
  // The server refused it: a new one, with the rotated refresh token saved.
  expect(await accessToken({ home: h, fetchImpl: auth.fetchImpl }, "access-1")).toBe("access-2");
  expect(JSON.parse(readFileSync(file, "utf8")).refresh_token).toBe("refresh-2");

  expect(await logout({ home: h, fetchImpl: auth.fetchImpl })).toEqual({ revoked: true });
  const after = JSON.parse(readFileSync(file, "utf8"));
  expect(after.client_id).toBe("oaiapp_1");
  expect(after.access_token).toBeUndefined();
  expect(after.refresh_token).toBeUndefined();
  await expect(accessToken({ home: h })).rejects.toThrow(/shepherd login chatgpt/);
});

test("sign-in is refused without plan use or with a token for another attempt", async () => {
  for (const [change, why] of [
    [{ scope: "openid email" }, /plan use was not allowed/],
    [{ nonce: "stale" }, /another sign-in attempt/],
  ] as const) {
    const h = home();
    const auth = openai(change);
    await expect(login({ home: h, fetchImpl: auth.fetchImpl, open: auth.open, port: 0 })).rejects.toThrow(why);
    expect(readFileSync(credentialsFile(h), "utf8")).not.toContain("access-1");
  }
});

test("config: a sign-in entry cannot be pointed elsewhere", () => {
  expect(() => validateConfig({ providers: { c: { kind: "chatgpt", baseUrl: "http://evil" } } })).toThrow(/takes no baseUrl/);
  expect(() => validateConfig({ providers: { c: { kind: "chatgpt", apiKeyEnv: "X" } } })).toThrow(/takes no baseUrl/);
  expect(validateConfig({ providers: { c: { kind: "openai-responses" } } }).providers["c"]?.kind).toBe("openai-responses");
});

test("the local default model is not sent to another provider", () => {
  const config = validateConfig({
    defaultProvider: "local",
    defaultModel: "local/qwen",
    providers: { local: { kind: "openai", baseUrl: "http://x/v1" }, c: { kind: "chatgpt" } },
  });
  expect(() => resolveProviderEntry(config, "c")).toThrow(/pick one with \/model c/);
  expect(providerModels(config, "c").model).toBeUndefined();
  expect(providerModels(config, "c").withModel?.("gpt-y").model).toBe("gpt-y");
});

test("the account's model catalog keeps what it says to list", async () => {
  const { fetchImpl } = fake(() =>
    Response.json({ models: [{ slug: "a", visibility: "list" }, { slug: "b", visibility: "hide" }] }),
  );
  expect(await listServedModels("http://x/v1", "t", fetchImpl)).toEqual([{ id: "a" }]);
});
