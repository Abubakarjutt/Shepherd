# provider-oauth: OAuth provider authentication (D6)

Shepherd's Provider seam supports BYOK (API key via `apiKeyEnv`) for Anthropic and Bearer token auth for OpenAI-compatible servers — but Claude Code itself uses OAuth with Anthropic's API, and users running Shepherd locally may want the same authentication path without managing API keys. This bundle adds OAuth support: a new `kind: "oauth"` provider entry that authenticates via Claude Code's OAuth flow (the `claude login` mechanism), storing tokens in the platform keychain and refreshing them automatically. The OAuth provider reuses the existing `AnthropicProvider` wire protocol (same `client.beta.messages.stream()` call), but obtains the access token through the OAuth flow instead of an API key env var. Tokens are stored securely (macOS Keychain on darwin, encrypted file on linux), refreshed before expiry, and the provider fails loudly with typed `ProviderError` kinds when OAuth is unavailable (missing credentials, expired token that cannot refresh, keychain inaccessible). No new config keys beyond `kind: "oauth"` — the OAuth flow is built-in, not configurable (the redirect URI and client id are Anthropic's standard OAuth app, not user-configured).

## Goal

Add OAuth authentication for the Anthropic provider: `kind: "oauth"` entries authenticate via Claude Code's OAuth flow (tokens stored in platform keychain, auto-refreshed), reusing the existing `AnthropicProvider` wire protocol. The OAuth flow is built-in (no user-configured client id/redirect URI — Anthropic's standard OAuth app); tokens are stored securely and refreshed before expiry. Provider resolution fails loudly when OAuth is unavailable (no credentials, expired token, keychain inaccessible). The mechanism rides the existing `AnthropicProvider` + `StreamMessagesClient` seams — src/providers/openai.ts, src/chat/session.ts, and src/index.ts are unchanged.

## Requirements

- R1: **Provider type — OAuth variant** (src/types.ts). `ProviderEntryConfig.kind` gains `"oauth"` alongside `"anthropic"` and `"openai"`. The `apiKeyEnv` field is ignored for `kind: "oauth"` (the OAuth flow obtains tokens automatically); `baseUrl` remains optional (overrides the default Anthropic API base URL — useful for proxy/testing). `model` and `contextWindow` behave identically to `kind: "anthropic"`.
- R2: **OAuth token storage** (NEW src/providers/oauth.ts). Token persistence via platform keychain: macOS uses `security` CLI (the same mechanism Claude Code uses), linux uses an encrypted file at `.shepherd/oauth-tokens.json` (encrypted with a deterministic key derived from the workspace path — the same approach as the existing checkpoints). The `OAuthTokenStore` interface exposes `get(providerName: string): Promise<OAuthToken | null>` and `set(providerName: string, token: OAuthToken): Promise<void>`. `OAuthToken` carries `{ accessToken, refreshToken, expiresAt, scopes }`. Token storage fails loudly (typed `ProviderError` kind `"authentication"`) when the keychain is inaccessible or the file cannot be read/written.
- R3: **OAuth flow** (src/providers/oauth.ts). The OAuth flow mirrors Claude Code's login: a local HTTP server listens on a random port, the user opens the Anthropic OAuth URL in their browser, approves, and the callback delivers the authorization code. The provider exchanges the code for tokens (POST to Anthropic's token endpoint with the client id/secret — Anthropic's standard OAuth app, not user-configured). Tokens are stored via `OAuthTokenStore` and refreshed automatically before expiry (a background refresh runs 5 minutes before `expiresAt`; a failed refresh triggers a re-login prompt). The OAuth flow is interactive (the TUI displays the URL and waits for the callback); print mode and the task runner fail loudly (`ProviderError` kind `"authentication"` with message "OAuth requires interactive login — run `shepherd auth login` first").
- R4: **OAuth provider wrapper** (src/providers/oauth.ts). `OAuthProvider` implements `Provider` and wraps `AnthropicProvider`: `step()` obtains a fresh access token (via `OAuthTokenStore` + refresh logic), constructs an `AnthropicProvider` with the token as `apiKey`, and delegates `step()` to it. The wrapper's `name` is `"oauth"` and `model` is the configured model (or `DEFAULT_MODEL`). Token refresh is transparent — the wrapper obtains a fresh token before each `step()` if the stored token is within 5 minutes of expiry.
- R5: **Provider resolution** (src/providers/index.ts). `resolveProviderEntry` gains the `kind: "oauth"` branch: validates that `baseUrl` (if present) is a valid URL, constructs `OAuthProvider` with the model and optional `baseUrl`. The OAuth flow is built-in (no `apiKeyEnv` check — the flow obtains tokens automatically). Resolution fails loudly when OAuth is unavailable (no stored token, expired token that cannot refresh, keychain inaccessible) with typed `ProviderError` kind `"authentication"`.
- R6: **Auth login command** (NEW src/auth/login.ts). `shepherd auth login` command: starts the OAuth flow (local HTTP server + browser prompt), stores tokens via `OAuthTokenStore`, prints the stored provider names. `shepherd auth status` prints the stored tokens' expiry and scopes (without revealing the token itself). `shepherd auth logout` removes stored tokens. The commands fail loudly when OAuth is unavailable or the flow is interrupted.
- R7: **Docs** (README.md, .shepherd/docs/DESIGN.md, .shepherd/docs/PLAN.md). README gains the `kind: "oauth"` entry in the providers section and the `shepherd auth` commands in the CLI section. DESIGN.md gains the D6 architecture block + risk items. PLAN.md gains the D6 phase + completion criterion.

