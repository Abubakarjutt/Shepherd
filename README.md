# Shepherd

A verification-first CI PR-gate harness. **The model proposes; the verifier decides.**
Shepherd runs mandatory quality gates on every pull request and posts a machine-readable
verdict, so code can ship to `main` without human review — when the gates say so.

Unlike general-purpose coding harnesses (OpenCode, Codex CLI, Crush — all of which treat
verification as advisory or optional), Shepherd's gates are **blocking** and its verdict is
the single authoritative terminal event of a run.

- Blueprint: [`docs/design.md`](docs/design.md)
- Example config: [`.shepherd.example.yaml`](.shepherd.example.yaml)
- Example workflow: [`docs/example-workflow.yml`](docs/example-workflow.yml)

## Status

| Milestone | Scope | State |
|---|---|---|
| M0 | Scaffold: types, config skeleton, design doc | done |
| M1 | Deterministic gate runner (tests/lint/typecheck/build + secret scan) in Docker sandbox; verdict JSON + exit codes; GitHub check posting; report-only mode | **done** |
| M2 | Agent fix loop (bounded), Anthropic Messages provider, enforcement mode wiring | **done** |
| M3 | Coverage thresholds, AI review, change-specs | **done** |
| M4 | Audit/replay, overrides, advanced tests (fuzz/property/mutation), hooks engine, hardened Action | **done** |

## Quickstart

```sh
bun install
bun run src/index.ts init        # writes .shepherd.yaml
bun run src/index.ts gate        # runs the gates, prints the verdict
```

`shepherd gate` prints a machine-readable `GateVerdict` JSON on **stdout** (human logs go to
**stderr**), and exits with:

| Exit | Verdict | Meaning |
|---|---|---|
| 0 | `pass` | all gates passed |
| 1 | `fail` | at least one gate failed |
| 2 | `needs-human` | a gate errored (timeout, missing toolchain…) or nothing is configured — route to a human, never treat as pass |
| 3 | — | config/internal/usage error |

Sandboxing: gates run in a throwaway Docker container by default (`--network none`, workspace
mounted at `/workspace`). `--sandbox local` runs directly on the runner for development.

## Auto-fix loop (M2)

When gates fail and the config sets `enforcement: enforce` with a configured provider, Shepherd
runs a **bounded agent fix loop** on the same runner:

1. The failed gate evidence (stage, status, exit code, truncated output) is injected into a fix
   prompt that forbids gaming the gates — the agent is told never to weaken, delete, skip, or
   rewrite tests, and never to touch `.shepherd.yaml`.
2. The agent works with four workspace tools (`read_file`, `write_file`, `edit_file`,
   `run_command`) under a permission policy: shell wrappers (`sh -c`, `bash -c`, `node -e`,
   `eval`, `sudo`) are hard-denied, blanket shell allows are rejected at config validation, and
   unsafe commands need an explicit allow rule.
3. After each iteration **the harness re-runs the gates itself** and re-assembles the verdict from
   fresh evidence — the agent's word is never trusted. A loop that exhausts its iterations, hits
   a guard, or errors never silently passes.
4. Guards bound every run: max iterations, repeated-tool-call detection, token budget, wall-clock
   timeout, and `max_tokens`/`pause_turn` retry caps.

Provider: Anthropic Messages API via the official `@anthropic-ai/sdk` (default model
`claude-opus-5-5`, streaming, adaptive thinking). The API key is read from the env var named by
`providers.<name>.apiKeyEnv` (default `ANTHROPIC_API_KEY`) — never hardcoded. Server-side
fallbacks are **enabled** (`fallbacks: "default"` + the `server-side-fallback-2026-07-01` beta
header): if the primary model is overloaded, the request is served by a fallback model
transparently.

Without a provider, or with `enforcement: report-only`, the fix loop is skipped and the verdict
says exactly why (`auto-fix skipped: …` / `auto-fix unavailable: …`). `--no-fix` skips the block
entirely.

## Verification gates (M3)

**Coverage gate (G3).** `gates.coverage` runs your coverage command and measures the result
against `minOverall` (overall line coverage) and `minDiff` (changed-lines coverage). Data is
read, in priority order, from istanbul `coverage/coverage-summary.json`, lcov `LF/LH` sums
(`coverage/lcov.info` or `lcov.info`), or istanbul-style percentage text in the command output.
Diff coverage measures the lines the PR adds against the base ref using lcov `DA` records:
changed lines with no DA record (comments, blanks, declarations) are not coverable and ignored;
zero coverable changed lines passes vacuously, noted in the evidence. A coverage command that
exits non-zero fails the gate; one that exits 0 but produces no parseable data errors →
`needs-human` — never a silent pass.

