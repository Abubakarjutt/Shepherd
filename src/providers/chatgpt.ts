/**
 * Sign in with ChatGPT, for locally run open-source tools: the user's ChatGPT
 * plan pays for Responses API calls. Shepherd registers itself with OpenAI on
 * first sign-in and keeps the tokens in ~/.shepherd/auth/chatgpt.json (0600).
 * The endpoints are fixed here on purpose: no config can redirect the tokens.
 *
 * https://developers.openai.com/siwc/token-sharing-open-source
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ProviderError } from "./types";

export const CHATGPT_API = "https://api.openai.com/v1";
const ISSUER = "https://auth.openai.com";
const AUTHORIZE = `${ISSUER}/api/accounts/authorize`;
const TOKEN = `${ISSUER}/api/accounts/oauth/token`;
const DISCOVERY = `${ISSUER}/.well-known/openid-configuration`;
const PLAN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
const CALLBACK_PATH = "/auth/callback";
const PREFERRED_PORT = 1455;
const EXPIRY_MARGIN_MS = 60_000;
const LOCK_WAIT_MS = 15_000;

export interface ChatGptCredentials {
  ext_agent_host_id: string;
  /** Issued by the first registration; kept after sign-out. */
  client_id?: string;
  subject?: string;
  email?: string;
  id_token?: string;
  access_token?: string;
  refresh_token?: string;
  /** Epoch milliseconds. */
  expires_at?: number;
}

export interface ChatGptDeps {
  home?: string;
  fetchImpl?: typeof fetch;
}

export function credentialsFile(home: string = os.homedir()): string {
  return path.join(home, ".shepherd", "auth", "chatgpt.json");
}

function read(file: string): ChatGptCredentials | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as ChatGptCredentials;
  } catch {
    return undefined;
  }
}

/** Atomic, owner-only. */
function write(file: string, credentials: ChatGptCredentials): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(credentials, null, 2), { mode: 0o600 });
  fs.renameSync(temp, file);
}

const signInFirst = (why: string): ProviderError =>
  new ProviderError("authentication", `chatgpt: ${why} — run: shepherd login chatgpt`);

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  scope?: string;
  error?: unknown;
}

