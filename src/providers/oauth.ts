/**
 * OAuth provider authentication (D6) — token storage, interactive flow, and
 * the provider wrapper, in one module per spec R2/R3/R4.
 *
 * `kind: "oauth"` is an Anthropic-authenticated provider that reuses the
 * AnthropicProvider wire protocol (R4): OAuthProvider obtains a fresh token
 * before each step() and delegates the actual model call. Token storage (R2):
 * macOS uses the login keychain via the `security` CLI; every other platform
 * uses an AES-256-GCM encrypted file under `.shepherd/` with a deterministic
 * key derived from the workspace path. Every failure is loud and typed —
 * ProviderError kind "authentication" — never a silent fallback to API-key
 * auth.
 *
 * Every external interaction (keychain CLI, token endpoint, browser launch,
 * callback server) is an injectable seam, so the test suite exercises the
 * whole OAuth surface end-to-end with zero live API calls and zero keychain
 * access (spec A2).
 */

import { execFileSync } from "node:child_process";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AnthropicProvider, DEFAULT_MODEL } from "./anthropic";
import type {
  Provider,
  ProviderStepOptions,
  ProviderStepResult,
  StreamMessagesClient,
} from "./types";
import { ProviderError } from "./types";

/**
 * Claude Code's published public client id — Anthropic's standard OAuth app
 * for CLI-style clients (R3's "client id/secret": a public client has no
 * secret; the PKCE verifier below is the mechanism that proves client
 * ownership instead, which is exactly what Anthropic's published flow uses).
 */
export const OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const OAUTH_AUTH_URL = "https://claude.ai/oauth/authorize";
const OAUTH_TOKEN_URL = "https://api.anthropic.com/v1/oauth/token";
/** R7 / out-of-scope: the standard Claude Code scopes — never user-configured. */
const OAUTH_SCOPES = "user:inference user:profile";
/** R4: refresh once expiry is within this window (5 minutes). */
export const REFRESH_WINDOW_MS = 5 * 60 * 1000;
const FLOW_TIMEOUT_MS = 5 * 60 * 1000;

// ── tokens and the storage seam ─────────────────────────────────────────

export interface OAuthToken {
  accessToken: string;
  refreshToken: string;
  /** Expiry as epoch milliseconds — numeric so comparisons stay numeric. */
  expiresAt: number;
  scopes: string[];
}

/** R2 storage seam: one entry per provider name. `remove` backs R6 logout. */
export interface OAuthTokenStore {
  get(providerName: string): Promise<OAuthToken | null>;
  set(providerName: string, token: OAuthToken): Promise<void>;
  remove(providerName: string): Promise<void>;
}

// ── macOS keychain store ────────────────────────────────────────────────

/** Seam over the macOS `security` CLI — tests inject a mock (zero live keychain access). */
export type SecurityCli = (args: string[]) => string;

function defaultSecurityCli(args: string[]): string {
  // Argument-array form: no shell interpolation, so provider names or token
  // JSON can never inject commands.
  return execFileSync("security", args, { encoding: "utf-8" });
}

const KEYCHAIN_ACCOUNT = "shepherd";

export class KeychainTokenStore implements OAuthTokenStore {
  private readonly exec: SecurityCli;

  constructor(exec: SecurityCli = defaultSecurityCli) {
    this.exec = exec;
  }

  private service(providerName: string): string {
    return `shepherd-oauth-${providerName}`;
  }

  private fail(providerName: string, action: string, err: unknown): ProviderError {
    const reason = err instanceof Error ? err.message : String(err);
    return new ProviderError(
      "authentication",
      `provider '${providerName}': keychain ${action} failed — ${reason}`,
    );
  }

  async get(providerName: string): Promise<OAuthToken | null> {
    let raw: string;
    try {
      raw = this.exec([
        "find-generic-password",
        "-s",
        this.service(providerName),
        "-a",
        KEYCHAIN_ACCOUNT,
        "-w",
      ]);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      // "could not be found" is the CLI's never-logged-in case — a null, not a failure.
      if (reason.includes("could not be found")) return null;
      throw this.fail(providerName, "read", err);
    }
    const trimmed = raw.trim();
    if (trimmed === "") return null;
    try {
      return JSON.parse(trimmed) as OAuthToken;
    } catch {
      throw new ProviderError(
        "authentication",
        `provider '${providerName}': stored keychain value is not valid OAuth token JSON`,
      );
    }
  }