**AI review gate (G4).** `gates.aiReview` makes **one** model call (no tools) against the PR
diff and explicit criteria, and maps the strict JSON verdict: `pass` → pass, `fail` → fail with
the findings as evidence, `uncertain` → `needs-human` (the PRGate principle: *when unsure,
don't say Blocked* — route to a person). Unparseable responses, provider errors, and missing
API keys are transparent errors, never silent passes. When a change spec is loaded, a
`spec compliance` criterion is appended automatically.

**Change specs (G0).** Put a spec at `.shepherd/specs/<id>.md` — six headings in a fixed order
(Goal, Requirements, Out of scope, Expected places, Acceptance checks, Risks), ported from
PRGate's spec semantics — and name it in the PR description as `Spec: <id>`. The workflow
extracts that line into `SHEPHERD_SPEC`; Shepherd loads the spec **from the base ref** when one
is known (via `git show`), so a PR branch cannot tamper with the spec it is reviewed against.
Amendments (`<id>.amend-1.md`, …) add or replace items in place; a bare `status: done` line
closes the spec. A missing or unparseable spec errors the ingest stage → `needs-human`.

## Audit, overrides & hooks (M4)

**Durable rollout + replay audit.** Every gate run appends one JSON event per line to
`.shepherd/runs/<runId>.jsonl`, ending with the terminal verdict event carrying the full
GateVerdict document. The file is append-only: strict reads reject a corrupted or edited line —
the history is the trust anchor. `shepherd audit --latest` (or `--run <runId>`) replays the
rollout and checks seven invariants: readable history, first event, run-id consistency, terminal
verdict, verdict document, head-sha consistency, and **replay-matches** — the recorded verdict
recomputed from the evidence alone. Only `pass` is a trust claim, so a tampered `fail → pass`
document fails the audit (exit 3) while a recorded `fail` is re-verified directionally. Exits 0
when the rollout verifies, 3 when it doesn't.

**Overrides (PRGate pattern).** A fail verdict for a specific commit can be downgraded by a
named, config-listed approver:

```sh
bun run src/index.ts override <40-char-sha> "flaky test, root cause tracked" --approver alice
```

The record is appended to `.shepherd/overrides.jsonl` with approver, reason, sha (lowercased),
and timestamp; the next gate run for that sha exits 0 with `verdict.override` and the reason
appended (`override: alice — …`), and the rollout carries an `override.applied` event the audit
sees. Validation is fail-closed: unknown approvers, missing `approvers` config, malformed sha,
and empty reasons are all refused (exit 3).

**Run-level hooks (Claude Code-compatible protocol).** `hooks.preGate` and `hooks.postGate`
take a list of `{command, timeoutMs}` entries; each command receives the run context as JSON on
stdin and decides by exit code: **0 allow · 2 deny · 49 halt · anything else (including
timeout) error**. Aggregation is `halt > deny > error > allow`. Pre-gate hooks gate the pipeline:
deny fails the run, halt skips the pipeline entirely (`needs-human`), error routes to a human —
a hook that could not run is never a silent pass. Post-gate hooks run after the verdict is
recorded and **cannot change it** — annotation only, recorded in the rollout.

**Advanced testing.** `gates.advanced` runs any fuzz/property/mutation command as an evidence
stage (`advanced-tests`), same fail-closed semantics as the other command gates.

**Hardened Action.** `action.yml` pins `oven-sh/setup-bun` to a commit SHA (a moving tag is not
a trust anchor), installs with `--frozen-lockfile --ignore-scripts` (no dependency lifecycle
scripts executed), and the example workflow documents pinning `actions/checkout` and Shepherd
itself the same way.

## CI usage

Add the example workflow to your repository, require the `shepherd-gate` status check in
branch protection, and stage with `mode: report-only` before flipping to `enforce`.

## License

MIT. Research notes in `research/` study OpenCode (MIT), Codex CLI (Apache-2.0), and Crush
(FSL-1.1-MIT) — ideas and patterns only; no third-party source is vendored here.