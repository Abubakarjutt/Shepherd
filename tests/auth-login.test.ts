/**
 * Auth CLI command tests (D6, spec R6) — zero live calls: injectable store and
 * flow seams (mock exchange, mock callback server, instant browser callback).
 */

import { test, expect } from "bun:test";
import { cmdAuthLogin, cmdAuthStatus, cmdAuthLogout } from "../src/auth/login";
import type { OAuthToken, OAuthTokenStore, ServerFactory } from "../src/providers/oauth";
import { ProviderError } from "../src/providers/types";
import { validateConfig } from "../src/config";

function token(overrides: Partial<OAuthToken> = {}): OAuthToken {
  return {
    accessToken: "access_mock",
    refreshToken: "refresh_mock",
    expiresAt: Date.now() + 60 * 60 * 1000,
    scopes: ["user:inference", "user:profile"],
    ...overrides,
  };
}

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

type FlowHandler = (request: Request) => Response | Promise<Response>;

/**
 * Flow deps with an instant browser callback: openBrowser fires the captured
 * handler synchronously (state taken from the auth URL), so every flow
 * completes with zero port binding and zero live calls.
 */
function instantFlowDeps(tokenToStore: OAuthToken) {
  let captured: FlowHandler | undefined;
  const factory: ServerFactory = (handler) => {
    captured = handler;
    return { port: 49152, stop: () => {} };
  };
  return {
    exchange: async () => tokenToStore,
    openBrowser: (url: string) => {
      const state = new URL(url).searchParams.get("state");
      void captured?.(
        new Request(`http://localhost:49152/callback?code=code_mock&state=${encodeURIComponent(state ?? "")}`),
      );
    },
    print: () => {},
    serverFactory: factory,
  };
}

test("auth login: runs the flow for every oauth provider and prints the stored names", async () => {
  const config = validateConfig({
    providers: {
      anthropic: { kind: "oauth" },
      zeta: { kind: "oauth" },
      plain: {},
    },
  });
  const store = new MemoryTokenStore();
  const t = token();
  const lines: string[] = [];
  await cmdAuthLogin(config, "/tmp/workspace", {
    print: (line) => lines.push(line),
    createStore: () => store,
    flow: instantFlowDeps(t),
  });
  expect(store.tokens.size).toBe(2);
  expect(await store.get("anthropic")).toEqual(t);
  expect(await store.get("zeta")).toEqual(t);
  const out = lines.join("\n");
  expect(out).toContain("OAuth providers: anthropic, zeta");
  expect(out).toContain("authenticated 'anthropic'");
  expect(out).toContain("authenticated 'zeta'");
  expect(out).toContain("OAuth tokens stored for: anthropic, zeta");
  // Non-oauth providers are never touched.
  expect(out).not.toContain("plain");
});

test("auth login: no oauth provider configured → loud throw", async () => {
  const config = validateConfig({ providers: { plain: {} } });
  let err: unknown;
  try {
    await cmdAuthLogin(config, "/tmp/workspace", { print: () => {} });
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toContain('kind: "oauth"');
});

test("auth login: a failed flow throws instead of silently succeeding", async () => {
  const config = validateConfig({ providers: { anthropic: { kind: "oauth" } } });
  const store = new MemoryTokenStore();
  let err: unknown;
  try {
    await cmdAuthLogin(config, "/tmp/workspace", {
      print: () => {},
      createStore: () => store,
      flow: {
        ...instantFlowDeps(token()),
        exchange: async () => {
          throw new ProviderError("authentication", "authorization server denied");
        },
      },
    });
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ProviderError);
  expect((err as ProviderError).kind).toBe("authentication");
  expect((err as ProviderError).message).toContain("denied");
  expect(store.tokens.size).toBe(0);
});

test("auth status: prints expiry and scopes, never the token itself", async () => {
  const config = validateConfig({ providers: { anthropic: { kind: "oauth" }, zeta: { kind: "oauth" } } });
  const store = new MemoryTokenStore();
  await store.set("anthropic", token({ accessToken: "SECRET_ACCESS_TOKEN", scopes: ["user:inference"] }));
  await store.set("zeta", token({ expiresAt: Date.now() - 1000 }));
  const lines: string[] = [];
  await cmdAuthStatus(config, "/tmp/workspace", {
    print: (line) => lines.push(line),
    createStore: () => store,
  });
  const out = lines.join("\n");
  expect(out).toContain("'anthropic': valid");
  expect(out).toContain("scopes: user:inference");
  expect(out).toContain("'zeta': expired");
  // The token itself is never printed.
  expect(out).not.toContain("SECRET_ACCESS_TOKEN");
  expect(out).not.toContain("access_mock");
  expect(out).not.toContain("refresh_mock");
});

test("auth status: unauthenticated provider and no-provider config", async () => {
  const config = validateConfig({ providers: { anthropic: { kind: "oauth" } } });
  const lines: string[] = [];
  await cmdAuthStatus(config, "/tmp/workspace", {
    print: (line) => lines.push(line),
    createStore: () => new MemoryTokenStore(),
  });
  expect(lines.join("\n")).toContain("not authenticated");

  const empty = validateConfig({ providers: { plain: {} } });
  const lines2: string[] = [];
  await cmdAuthStatus(empty, "/tmp/workspace", { print: (line) => lines2.push(line) });
  expect(lines2.join("\n")).toContain("no OAuth providers configured");
});

test("auth logout: removes the stored tokens for every oauth provider", async () => {
  const config = validateConfig({ providers: { anthropic: { kind: "oauth" }, zeta: { kind: "oauth" } } });
  const store = new MemoryTokenStore();
  await store.set("anthropic", token());
  await store.set("zeta", token());
  const lines: string[] = [];
  await cmdAuthLogout(config, "/tmp/workspace", {
    print: (line) => lines.push(line),
    createStore: () => store,
  });
  expect(await store.get("anthropic")).toBeNull();
  expect(await store.get("zeta")).toBeNull();
  const out = lines.join("\n");
  expect(out).toContain("'anthropic': stored tokens removed");
  expect(out).toContain("'zeta': stored tokens removed");
});

test("auth logout: no oauth provider configured → note, no throw", async () => {
  const empty = validateConfig({ providers: { plain: {} } });
  const lines: string[] = [];
  await cmdAuthLogout(empty, "/tmp/workspace", { print: (line) => lines.push(line) });
  expect(lines.join("\n")).toContain("no OAuth providers configured");
});