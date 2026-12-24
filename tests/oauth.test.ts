/**
 * OAuth provider tests (D6) — zero live API calls, zero keychain access, zero
 * port binding: mock token-exchange seam, mock `security` CLI, mock callback
 * server, fresh tmpdir per encrypted-file scenario (spec A2).
 */

import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import {
  OAUTH_CLIENT_ID,
  REFRESH_WINDOW_MS,
  EncryptedFileTokenStore,
  KeychainTokenStore,
  OAuthProvider,
  createTokenStore,
  startOAuthFlow,
} from "../src/providers/oauth";
import { DEFAULT_MODEL } from "../src/providers/anthropic";
import type {
  CallbackServer,
  OAuthToken,
  OAuthTokenStore,
  SecurityCli,
  ServerFactory,
  TokenExchange,
  TokenExchangeRequest,
} from "../src/providers/oauth";
import { ProviderResolutionError, resolveProviderEntry } from "../src/providers";
import { ProviderError } from "../src/providers/types";
import { validateConfig } from "../src/config";
import { MockStreamClient, mockMessage } from "./mockProvider";

const stepOptions = {
  system: "You are Shepherd.",
  messages: [{ role: "user", content: "fix the tests" }] as Anthropic.Beta.BetaMessageParam[],
  tools: [] as Anthropic.Beta.BetaTool[],
};

function token(overrides: Partial<OAuthToken> = {}): OAuthToken {
  return {
    accessToken: "access_mock",
    refreshToken: "refresh_mock",
    expiresAt: Date.now() + 60 * 60 * 1000,
    scopes: ["user:inference", "user:profile"],
    ...overrides,
  };
}

/** In-memory store stand-in — the seam every OAuthProvider test injects. */
class MemoryTokenStore implements OAuthTokenStore {
  readonly tokens = new Map<string, OAuthToken>();
  async get(providerName: string): Promise<OAuthToken | null> {
    return this.tokens.get(providerName) ?? null;
  }
  async set(providerName: string, token: OAuthToken): Promise<void> {
    this.tokens.set(providerName, token);
  }
  async remove(providerName: string): Promise<void> {
    this.tokens.delete(providerName);
  }
}

/** Fresh workspace per scenario (the established tmpdir pattern). */
function freshWorkspace(): string {
  return mkdtempSync(join(tmpdir(), "shepherd-oauth-"));
}

// ── encrypted-file store ────────────────────────────────────────────────

test("EncryptedFileTokenStore round-trips, isolates providers, and removes tokens", async () => {
  const ws = freshWorkspace();
  const store = new EncryptedFileTokenStore(ws);
  expect(await store.get("anthropic")).toBeNull();

  const t = token();
  await store.set("anthropic", t);
  expect(await store.get("anthropic")).toEqual(t);
  // The file exists under .shepherd/ and holds ciphertext, never the token.
  const filePath = join(ws, ".shepherd", "oauth-tokens.json");
  expect(existsSync(filePath)).toBe(true);
  expect(readFileSync(filePath, "utf-8")).not.toContain("access_mock");

  await store.set("zeta", token({ accessToken: "other_access" }));
  expect((await store.get("zeta"))?.accessToken).toBe("other_access");
  expect((await store.get("anthropic"))?.accessToken).toBe("access_mock");

  await store.remove("anthropic");
  expect(await store.get("anthropic")).toBeNull();
  expect((await store.get("zeta"))?.accessToken).toBe("other_access");
});

test("EncryptedFileTokenStore is workspace-bound: a foreign or corrupt file fails loudly", async () => {
  const ws1 = freshWorkspace();
  const store1 = new EncryptedFileTokenStore(ws1);
  await store1.set("anthropic", token());

  // Copy the ciphertext into a different workspace — its derived key cannot decrypt it.
  const ws2 = freshWorkspace();
  mkdirSync(join(ws2, ".shepherd"), { recursive: true });
  copyFileSync(join(ws1, ".shepherd", "oauth-tokens.json"), join(ws2, ".shepherd", "oauth-tokens.json"));
  let err: unknown;
  try {
    await new EncryptedFileTokenStore(ws2).get("anthropic");
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ProviderError);
  expect((err as ProviderError).kind).toBe("authentication");

  // Corrupt payload → same loud failure.
  const ws3 = freshWorkspace();
  mkdirSync(join(ws3, ".shepherd"), { recursive: true });
  writeFileSync(join(ws3, ".shepherd", "oauth-tokens.json"), "not-base64-ciphertext");
  err = undefined;
  try {
    await new EncryptedFileTokenStore(ws3).get("anthropic");
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ProviderError);
  expect((err as ProviderError).kind).toBe("authentication");
});

