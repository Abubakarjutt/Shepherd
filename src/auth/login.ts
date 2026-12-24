/**
 * Auth CLI commands (D6, spec R6) — `shepherd auth login|status|logout`.
 *
 * login runs the interactive OAuth flow (src/providers/oauth.ts) for every
 * provider configured with `kind: "oauth"`, stores the tokens, and prints the
 * stored provider names. status prints each stored token's expiry and scopes —
 * never the token itself. logout removes the stored tokens.
 *
 * Commands fail loudly: every failure throws (typed ProviderError "authentication"
 * from the flow/store, or a plain Error for usage/config problems), and the
 * cmdAuth wrapper in src/index.ts turns the throw into a logged message plus
 * exit 3. No command silently succeeds when OAuth is unavailable.
 *
 * All external interactions are injectable seams (print / createStore / flow),
 * so tests exercise the whole command surface with zero keychain access, zero
 * port binding, and zero live API calls (spec A2).
 */

import { createTokenStore, startOAuthFlow } from "../providers/oauth";
import type { OAuthFlowOptions, OAuthTokenStore } from "../providers/oauth";
import type { ShepherdConfig } from "../types";

/** Injected seams — defaults hit the real keychain/file store and the real flow. */
export interface AuthCommandDeps {
  print?: (line: string) => void;
  /** Token store factory (tests: in-memory mock store). */
  createStore?: (workspacePath: string) => OAuthTokenStore;
  /** Extra flow options (tests: mock exchange / server / browser launch). */
  flow?: Partial<OAuthFlowOptions>;
}

function oauthProviderNames(config: ShepherdConfig): string[] {
  return Object.entries(config.providers)
    .filter(([, entry]) => entry.kind === "oauth")
    .map(([name]) => name);
}

/** Run `shepherd auth login` — the interactive flow for every OAuth provider. */
export async function cmdAuthLogin(
  config: ShepherdConfig,
  workspacePath: string,
  deps: AuthCommandDeps = {},
): Promise<void> {
  const names = oauthProviderNames(config);
  if (names.length === 0) {
    throw new Error(
      'no providers with `kind: "oauth"` configured — add one to .shepherd.yaml',
    );
  }
  const print = deps.print ?? ((line: string) => console.log(line));
  const createStore = deps.createStore ?? ((path: string) => createTokenStore(path));
  print(`OAuth providers: ${names.join(", ")}`);
  for (const name of names) {
    // A flow failure (interrupted callback, exchange error, timeout) throws —
    // loud, never a silent skip.
    await startOAuthFlow({
      providerName: name,
      tokenStore: createStore(workspacePath),
      ...deps.flow,
    });
    print(`authenticated '${name}'`);
  }
  print(`OAuth tokens stored for: ${names.join(", ")}`);
}

/** Run `shepherd auth status` — expiry and scopes of stored tokens, never the token itself. */
export async function cmdAuthStatus(
  config: ShepherdConfig,
  workspacePath: string,
  deps: AuthCommandDeps = {},
): Promise<void> {
  const names = oauthProviderNames(config);
  const print = deps.print ?? ((line: string) => console.log(line));
  if (names.length === 0) {
    print("no OAuth providers configured.");
    return;
  }
  const createStore = deps.createStore ?? ((path: string) => createTokenStore(path));
  for (const name of names) {
    const token = await createStore(workspacePath).get(name);
    if (token === null) {
      print(`'${name}': not authenticated — run \`shepherd auth login\``);
      continue;
    }
    const expired = Date.now() >= token.expiresAt;
    const scopes = token.scopes.length > 0 ? token.scopes.join(", ") : "(none)";
    print(
      `'${name}': ${expired ? "expired" : "valid"} — expires ${new Date(token.expiresAt).toISOString()}, scopes: ${scopes}`,
    );
  }
}

/** Run `shepherd auth logout` — removes the stored tokens for every OAuth provider. */
export async function cmdAuthLogout(
  config: ShepherdConfig,
  workspacePath: string,
  deps: AuthCommandDeps = {},
): Promise<void> {
  const names = oauthProviderNames(config);
  const print = deps.print ?? ((line: string) => console.log(line));
  if (names.length === 0) {
    print("no OAuth providers configured.");
    return;
  }
  const createStore = deps.createStore ?? ((path: string) => createTokenStore(path));
  for (const name of names) {
    await createStore(workspacePath).remove(name);
    print(`'${name}': stored tokens removed`);
  }
}