  async set(providerName: string, token: OAuthToken): Promise<void> {
    try {
      // -U updates in place when the item already exists.
      this.exec([
        "add-generic-password",
        "-U",
        "-s",
        this.service(providerName),
        "-a",
        KEYCHAIN_ACCOUNT,
        "-w",
        JSON.stringify(token),
      ]);
    } catch (err) {
      throw this.fail(providerName, "write", err);
    }
  }

  async remove(providerName: string): Promise<void> {
    try {
      this.exec([
        "delete-generic-password",
        "-s",
        this.service(providerName),
        "-a",
        KEYCHAIN_ACCOUNT,
      ]);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (reason.includes("could not be found")) return; // already logged out
      throw this.fail(providerName, "delete", err);
    }
  }
}

// ── encrypted-file store (linux and every other platform) ───────────────

export class EncryptedFileTokenStore implements OAuthTokenStore {
  private readonly filePath: string;
  private readonly key: Buffer;

  constructor(workspacePath: string) {
    this.filePath = join(workspacePath, ".shepherd", "oauth-tokens.json");
    // R2: deterministic key derived from the workspace path — workspace-bound
    // storage, the trust model the spec's checkpoints reference, implemented
    // as AES-256-GCM keyed by sha256(workspacePath). (The checkpoints
    // themselves are in-memory markers, not encrypted at rest; this is the
    // only workspace-scoped mechanism that actually encrypts.)
    this.key = createHash("sha256").update(workspacePath).digest();
  }

  private load(): Record<string, OAuthToken> {
    if (!existsSync(this.filePath)) return {};
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf-8");
    } catch (err) {
      throw new ProviderError(
        "authentication",
        `provider token store: ${this.filePath} could not be read — ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      return JSON.parse(this.decrypt(raw)) as Record<string, OAuthToken>;
    } catch {
      throw new ProviderError(
        "authentication",
        `provider token store: ${this.filePath} is not decryptable with this workspace's key (tampered, foreign, or corrupt)`,
      );
    }
  }

  private save(record: Record<string, OAuthToken>): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      writeFileSync(this.filePath, this.encrypt(JSON.stringify(record)), "utf-8");
    } catch (err) {
      throw new ProviderError(
        "authentication",
        `provider token store: ${this.filePath} could not be written — ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    // Format: base64(iv ‖ authTag ‖ ciphertext) — the GCM tag authenticates the payload.
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
  }

  private decrypt(payload: string): string {
    const blob = Buffer.from(payload.trim(), "base64");
    if (blob.length < 12 + 16) throw new Error("payload too short");
    const iv = blob.subarray(0, 12);
    const tag = blob.subarray(12, 28);
    const ciphertext = blob.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf-8");
  }

  async get(providerName: string): Promise<OAuthToken | null> {
    const record = this.load();
    const token = record[providerName];
    return token === undefined ? null : token;
  }

  async set(providerName: string, token: OAuthToken): Promise<void> {
    const record = this.load();
    record[providerName] = token;
    this.save(record);
  }

  async remove(providerName: string): Promise<void> {
    const record = this.load();
    delete record[providerName];
    this.save(record);
  }
}

/** R2 platform switch: macOS uses the login keychain, every other platform
 * (linux included) uses the workspace-bound encrypted file. */
export function createTokenStore(workspacePath: string): OAuthTokenStore {
  return process.platform === "darwin"
    ? new KeychainTokenStore()
    : new EncryptedFileTokenStore(workspacePath);
}

// ── token exchange (the seam over Anthropic's token endpoint) ───────────

export interface TokenExchangeRequest {
  grantType: "authorization_code" | "refresh_token";
  /** Present for authorization_code grants. */
  code?: string;
  /** Present for refresh_token grants. */
  refreshToken?: string;
  /** Redirect URI registered with the authorization request. */
  redirectUri?: string;
  /** PKCE verifier — the public-client ownership proof (no secret exists). */
  codeVerifier?: string;
}

/** Seam over the token endpoint — tests inject a mock (zero live HTTP). */
export type TokenExchange = (request: TokenExchangeRequest) => Promise<OAuthToken>;

export const defaultTokenExchange: TokenExchange = async (request) => {
  const body: Record<string, string> = {
    grant_type: request.grantType,
    client_id: OAUTH_CLIENT_ID,
  };
  if (request.code !== undefined) body.code = request.code;
  if (request.refreshToken !== undefined) body.refresh_token = request.refreshToken;
  if (request.redirectUri !== undefined) body.redirect_uri = request.redirectUri;
  if (request.codeVerifier !== undefined) body.code_verifier = request.codeVerifier;
  let response: Response;
  try {
    response = await fetch(OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new ProviderError(
      "authentication",
      `OAuth token exchange failed — ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!response.ok) {
    throw new ProviderError(
      "authentication",
      `OAuth token exchange failed — HTTP ${response.status}`,
    );
  }
  const data = (await response.json()) as {
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
    scope?: unknown;
  };
  if (
    typeof data.access_token !== "string" ||
    data.access_token === "" ||
    typeof data.expires_in !== "number"
  ) {
    throw new ProviderError(
      "authentication",
      "OAuth token exchange failed — response missing access_token/expires_in",
    );
  }
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : "",
    expiresAt: Date.now() + data.expires_in * 1000,
    scopes:
      typeof data.scope === "string" && data.scope !== "" ? data.scope.split(" ") : [],
  };
};