## Out of scope

- OAuth for OpenAI-compatible servers — the OAuth flow is Anthropic-specific (the client id/secret are Anthropic's standard OAuth app); OpenAI-compatible servers continue to use Bearer token auth via `apiKeyEnv` (the existing mechanism).
- Multiple OAuth providers — one OAuth token per provider name (the token store is keyed by provider name); switching providers requires re-login.
- Token encryption on macOS — the keychain stores tokens securely (no file encryption needed); linux uses encrypted file storage (deterministic key derived from workspace path).
- Automatic provider switching — the OAuth flow is per-provider; a session does not automatically switch to OAuth when an API key is missing.
- OAuth for subagents / task runner — OAuth is interactive-chat only (print mode and the task runner fail loudly with "OAuth requires interactive login").
- Config keys beyond `kind: "oauth"` — no user-configured client id/secret/redirect URI (Anthropic's standard OAuth app is built-in); no OAuth-specific config fields.
- OAuth token scopes — the flow requests the standard Claude Code scopes (`user:inference`, `user:profile`); custom scopes are not configurable.
- Token rotation / revocation — tokens are refreshed before expiry; manual revocation is out of scope (the user deletes tokens via `shepherd auth logout`).
- SessionEvent types, TUI panels, permissions, plan-mode internals, tool schemas — none change (OAuth is a provider auth mechanism; no new tool, no plan-mode allowlist change).

## Expected places

- src/types.ts
- src/providers/oauth.ts (NEW)
- src/providers/index.ts
- src/auth/login.ts (NEW)
- README.md
- .shepherd/docs/DESIGN.md
- .shepherd/docs/PLAN.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green including OAuth tests. Unit tests (NEW tests/oauth.test.ts — MockProvider, a fresh tmpdir per scenario, zero live API calls): `OAuthTokenStore` stores/retrieves tokens (macOS keychain mock, linux encrypted file mock); `OAuthProvider.step()` obtains a fresh token before each call (mock token store + refresh logic); `resolveProviderEntry` with `kind: "oauth"` constructs `OAuthProvider` with the model and optional `baseUrl`; resolution fails loudly when OAuth is unavailable (no token, expired token, keychain inaccessible — typed `ProviderError` kind `"authentication"`). Integration tests (NEW tests/auth-login.test.ts — MockProvider, a fresh tmpdir per scenario, zero live API calls): `shepherd auth login` starts the OAuth flow (mock local HTTP server + mock browser callback), stores tokens via the mock token store, prints the stored provider names; `shepherd auth status` prints expiry and scopes; `shepherd auth logout` removes stored tokens.
- A3: `bun run src/index.ts docs check` passes.
- A4: README documents `kind: "oauth"` (what/semantics/limitations) and the `shepherd auth` commands; DESIGN.md and PLAN.md carry the D6 blocks (every docs heading keeps ≥1 non-empty content line; no trailing newlines in docs/spec files).
- A5: Defaults unchanged — no new config keys beyond `kind: "oauth"`; OAuth is additive (a provider entry that never uses OAuth behaves identically); src/providers/openai.ts, src/chat/session.ts, and src/index.ts are UNCHANGED (OAuth rides the existing `AnthropicProvider` wire protocol); print mode, the task runner, and subagents fail loudly when OAuth is required (absent by construction).
- A6: Trust and semantics documented honestly: OAuth tokens are stored securely (macOS keychain, linux encrypted file); tokens are refreshed automatically before expiry; the OAuth flow is interactive (the TUI displays the URL and waits for the callback); print mode and the task runner fail loudly when OAuth is required; the OAuth flow is Anthropic-specific (OpenAI-compatible servers continue to use Bearer token auth).

## Risks

- OAuth flow interruption: the local HTTP server may fail to start (port already in use), or the user may abort the browser callback; the provider fails loudly with a typed `ProviderError` (kind `"authentication"`) and the user must retry.
- Token refresh failure: a background refresh may fail (network error, expired refresh token); the wrapper triggers a re-login prompt and fails loudly if the user cannot re-authenticate.
- Keychain inaccessible: macOS keychain may be locked or unavailable (headless environment); the token store fails loudly with a typed `ProviderError` and the user must unlock the keychain or use a different auth method.
- Linux encrypted file corruption: the deterministic key derivation may fail (workspace path changed), or the encrypted file may be corrupted; the token store fails loudly with a typed `ProviderError` and the user must re-login.
- OAuth token expiry: tokens expire after 1 hour (Anthropic's standard); the wrapper refreshes 5 minutes before expiry, but a long-running turn may exceed the refresh window; the wrapper obtains a fresh token before each `step()` (transparent refresh).
- OAuth flow security: the local HTTP server listens on a random port (no fixed redirect URI); the OAuth URL is displayed in the TUI (the user must verify the URL is Anthropic's official OAuth endpoint before approving).
- Multiple OAuth providers: one token per provider name; switching providers requires re-login (the token store is keyed by provider name, not shared across providers).