test("createTokenStore switches on platform: keychain on macOS, encrypted file elsewhere", () => {
  const store = createTokenStore(freshWorkspace());
  expect(store).toBeInstanceOf(
    process.platform === "darwin" ? KeychainTokenStore : EncryptedFileTokenStore,
  );
});

// ── keychain store ──────────────────────────────────────────────────────

test("KeychainTokenStore speaks the security CLI through the injectable seam", async () => {
  const t = token();
  const calls: string[][] = [];
  const exec: SecurityCli = (args) => {
    calls.push(args);
    if (args[0] === "find-generic-password") return `${JSON.stringify(t)}\n`;
    return "";
  };
  const store = new KeychainTokenStore(exec);
  expect(await store.get("anthropic")).toEqual(t);
  expect(calls[0]).toEqual([
    "find-generic-password",
    "-s",
    "shepherd-oauth-anthropic",
    "-a",
    "shepherd",
    "-w",
  ]);

  await store.set("anthropic", t);
  expect(calls[1]?.[0]).toBe("add-generic-password");
  expect(calls[1]?.includes("-U")).toBe(true);
  expect(calls[1]?.at(-1)).toBe(JSON.stringify(t));

  await store.remove("anthropic");
  expect(calls[2]).toEqual([
    "delete-generic-password",
    "-s",
    "shepherd-oauth-anthropic",
    "-a",
    "shepherd",
  ]);
});

test("KeychainTokenStore: missing item is null, other failures are loud ProviderErrors", async () => {
  const missing: SecurityCli = () => {
    throw new Error("security: The specified item could not be found in the keychain.");
  };
  expect(await new KeychainTokenStore(missing).get("anthropic")).toBeNull();
  // Logout of a never-stored token is a no-op, not a failure.
  await new KeychainTokenStore(missing).remove("anthropic");

  const denied: SecurityCli = () => {
    throw new Error("security: The keychain is locked.");
  };
  let err: unknown;
  try {
    await new KeychainTokenStore(denied).get("anthropic");
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ProviderError);
  expect((err as ProviderError).kind).toBe("authentication");

  err = undefined;
  try {
    await new KeychainTokenStore(denied).remove("anthropic");
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ProviderError);

  // Stored value that is not token JSON fails loudly too.
  const garbage: SecurityCli = () => "not-json";
  err = undefined;
  try {
    await new KeychainTokenStore(garbage).get("anthropic");
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ProviderError);
  expect((err as ProviderError).message).toContain("not valid OAuth token JSON");
});

// ── OAuthProvider wrapper ───────────────────────────────────────────────

test("OAuthProvider: name/model defaults and step() delegates with a fresh token", async () => {
  const store = new MemoryTokenStore();
  await store.set("anthropic", token());
  const client = new MockStreamClient();
  client.enqueue(mockMessage());
  let exchangeCalls = 0;
  const exchange: TokenExchange = async () => {
    exchangeCalls++;
    return token();
  };
  const provider = new OAuthProvider({ providerName: "anthropic", tokenStore: store, client, exchange });
  expect(provider.name).toBe("oauth");
  expect(provider.model).toBe(DEFAULT_MODEL);

  const result = await provider.step(stepOptions);
  expect(result.message.role).toBe("assistant");
  expect(client.calls.length).toBe(1);
  // A valid token never triggers a refresh.
  expect(exchangeCalls).toBe(0);
});

test("OAuthProvider: token inside the 5-minute window is refreshed before the step", async () => {
  const store = new MemoryTokenStore();
  await store.set(
    "anthropic",
    token({ expiresAt: Date.now() + REFRESH_WINDOW_MS - 60_000 }),
  );
  const client = new MockStreamClient();
  client.enqueue(mockMessage());
  const requests: TokenExchangeRequest[] = [];
  const exchange: TokenExchange = async (req) => {
    requests.push(req);
    return token({ accessToken: "refreshed_access" });
  };
  const provider = new OAuthProvider({ providerName: "anthropic", tokenStore: store, client, exchange });
  await provider.step(stepOptions);
  expect(requests[0]?.grantType).toBe("refresh_token");
  expect(requests[0]?.refreshToken).toBe("refresh_mock");
  // The refreshed token is persisted and used.
  expect((await store.get("anthropic"))?.accessToken).toBe("refreshed_access");
  expect(client.calls.length).toBe(1);
});