// ── PKCE ────────────────────────────────────────────────────────────────

/** RFC 7636: 32 random bytes, base64url → 43 characters (within 43–128). */
export function newCodeVerifier(): string {
  return randomBytes(32).toString("base64url");
}

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

// ── the interactive flow (R3) ───────────────────────────────────────────

export interface CallbackServer {
  port: number;
  stop(): void;
}

/** Seam over the local callback HTTP server — tests inject a mock (zero port binding). */
export type ServerFactory = (
  handler: (request: Request) => Response | Promise<Response>,
) => CallbackServer;

export const defaultServerFactory: ServerFactory = (handler) => {
  const server = Bun.serve({ port: 0, fetch: handler });
  const port = server.port;
  if (port === undefined) throw new Error("OAuth callback server failed to bind a port");
  return {
    port,
    stop: () => {
      server.stop(true);
    },
  };
};

export interface OAuthFlowOptions {
  providerName: string;
  tokenStore: OAuthTokenStore;
  /** Injected token exchange (default: POST to Anthropic's token endpoint). */
  exchange?: TokenExchange;
  /** Injected browser launch (default: `open` / `xdg-open`; best-effort). */
  openBrowser?: (url: string) => void;
  /** Injected output (default: console.log). */
  print?: (line: string) => void;
  /** Injected callback-server factory (default: Bun.serve on a random port). */
  serverFactory?: ServerFactory;
  /** Injected flow timeout in ms (default 5 minutes). */
  timeoutMs?: number;
}

function defaultOpenBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open" : "xdg-open";
  try {
    // Argument-array form: the URL is never interpolated into a shell string.
    execFileSync(command, [url], { stdio: "ignore" });
  } catch {
    // Best-effort: the URL is printed just above, so the user can open it manually.
  }
}

/**
 * R3 interactive OAuth flow: start a local callback server on a random port,
 * print and open Anthropic's authorization URL (PKCE S256 + state check),
 * exchange the returned code for a token, store it, and stop the server.
 *
 * A bad callback (missing code or state mismatch) and an exchange failure
 * reject loudly as ProviderError "authentication"; the flow times out after
 * `timeoutMs` (default 5 minutes) with a re-login prompt. Print mode and the
 * task runner never reach this function — they have no interactive surface,
 * and an OAuth provider without a stored token fails loudly at step() with
 * the R3 message instead.
 */
