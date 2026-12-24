# splash-config: dogfood config switches to the Splash provider

Shepherd dogfoods itself: this repo's `.shepherd.yaml` is the config the harness actually reads (project config beats the global fallback; `--config` beats both). The dogfood config currently pins the local oMLX provider — `providers.omlx` at `http://localhost:8000/v1` with `defaultModel: "Qwen4-35B-A3B-oQ3e-mtp"` — but oMLX is retired on this machine: port 8000 is dead, and the user now runs Splash (homebrew splash 1.9.1), an OpenAI-compatible server at `http://localhost:8001/v1` serving model `local/qwen4` (verified live: `GET /v1/models` → 200, id `local/qwen4`, owned_by splash, context 131072). Any `chat`/`task` run without `--config` therefore targets a dead server. Splash speaks the same OpenAI chat/completions protocol oMLX did, so no code change at the Provider seam is needed — this is a config + tests change: switch the dogfood config, and update the one dogfood config test that pins the old values (tests/config.test.ts asserts `defaultProvider === "omlx"`, `defaultModel === "Qwen4-35B-A3B-oQ3e-mtp"`, and `providers.omlx === { kind: "openai", baseUrl: "http://localhost:8000/v1" }` against the repo's real `.shepherd.yaml`).

## Goal

Switch the dogfood provider config to Splash: rename the provider entry `omlx` → `splash`, baseUrl `http://localhost:8000/v1` → `http://localhost:8001/v1`, `defaultProvider` → `splash`, `defaultModel` → `local/qwen4`, and update the config comment to name Splash. Update the dogfood config test's assertions to match. Everything else in `.shepherd.yaml` (sandbox, gates, enforcement report-only) is untouched. No source code changes.

## Requirements

- R1: **Dogfood config** (`.shepherd.yaml`). The provider entry becomes `splash: { kind: openai, baseUrl: "http://localhost:8001/v1" }`; `defaultProvider: splash`; `defaultModel: "local/qwen4"`; the comment above `providers:` names the local Splash server (free, user-requested; no API key needed) instead of oMLX. All other sections — sandbox (local/600000), gates (tests/typecheck/security with the tests/security-fixtures/** allowlist), enforcement report-only — are untouched, and the file keeps its current no-trailing-newline hygiene.
- R2: **Dogfood test** (tests/config.test.ts). The test "dogfood .shepherd.yaml loads with the local oMLX provider" becomes the Splash version: it asserts `defaultProvider === "splash"`, `defaultModel === "local/qwen4"`, `providers.splash` equals `{ kind: "openai", baseUrl: "http://localhost:8001/v1" }`, and enforcement stays report-only. No other test changes: the openai-provider tests use their own fixture configs where "omlx" is merely an arbitrary provider-entry name (entry names are free-form), and no other test reads the repo's real config.

## Out of scope

- README, docs/design.md, `.shepherd.example.yaml` — they mention oMLX only as one example among OpenAI-compatible servers (vLLM, Ollama, LM Studio); those statements remain true and no docs are edited.
- src/providers/** — the `kind: openai` adapter is protocol-level; Splash needs no code change. No reasoning_content handling is added (none exists; none is needed for this switch).
- Test fixtures elsewhere that use "omlx" as an arbitrary entry name (tests/openai-provider.test.ts) — unchanged.
- The user's Splash server process — it is the user's process; never stop or restart it.
- Adding a `model:` field inside the provider entry — the existing shape (model lives in `defaultModel`) is preserved; `entry.model` would beat `defaultModel` when set, but the config keeps its single source of truth as before.
- npm-side state — shepherd-gate@0.1.0 and the 0.0.0-stage placeholder are untouched.

## Expected places

- .shepherd.yaml
- tests/config.test.ts

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green: the dogfood test passes against the new config; all other tests unchanged and passing. Zero live API calls — the suite uses MockProvider and tmpdir fixtures and never reaches the repo's provider config over the network.
- A3: `bun run src/index.ts docs check` passes.
- A4: The diff touches exactly the two expected places and nothing else; the config comment matches the new provider name; `.shepherd.yaml` still ends without a trailing newline.

## Risks

- Localhost locality: Splash serves only on the user's machine (127.0.0.1:8001). The previous oMLX config had the same locality assumption, so CI regresses nothing — the gate stages (tests/typecheck/security) never resolve the provider, and the fix loop / AI review are inactive under report-only enforcement.
- Model-id exactness: `kind: openai` requires the model id exactly as the server lists it (`local/qwen4`). If the user renames or swaps the Splash model, this config must be switched again — the failure mode is a provider error at chat time, not a silent misroute.
- Stale-config risk in the other direction: a fresh clone now gets splash → localhost:8001, which is dead for anyone not running Splash. This is inherent to the dogfood config being a local-dev config (the same was true for oMLX); `shepherd init` / `--config` remain the paths for other machines.