test("OAuthProvider: absent token fails loudly with the interactive-login message", async () => {
  const provider = new OAuthProvider({
    providerName: "anthropic",
    tokenStore: new MemoryTokenStore(),
    client: new MockStreamClient(),
  });
  let err: unknown;
  try {
    await provider.step(stepOptions);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ProviderError);
  expect((err as ProviderError).kind).toBe("authentication");
  expect((err as ProviderError).message).toContain(
    "OAuth requires interactive login — run `shepherd auth login` first",
  );
});

test("OAuthProvider: expired token that cannot refresh fails loudly with a re-login prompt", async () => {
  const store = new MemoryTokenStore();
  await store.set("anthropic", token({ expiresAt: Date.now() - 1000 }));
  const exchange: TokenExchange = async () => {
    throw new ProviderError("authentication", "refresh token revoked");
  };
  const provider = new OAuthProvider({
    providerName: "anthropic",
    tokenStore: store,
    client: new MockStreamClient(),
    exchange,
  });
  let err: unknown;
  try {
    await provider.step(stepOptions);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ProviderError);
  expect((err as ProviderError).kind).toBe("authentication");
  expect((err as ProviderError).message).toContain("token refresh failed");
  expect((err as ProviderError).message).toContain("shepherd auth login");
});

// ── config resolution ───────────────────────────────────────────────────

test("resolveProviderEntry: kind oauth constructs synchronously; baseUrl validated; apiKeyEnv ignored", () => {
  const config = validateConfig({
    providers: {
      anthropic: { kind: "oauth" },
      zeta: { kind: "oauth", model: "claude-test", baseUrl: "https://proxy.example/v1" },
      // apiKeyEnv is ignored for kind oauth — resolution must not require it.
      gamma: { kind: "oauth", apiKeyEnv: "SHEPHERD_TEST_NEVER_SET" },
    },
  });
  const anthropic = resolveProviderEntry(config, "anthropic");
  expect(anthropic.name).toBe("anthropic");
  expect(anthropic.provider).toBeInstanceOf(OAuthProvider);
  expect(anthropic.provider.name).toBe("oauth");
  expect(anthropic.provider.model).toBe(DEFAULT_MODEL);

  const zeta = resolveProviderEntry(config, "zeta");
  expect(zeta.provider.model).toBe("claude-test");

  const gamma = resolveProviderEntry(config, "gamma");
  expect(gamma.provider).toBeInstanceOf(OAuthProvider);

  expect(() =>
    resolveProviderEntry(validateConfig({ providers: { bad: { kind: "oauth", baseUrl: "not a url" } } }), "bad"),
  ).toThrow(ProviderResolutionError);
});

// ── the interactive flow ────────────────────────────────────────────────

/** Mock server factory: captures the handler, records stop calls, never binds a port. */
type FlowHandler = (request: Request) => Response | Promise<Response>;
function mockFlowServer(port = 49152): { factory: ServerFactory; server: CallbackServer; stopped: () => boolean; handler: () => FlowHandler } {
  let captured: FlowHandler | undefined;
  let stopCalls = 0;
  const server: CallbackServer = {
    port,
    stop: () => {
      stopCalls++;
    },
  };
  const factory: ServerFactory = (handler) => {
    captured = handler;
    return server;
  };
  return {
    factory,
    server,
    stopped: () => stopCalls > 0,
    handler: () => {
      if (captured === undefined) throw new Error("handler was never captured");
      return captured;
    },
  };
}

