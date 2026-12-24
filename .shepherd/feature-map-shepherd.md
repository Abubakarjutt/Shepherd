# feature-map-shepherd

Entry-point map for Shepherd: what exists, how a user reaches it, and the concrete traps. Every entry point below is driven per `.shepherd/skills/verify-shepherd.md`.

## Sub-features

- chat — interactive TUI coding harness: workspace tools, permission policy, approval seam, `--print` one-shot, `--resume` saved sessions.
- task — autonomous task runner: decomposes a goal into a todo checklist, continues turns, verifies completion with the configured gates; unresolved paths exit 2 (needs-human), fail-closed.
- gate — mandatory verification pipeline (tests/typecheck/security/docs stages), GateVerdict JSON, GitHub check posting, bounded auto-fix loop under enforce.
- init — starter config writer: project `.shepherd.yaml`, or `--global` `~/.shepherd.yaml`.
- override — records a human override downgrading a fail verdict for a commit (`<40-char-sha> <reason> --approver`).
- audit — replays a run's durable rollout (`.shepherd/runs/`) and verifies the recorded verdict against the evidence it contains.
- index — AST code index (`build|check`), incremental; chat/fix tools query it via find_code / file_api / trace_calls / repo_map.
- docs — docs-driven development: `init` scaffolds the PRD/DESIGN/PLAN docset, `check` validates structure (exit 1 on docset problems, 3 on config error).
- lint-skills — lints every discovered skill (builtin, workspace, and Claude Code skill directories); exit 1 on any error-level issue.
- retro — session retrospective; `--meditate` audits recorded principles, `--prune` acts on the findings, `--apply-proposals` writes skill edits to `.shepherd/skills/`.
- ablate — prose-ablation audit of agent-facing docs; `--apply` deletes candidate sections in place.
- eval — pressure / routing / ablation suites; structural validation free, `--live` user-gated with a fail-closed pre-registration.
- auth — OAuth provider flows (`login|status|logout`); tokens in the macOS keychain or a workspace-bound encrypted file.

## How to get to it (user POV)

- From a clone: `bun run src/index.ts <command>` at the repo root — Bun is the only runtime dependency.
- Installed: `npm install -g shepherd-gate`, then `shepherd <command>` from any directory; without a project config the global `~/.shepherd.yaml` is the fallback (`shepherd init --global`).
- In CI: the hardened GitHub Action (`.github/workflows/shepherd-gate.yml`; example workflow: `docs/example-workflow.yml`) runs the gate on every pull request and posts the verdict as a check.

## Driving it with shepherd

- `shepherd gate` — full pipeline; verdict JSON on stdout, human logs on stderr; exit 0 pass · 1 fail · 2 needs-human · 3 config/usage.
- `shepherd chat --print "<prompt>"` — one headless turn through the configured provider (needs a reachable provider; `--config <path>` overrides).
- `shepherd task "<goal>"` — autonomous run verified by gates; `--no-verify` skips gate verification, stated plainly.
- `shepherd eval pressure` — structural suite validation (free); `--live --providers <keys>` spends model calls under pre-registration.
- `shepherd lint-skills` — zero errors before commit; `shepherd docs check` — docset structure; `shepherd index check` — index freshness (exit 3 when stale).
- `shepherd audit --latest` — replay the most recent run's evidence; `shepherd retro` — write the session retrospective.

## Gotchas

- Tests: `bun run test`, never bare `bun test` — discovery must ignore `research/**` (third-party clones; bun test discovery does not respect .gitignore).
- `eval` and `lint-skills` are skill-sensitive: a real `~/.claude/skills` directory shadows builtins and can contaminate protocol checks — use an isolated HOME for deterministic runs.
- Exit codes are load-bearing: 0 pass · 1 fail · 2 needs-human · 3 config/internal/usage — scripts must branch on them, not on prose.
- Provider config: `entry.model` beats `defaultModel`; kind `openai` requires the model id exactly as the server lists it (`GET {baseUrl}/models`); the per-request timeout is 10 minutes for slow local generation.
- Gate verdicts post as the `shepherd-gate` check-run; a second `gate` check-run can read null while in flight — read the verdict, not the placeholder.
- `.shepherd/skills/` and `.shepherd/retros/` are committed project state; `.shepherd/runs/`, `sessions/`, `index/`, `overrides.jsonl` are gitignored.
- docs/spec files carry no trailing newline — `tail -c 1 | xxd` must show `2e`.
- A workspace skill without pressure cases yields an eval note ("no pressure cases for: <skill>") — a note, not a failure; the suite still validates clean.