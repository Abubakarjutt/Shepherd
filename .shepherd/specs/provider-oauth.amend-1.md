# provider-oauth: amendment 1 — token errors surface at the first call

## Requirements

- R5: **Provider resolution** (src/providers/index.ts). `resolveProviderEntry` gains the `kind: "oauth"` branch: validates that `baseUrl` (if present) is a valid URL, constructs `OAuthProvider` with the model and optional `baseUrl`. The OAuth flow is built-in (no `apiKeyEnv` check — the flow obtains tokens automatically). A missing or unrefreshable token fails at the first `step()` with `ProviderError` kind `"authentication"`, not at resolution.