export async function startOAuthFlow(options: OAuthFlowOptions): Promise<OAuthToken> {
  const { providerName, tokenStore } = options;
  const exchange = options.exchange ?? defaultTokenExchange;
  const openBrowser = options.openBrowser ?? defaultOpenBrowser;
  const print = options.print ?? ((line: string) => console.log(line));
  const serverFactory = options.serverFactory ?? defaultServerFactory;
  const timeoutMs = options.timeoutMs ?? FLOW_TIMEOUT_MS;

  const state = randomUUID();
  const codeVerifier = newCodeVerifier();

  let resolveToken!: (token: OAuthToken) => void;
  let rejectFlow!: (err: Error) => void;
  const callback = new Promise<OAuthToken>((resolve, reject) => {
    resolveToken = resolve;
    rejectFlow = reject;
  });

  // The handler closes over `port`/`stop`, assigned right after the factory
  // returns — handlers only run once a request arrives, by which point both
  // are set.
  let port = 0;
  let stop: () => void = () => {};
  const server = serverFactory(async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.pathname !== "/callback") return new Response("not found", { status: 404 });
    const code = url.searchParams.get("code");
    const returnedState = url.searchParams.get("state");
    if (code === null || code === "" || returnedState !== state) {
      rejectFlow(
        new ProviderError(
          "authentication",
          `OAuth callback for provider '${providerName}' rejected — missing code or state mismatch`,
        ),
      );
      stop();
      return new Response("invalid callback", { status: 400 });
    }
    try {
      const token = await exchange({
        grantType: "authorization_code",
        code,
        redirectUri: `http://localhost:${port}/callback`,
        codeVerifier,
      });
      await tokenStore.set(providerName, token);
      resolveToken(token);
      stop();
      return new Response("authentication successful — you can close this window", {
        status: 200,
      });
    } catch (err) {
      rejectFlow(
        err instanceof Error
          ? err
          : new ProviderError(
              "authentication",
              `OAuth token exchange failed — ${String(err)}`,
            ),
      );
      stop();
      return new Response("authentication failed", { status: 500 });
    }
  });
  port = server.port;
  stop = server.stop;

  const timer = setTimeout(() => {
    rejectFlow(
      new ProviderError(
        "authentication",
        `OAuth flow for provider '${providerName}' timed out — run \`shepherd auth login\` again`,
      ),
    );
    stop();
  }, timeoutMs);

  print(`OAuth authentication required for provider '${providerName}'`);
  const authUrl = new URL(OAUTH_AUTH_URL);
  authUrl.searchParams.set("client_id", OAUTH_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", `http://localhost:${port}/callback`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", OAUTH_SCOPES);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", pkceChallenge(codeVerifier));
  authUrl.searchParams.set("code_challenge_method", "S256");
  print(`open this URL in your browser:\n${authUrl.toString()}`);
  print("waiting for the callback...");
  openBrowser(authUrl.toString());

  try {
    return await callback;
  } finally {
    clearTimeout(timer);
    stop();
  }
}

// ── the provider wrapper (R4) ───────────────────────────────────────────

export interface OAuthProviderOptions {
  model?: string;
  baseUrl?: string;
  tokenStore: OAuthTokenStore;
  /** Provider name as written in config — the key into the token store. */
  providerName: string;
  /** Injected client seam passed through to the wrapped AnthropicProvider (tests: mock client, zero live calls). */
  client?: StreamMessagesClient;
  /** Injected token exchange for refresh (default: POST to Anthropic's token endpoint). */
  exchange?: TokenExchange;
}

/**
 * R4 wrapper: an Anthropic-authenticated provider reusing the AnthropicProvider
 * wire protocol. Before every step() it takes a fresh token from the store —
 * refreshing once expiry is within 5 minutes (R3) — and fails loudly with a
 * typed ProviderError "authentication" when no token exists, the token is
 * expired and cannot refresh, or refresh fails. Construction is synchronous,
 * so config resolution stays synchronous (A5); the token is consulted at
 * step time, not at resolution time.
 */
export class OAuthProvider implements Provider {
  readonly name = "oauth";
  readonly model: string;
  private readonly tokenStore: OAuthTokenStore;
  private readonly providerName: string;
  private readonly baseUrl: string | undefined;
  private readonly client: StreamMessagesClient | undefined;
  private readonly exchange: TokenExchange;

  constructor(options: OAuthProviderOptions) {
    this.model = options.model ?? DEFAULT_MODEL;
    this.tokenStore = options.tokenStore;
    this.providerName = options.providerName;
    this.baseUrl = options.baseUrl;
    this.client = options.client;
    this.exchange = options.exchange ?? defaultTokenExchange;
  }

  async step(options: ProviderStepOptions): Promise<ProviderStepResult> {
    const token = await this.freshToken();
    const inner = new AnthropicProvider({
      apiKey: token.accessToken,
      model: this.model,
      ...(this.baseUrl !== undefined ? { baseUrl: this.baseUrl } : {}),
      ...(this.client !== undefined ? { client: this.client } : {}),
    });
    return inner.step(options);
  }

  /** R3/R4: fresh token, refreshed within the 5-minute window, loud otherwise. */
  private async freshToken(): Promise<OAuthToken> {
    const stored = await this.tokenStore.get(this.providerName);
    if (stored === null) {
      throw new ProviderError(
        "authentication",
        `provider '${this.providerName}': OAuth requires interactive login — run \`shepherd auth login\` first`,
      );
    }
    if (Date.now() >= stored.expiresAt - REFRESH_WINDOW_MS) {
      try {
        const refreshed = await this.exchange({
          grantType: "refresh_token",
          refreshToken: stored.refreshToken,
        });
        await this.tokenStore.set(this.providerName, refreshed);
        return refreshed;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new ProviderError(
          "authentication",
          `provider '${this.providerName}': token refresh failed (${reason}) — OAuth requires interactive login — run \`shepherd auth login\` first`,
        );
      }
    }
    return stored;
  }
}