async function postToken(fields: Record<string, string>, fetchImpl: typeof fetch): Promise<TokenResponse> {
  let res: Response;
  try {
    res = await fetchImpl(TOKEN, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw new ProviderError("connection", "chatgpt: cannot reach auth.openai.com", { cause: err });
  }
  const body = (await res.json().catch(() => ({}))) as TokenResponse;
  if (!res.ok || typeof body.access_token !== "string") {
    const code = typeof body.error === "string" ? body.error : `HTTP ${res.status}`;
    throw new ProviderError(
      res.status >= 500 ? "api" : "authentication",
      `chatgpt: sign-in token refused (${code}) — run: shepherd login chatgpt`,
    );
  }
  return body;
}

/** One refresh at a time across processes: refresh tokens rotate. */
async function locked<T>(file: string, run: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, "wx"));
      break;
    } catch {
      // A lock left by a process that died is taken over.
      const age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > LOCK_WAIT_MS * 3) fs.rmSync(lock, { force: true });
      else if (Date.now() > deadline) throw new ProviderError("connection", "chatgpt: another process is refreshing the sign-in");
      else await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  try {
    return await run();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/**
 * A usable access token, refreshed when it is about to expire. `stale` is a
 * token the server just refused: it is replaced even if it looks current.
 */
export async function accessToken(deps: ChatGptDeps = {}, stale?: string): Promise<string> {
  const file = credentialsFile(deps.home);
  const usable = (c: ChatGptCredentials | undefined): string | undefined =>
    c?.access_token !== undefined && c.access_token !== stale && (c.expires_at ?? 0) - EXPIRY_MARGIN_MS > Date.now()
      ? c.access_token
      : undefined;
  const current = usable(read(file));
  if (current !== undefined) return current;
  if (read(file)?.refresh_token === undefined) throw signInFirst("not signed in");
  return locked(file, async () => {
    const saved = read(file); // another process may have refreshed while we waited
    const fresh = usable(saved);
    if (fresh !== undefined) return fresh;
    if (saved?.refresh_token === undefined || saved.client_id === undefined) throw signInFirst("not signed in");
    const token = await postToken(
      {
        grant_type: "refresh_token",
        client_id: saved.client_id,
        refresh_token: saved.refresh_token,
        resource: CHATGPT_API,
      },
      deps.fetchImpl ?? fetch,
    );
    write(file, {
      ...saved,
      access_token: token.access_token as string,
      refresh_token: token.refresh_token ?? saved.refresh_token,
      ...(token.id_token !== undefined ? { id_token: token.id_token } : {}),
      expires_at: Date.now() + (token.expires_in ?? 3600) * 1000,
    });
    return token.access_token as string;
  });
}

const b64url = (data: Uint8Array): string => Buffer.from(data).toString("base64url");

interface Claims {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  nonce?: string;
  sub?: string;
  email?: string;
}

/** Signature against OpenAI's published keys, then issuer, audience, expiry and nonce. */
async function verifyIdToken(token: string, clientId: string, nonce: string, fetchImpl: typeof fetch): Promise<Claims> {
  const bad = (why: string): ProviderError => new ProviderError("authentication", `chatgpt: the ID token ${why}`);
  const [head = "", payload = "", signature = ""] = token.split(".");
  const decode = (part: string): unknown => {
    try {
      return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    } catch {
      throw bad("is not readable");
    }
  };
  const header = decode(head) as { kid?: string; alg?: string };
  if (header.alg !== "RS256") throw bad(`is signed with ${String(header.alg)}, not RS256`);
  const discovery = (await (await fetchImpl(DISCOVERY)).json()) as { jwks_uri?: string };
  if (discovery.jwks_uri?.startsWith(`${ISSUER}/`) !== true) throw bad("has no key list to check against");
  const jwks = (await (await fetchImpl(discovery.jwks_uri)).json()) as { keys?: Array<Record<string, unknown>> };
  const jwk = jwks.keys?.find((k) => k["kid"] === header.kid);
  if (jwk === undefined) throw bad("was signed with an unknown key");
  const key = crypto.createPublicKey({ key: jwk, format: "jwk" });
  const signed = Buffer.from(`${head}.${payload}`);
  if (!crypto.verify("RSA-SHA256", signed, key, Buffer.from(signature, "base64url"))) throw bad("has a bad signature");
  const claims = decode(payload) as Claims;
  if (claims.iss !== ISSUER) throw bad("is from another issuer");
  if (![claims.aud].flat().includes(clientId)) throw bad("was issued to another client");
  if ((claims.exp ?? 0) * 1000 <= Date.now()) throw bad("has expired");
  if (claims.nonce !== nonce) throw bad("answers another sign-in attempt");
  if (claims.sub === undefined) throw bad("names no account");
  return claims;
}

export interface LoginOptions extends ChatGptDeps {
  /** Shows the sign-in address and opens it. */
  open: (url: string) => void;
  /** 0 picks a free port (tests). */
  port?: number;
  timeoutMs?: number;
}

/** The browser sign-in: PKCE with a loopback callback. */
export async function login(options: LoginOptions): Promise<{ email: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const file = credentialsFile(options.home);
  const saved = read(file) ?? { ext_agent_host_id: `urn:uuid:${crypto.randomUUID()}` };
  write(file, saved); // the host id must outlive a failed attempt
  const state = b64url(crypto.randomBytes(24));
  const nonce = b64url(crypto.randomBytes(24));
  const verifier = b64url(crypto.randomBytes(48));

  let done: (query: URLSearchParams) => void = () => {};
  const callback = new Promise<URLSearchParams>((resolve) => (done = resolve));
  const handler = (request: Request): Response => {
    const url = new URL(request.url);
    // Anything without this attempt's state is not the sign-in coming back.
    if (url.pathname !== CALLBACK_PATH || url.searchParams.get("state") !== state) {
      return new Response("not found", { status: 404 });
    }
    done(url.searchParams);
    return new Response("Signed in. You can close this tab and return to the terminal.");
  };
  const listen = (port: number) => Bun.serve({ hostname: "127.0.0.1", port, fetch: handler });
  let server: ReturnType<typeof listen>;
  try {
    server = listen(options.port ?? PREFERRED_PORT);
  } catch {
    server = listen(0); // only the port may differ between sign-ins
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const redirect = `http://127.0.0.1:${String(server.port)}${CALLBACK_PATH}`;
    const url = new URL(AUTHORIZE);
    url.search = new URLSearchParams({
      client_id: saved.client_id ?? "dynamic_agent_client",
      ...(saved.client_id === undefined ? { agent_name_hint: "Shepherd" } : {}),
      ...(saved.email !== undefined ? { login_hint: saved.email } : {}),
      ext_agent_host_id: saved.ext_agent_host_id,
      response_type: "code",
      redirect_uri: redirect,
      scope: SCOPES,
      resource: CHATGPT_API,
      state,
      nonce,
      code_challenge_method: "S256",
      code_challenge: b64url(crypto.createHash("sha256").update(verifier).digest()),
    }).toString();
    options.open(url.toString());

    const query = await Promise.race([
      callback,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new ProviderError("authentication", "chatgpt: nobody finished signing in")),
          options.timeoutMs ?? 300_000,
        );
      }),
    ]);
    const failed = query.get("error");
    if (failed !== null) throw new ProviderError("authentication", `chatgpt: sign-in was refused (${failed})`);
    const issued = query.get("client_id") ?? saved.client_id;
    const code = query.get("code");
    if (issued === undefined || issued === "dynamic_agent_client" || code === null) {
      throw new ProviderError("authentication", "chatgpt: the registration was not completed");
    }
    if (saved.client_id !== undefined && issued !== saved.client_id) {
      throw new ProviderError("authentication", "chatgpt: the callback named a different registration");
    }
    const token = await postToken(
      { grant_type: "authorization_code", client_id: issued, code, code_verifier: verifier, redirect_uri: redirect, resource: CHATGPT_API },
      fetchImpl,
    );
    const claims = await verifyIdToken(token.id_token ?? "", issued, nonce, fetchImpl);
    if (saved.subject !== undefined && saved.subject !== claims.sub) {
      throw new ProviderError(
        "authentication",
        `chatgpt: that is a different account from the saved one — to switch, delete ${file} and sign in again`,
      );
    }
    if (!(token.scope ?? "").split(" ").includes(PLAN_SCOPE)) {
      throw new ProviderError("authentication", "chatgpt: ChatGPT plan use was not allowed for this sign-in");
    }
    write(file, {
      ext_agent_host_id: saved.ext_agent_host_id,
      client_id: issued,
      subject: claims.sub as string,
      ...(claims.email !== undefined ? { email: claims.email } : {}),
      id_token: token.id_token as string,
      access_token: token.access_token as string,
      ...(token.refresh_token !== undefined ? { refresh_token: token.refresh_token } : {}),
      expires_at: Date.now() + (token.expires_in ?? 3600) * 1000,
    });
    return { email: claims.email ?? "your ChatGPT account" };
  } finally {
    clearTimeout(timer);
    // Let the browser get its answer before the listener goes.
    setTimeout(() => void server.stop(true), 100);
  }
}

/** Revoke the session at OpenAI and forget the tokens; the registration stays. */
export async function logout(deps: ChatGptDeps = {}): Promise<{ revoked: boolean }> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const file = credentialsFile(deps.home);
  const saved = read(file);
  if (saved === undefined) return { revoked: true };
  let revoked = saved.refresh_token === undefined;
  if (saved.refresh_token !== undefined && saved.client_id !== undefined) {
    try {
      const discovery = (await (await fetchImpl(DISCOVERY)).json()) as { revocation_endpoint?: string };
      if (discovery.revocation_endpoint?.startsWith(`${ISSUER}/`) === true) {
        const res = await fetchImpl(discovery.revocation_endpoint, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            token: saved.refresh_token,
            token_type_hint: "refresh_token",
            client_id: saved.client_id,
          }).toString(),
        });
        revoked = res.ok;
      }
    } catch {
      // signed out locally either way; the caller says the revocation is unconfirmed
    }
  }
  const { ext_agent_host_id, client_id, subject, email } = saved;
  write(file, {
    ext_agent_host_id,
    ...(client_id !== undefined ? { client_id } : {}),
    ...(subject !== undefined ? { subject } : {}),
    ...(email !== undefined ? { email } : {}),
  });
  return { revoked };
}