test("startOAuthFlow: matching callback exchanges the code, stores the token, stops the server", async () => {
  const store = new MemoryTokenStore();
  const t = token();
  const requests: TokenExchangeRequest[] = [];
  const exchange: TokenExchange = async (req) => {
    requests.push(req);
    return t;
  };
  const srv = mockFlowServer();
  let openedUrl = "";
  const printed: string[] = [];
  const flow = startOAuthFlow({
    providerName: "anthropic",
    tokenStore: store,
    exchange,
    openBrowser: (url) => {
      openedUrl = url;
    },
    print: (line) => printed.push(line),
    serverFactory: srv.factory,
  });

  const authUrl = new URL(openedUrl);
  expect(authUrl.origin + authUrl.pathname).toBe("https://claude.ai/oauth/authorize");
  expect(authUrl.searchParams.get("client_id")).toBe(OAUTH_CLIENT_ID);
  expect(authUrl.searchParams.get("response_type")).toBe("code");
  expect(authUrl.searchParams.get("scope")).toBe("user:inference user:profile");
  expect(authUrl.searchParams.get("redirect_uri")).toBe("http://localhost:49152/callback");
  expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
  const challenge = authUrl.searchParams.get("code_challenge");
  expect(challenge).toBeTruthy();
  // The challenge is a sha256 base64url digest (PKCE S256): 32 bytes → 43 chars.
  expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const state = authUrl.searchParams.get("state");
  expect(state).toBeTruthy();
  expect(printed.join("\n")).toContain("OAuth authentication required for provider 'anthropic'");

  // Non-callback path is a 404 and leaves the flow pending.
  const notFound = await srv.handler()(new Request("http://localhost:49152/other"));
  expect(notFound.status).toBe(404);

  const response = await srv.handler()(
    new Request(`http://localhost:49152/callback?code=code_mock&state=${encodeURIComponent(state ?? "")}`),
  );
  expect(response.status).toBe(200);

  const result = await flow;
  expect(result).toEqual(t);
  expect(await store.get("anthropic")).toEqual(t);
  expect(requests[0]?.grantType).toBe("authorization_code");
  expect(requests[0]?.code).toBe("code_mock");
  expect(requests[0]?.redirectUri).toBe("http://localhost:49152/callback");
  expect(requests[0]?.codeVerifier).toBeTruthy();
  expect(srv.stopped()).toBe(true);
});

test("startOAuthFlow: state mismatch and missing code reject loudly", async () => {
  const store = new MemoryTokenStore();
  const exchange: TokenExchange = async () => token();
  const srv = mockFlowServer();
  const flow = startOAuthFlow({
    providerName: "anthropic",
    tokenStore: store,
    exchange,
    openBrowser: () => {},
    print: () => {},
    serverFactory: srv.factory,
  });
  const response = await srv.handler()(
    new Request("http://localhost:49152/callback?code=code_mock&state=WRONG"),
  );
  expect(response.status).toBe(400);
  let err: unknown;
  try {
    await flow;
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ProviderError);
  expect((err as ProviderError).kind).toBe("authentication");
  expect((err as ProviderError).message).toContain("state mismatch");
  expect(await store.get("anthropic")).toBeNull();

  // A callback without a code rejects the same way.
  const flow2 = startOAuthFlow({
    providerName: "anthropic",
    tokenStore: store,
    exchange,
    openBrowser: () => {},
    print: () => {},
    serverFactory: srv.factory,
  });
  const response2 = await srv.handler()(new Request("http://localhost:49152/callback?state=any"));
  expect(response2.status).toBe(400);
  err = undefined;
  try {
    await flow2;
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ProviderError);
  expect((err as ProviderError).message).toContain("rejected");
});

test("startOAuthFlow: exchange failure rejects the flow loudly", async () => {
  const store = new MemoryTokenStore();
  const exchange: TokenExchange = async () => {
    throw new ProviderError("authentication", "authorization server denied");
  };
  const srv = mockFlowServer();
  const printed: string[] = [];
  const flow = startOAuthFlow({
    providerName: "anthropic",
    tokenStore: store,
    exchange,
    openBrowser: () => {},
    print: (line) => printed.push(line),
    serverFactory: srv.factory,
  });
  // Extract the state from the printed auth URL and drive a matching callback —
  // the exchange then fails, and the flow rejects instead of hanging.
  const urlLine = printed.find((line) => line.includes("https://claude.ai/oauth/authorize")) ?? "";
  const state = new URL(urlLine.split("\n")[1] ?? "").searchParams.get("state");
  const response = await srv.handler()(
    new Request(`http://localhost:49152/callback?code=code_mock&state=${encodeURIComponent(state ?? "")}`),
  );
  expect(response.status).toBe(500);
  let err: unknown;
  try {
    await flow;
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ProviderError);
  expect((err as ProviderError).kind).toBe("authentication");
  expect((err as ProviderError).message).toContain("denied");
  expect(await store.get("anthropic")).toBeNull();
});

test("startOAuthFlow: timeout rejects with a re-login prompt", async () => {
  const store = new MemoryTokenStore();
  const exchange: TokenExchange = async () => token();
  const srv = mockFlowServer();
  const flow = startOAuthFlow({
    providerName: "anthropic",
    tokenStore: store,
    exchange,
    openBrowser: () => {},
    print: () => {},
    serverFactory: srv.factory,
    timeoutMs: 20,
  });
  let err: unknown;
  try {
    await flow;
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ProviderError);
  expect((err as ProviderError).kind).toBe("authentication");
  expect((err as ProviderError).message).toContain("timed out");
  expect(srv.stopped()).toBe(true);
});