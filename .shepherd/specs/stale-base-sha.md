# stale-base-sha: the gate judges a stale event base once main advances past the PR base

Shepherd's gate resolves its diff base from SHEPHERD_BASE_SHA, which CI sets to `github.event.pull_request.base.sha` — frozen at PR-creation time. Main keeps moving while a PR is open: amendments land, other PRs merge. CI checks out the PR's merge commit (head merged into the CURRENT base head), so `<frozen-base>...HEAD` drags every post-creation main-side change into the "PR diff", and spec + amendment loading via `git show <frozen-base>:<path>` cannot see amendments that landed after creation. That is exactly how PR #53 became unmergeable: amendment #54 landed on main after #53 was created, the gate loaded the unamended spec from the frozen base, and the only way forward was closing #53 and opening a replacement PR — manual, fragile, and invisible in the failure. The fix belongs in base-ref detection: when the event SHA is a strict ancestor of the current base candidate, that candidate IS the base the merge commit was built on — prefer it and record the substitution.

## Goal

Make detectBaseRef self-healing against a fast-forwarded main: when SHEPHERD_BASE_SHA is a strict ancestor of the first existing base candidate (origin/main, origin/master, main, master), return the candidate as the base with source "stale-sha" and the superseded SHA recorded, so spec/amendment loading and the PR diff both run against the current base. Every other case keeps today's behavior exactly — diverged histories, unresolvable SHAs, and repos without a candidate all fall back to the env SHA, fail-closed downstream as before.

## Requirements

- R1: **Stale-base substitution** (src/gates/diff.ts). When SHEPHERD_BASE_SHA is set, walk BASE_REF_CANDIDATES in order; the FIRST candidate that exists decides: if the env SHA is a strict ancestor of that candidate's HEAD, return `{ ref: candidate, source: "stale-sha", superseded: sha }`; otherwise return the env SHA as `{ ref: sha, source: "env-sha" }` unchanged. No candidate exists → env SHA as today. Add `isStrictAncestor` (git merge-base --is-ancestor exiting 0 AND rev-parse showing the two SHAs differ — is-ancestor alone exits 0 for equal revs) and extend the BaseRef source union with "stale-sha" plus an optional `superseded` field. SHEPHERD_BASE_REF and the git-candidate path are untouched — a named ref is current by nature.
- R2: **Substitution log** (src/index.ts). The "base ref:" line names the substitution when source is "stale-sha": the candidate ref, the superseded env SHA, and that the event base is an ancestor of the current base. The none-base line and all other logging are unchanged.
- R3: **Fixture tests** (tests/diff.test.ts). Temp-git-repo tests: (1) env SHA a strict ancestor of local main → substituted base `{ ref: "main", source: "stale-sha", superseded: <sha> }`; (2) env SHA equal to the candidate HEAD → env SHA, source "env-sha"; (3) env SHA on a diverged branch (not an ancestor) → env SHA unchanged; (4) env SHA unresolvable while a candidate exists → env SHA unchanged (downstream git show fails closed); (5) the existing non-git-directory tests keep passing — no candidate means no substitution.

## Out of scope

- The CI workflow (.github/workflows/shepherd-gate.yml) — the event payload stays as-is; the gate handles staleness itself.
- SHEPHERD_BASE_REF semantics — named refs are untouched.
- Loader, spec-conformance, and coverage logic — they consume the base ref exactly as before; only which ref is chosen changes.
- Multi-branch base selection beyond the first-existing-candidate heuristic — a PR whose base is neither main nor master keeps the frozen env SHA (today's behavior).

## Expected places

- src/gates/diff.ts
- src/index.ts
- tests/diff.test.ts

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green — the new fixture tests pass and every existing detectBaseRef test passes unchanged. Zero live API calls.
- A3: `bun run src/index.ts docs check` passes.
- A4: The diff touches exactly the three expected places.

## Risks

- Wrong-base substitution in multi-branch repos: a PR whose base is a non-main branch could see its env SHA replaced by origin/main if that SHA happens to be a strict ancestor. Mitigation: the strict-ancestor requirement plus first-candidate-only comparison; diverged histories (the common multi-branch case) keep the env SHA. This repo is single-branch (main), where the substitution is exactly right.
- Stale local origin/main: a developer with a stale local origin/main and SHEPHERD_BASE_SHA set gets substituted against the stale candidate. Mitigation: substitution requires strict ancestry — a stale candidate that does not contain the SHA keeps the env SHA; the named-ref and git paths behave identically today.
- Unresolvable event SHA (force-pushed away): is-ancestor fails → env SHA kept → downstream git show fails → needs-human. Fail-closed, identical to today.