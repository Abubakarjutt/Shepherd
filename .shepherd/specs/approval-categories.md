# approval-categories: category-level always-allow — command family and all-bash grants, machine-local only

Approval prompts persist per exact command: "always allow" on `cargo build` saves `run_command cargo build`, so the next `cargo test` prompts again, and every new command in a session re-prompts. Users want category-level grants — "always allow bash commands", "always allow cargo commands" — the way the top harnesses offer tool-wide allowances. The existing rails reject resourceless shell allows in config files, correctly: a config typo or a hostile repo config must never grant arbitrary shell. The fix adds category grants WITHOUT weakening that rail: a blanket grant is allowed only as a machine-local rule the user explicitly chose in an interactive TUI session, marked with a `local` flag that config files can never carry, and banned wrappers (`sh -c`, `sudo`, …) stay hard-denied under every rule.

## Goal

Extend `PermissionRule` with a `local` marker — valid only on resourceless `run_command` allow rules inside the machine-local store (`.shepherd/permissions.json`) — and extend the TUI command approval with two category choices: family (the command's first word, e.g. `cargo`) and all-bash. Config parsing keeps rejecting blanket grants AND the marker; the runtime rail honors the marker only for `run_command`; the banned-wrapper hard rail is untouched.

## Requirements

- R1: **`local` marker on PermissionRule** (src/types.ts). Add `local?: boolean` with a doc comment: a marker meaning "machine-local grant explicitly chosen by the user in an interactive session; only such rules may grant all shell commands". Config rules can never carry it (R2 rejects the field there).
- R2: **Parse contexts for the marker** (src/config/index.ts). `PERMISSION_KEYS` gains `"local"`. `parsePermissionRules(raw, path)` gains an optional third argument `opts?: { localStore?: boolean }`. Per-rule validation order: (a) existing action/effect/resource parsing unchanged; (b) `local`, when present, must be `true` — anything else throws ConfigError; (c) config context (no opts): ANY rule carrying `local` throws — the marker is reserved for the machine-local store; (d) localStore context: `local: true` is valid ONLY on a resourceless `run_command` allow rule — a marker on `*`, on a rule with a resource, or on a deny/ask rule throws; (e) the blanket rail (resourceless `run_command` / `*` allow) keeps throwing in BOTH contexts except a marker rule under localStore — in that exception the thrown message names the marker requirement; (f) the banned-wrapper resource rail is unchanged in both contexts; (g) the output rule carries `local: true` through. The config loader call site passes no opts — config behavior is unchanged.
- R3: **Runtime rail honors the marker only** (src/permissions/policy.ts). In `ruleMatches`, a resourceless `run_command` allow rule matches when `rule.action === COMMAND_ACTION && rule.local === true`; a resourceless `*` allow stays rejected; everything else is unchanged. `evaluatePermission`'s banned-wrapper hard rail runs BEFORE the rule loop — wrappers (`sh -c`, `bash -c`, `sudo`, `eval`, …) stay hard-denied even under an all-bash marker rule. Bare `bash`/`sh`/`zsh` are NOT banned prefixes (only wrapper invocations are), so marker/family rules can cover them — that is the user's explicit machine-local choice.
- R4: **Store builders + localStore parse** (src/permissions/store.ts). `loadPermissionRules` and `appendPermissionRule` parse with `{ localStore: true }`; dedupe stays exact (action, resource, effect). Two new exported builders: `ruleForFamilyApproval(request)` — `{ action: "run_command", resource: <first whitespace-separated word of request.resource>, effect: "allow" }`, or `null` when the resource is empty/whitespace-only; `ruleForAllCommands()` — `{ action: "run_command", effect: "allow", local: true }`.
- R5: **Session accepts marker rules** (src/chat/session.ts). `addPermissionRule` parses with `{ localStore: true }` — the live rule set can carry marker rules; misplaced markers still throw ConfigError.
- R6: **TUI category choices** (src/chat/tui.tsx). `resolveApproval`'s choice union extends to `"allow" | "always" | "always-family" | "always-all" | "deny"`; family/all persist via the R4 builders with the same semantics as the existing "always" (persistence failure → loud system item, allow once, NO live rule; success → system item naming the family or "all commands (machine-local)"). Defense in depth: a family/all choice on a non-`run_command` or plan approval resolves as deny with a system note; a family choice whose builder returns `null` (empty resource) allows once without persisting and says so. Key handler: `f`/`F` → always-family (only when the pending approval is a non-plan `run_command` with a non-empty resource), `b`/`B` → always-all (non-plan `run_command`); existing bindings (`y`/`1`, `a`/`2`, `n`/`3`, `Esc`) unchanged. The command-approval display gains two lines: `f` always allow "<first word>" commands — save rule, and `b` always allow all bash commands — save rule (machine-local). `/permissions` rule lines show `(all commands)` for marker rules.
- R7: **README** (README.md). The Permissions bullet gains the two category choices for command prompts (`f` family, `b` all-bash), the machine-local marker, and the unchanged rails: config files still reject resourceless shell allows and the marker, and banned wrappers stay hard-denied under every rule.
- R8: **Mock-only tests** (tests/permissions.test.ts, tests/config.test.ts, tests/permissions-store.test.ts, tests/chat.test.ts). policy: a marker rule allows arbitrary `run_command` resources (interactive → allow); marker-less resourceless `run_command` allow and resourceless `*` allow stay ignored by the runtime rail; banned wrappers are hard-denied under a marker rule; a family rule covers `cargo build`/`cargo test` but not other families. config: `parsePermissionRules` direct — config context rejects any `local` field plus resourceless shell/`*` allows; localStore accepts the marker rule (output carries `local: true`), rejects marker-less blanket grants, markers on `*`/resource/deny rules, and `local: false`; banned-wrapper resources throw in both contexts. store: marker rules append + reload with the marker preserved; resourceless `run_command` allow without the marker throws (existing test unchanged); misplaced markers throw; `ruleForFamilyApproval` extraction incl. `null` for empty/whitespace; `ruleForAllCommands` shape; dedupe of marker rules. chat: `addPermissionRule` accepts a marker rule and `evaluatePermission` honors it in the live set; misplaced markers throw. Zero live API calls.

## Out of scope

- Per-command "always allow" behavior — unchanged.
- The config-file surface — config keeps rejecting blanket grants and the marker; no new config knobs.
- Banned-wrapper grants under any rule — the hard rail is untouched.
- Auto-mode semantics (`modeAutoApproves`) — unchanged.
- File-tool category grants — file tools default-allow in interactive mode and resource-scoped file rules already exist.
- Task runner / gate pipeline permission paths — unchanged; marker rules flow through `loadPermissionRules` like any other persisted rule.
- Continuation behavior after a turn — that is chat-auto-continue's job.

## Expected places

- src/types.ts
- src/config/index.ts
- src/permissions/policy.ts
- src/permissions/store.ts
- src/chat/session.ts
- src/chat/tui.tsx
- tests/permissions.test.ts
- tests/config.test.ts
- tests/permissions-store.test.ts
- tests/chat.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green — every existing test passes unchanged (including permissions-store's resourceless `run_command` allow throw and chat's policy-violating-rule rejection). Zero live API calls.
- A3: `bun run src/index.ts docs check` passes.
- A4: Behavior proof: a marker rule in the live set allows arbitrary commands including bare `bash`, while config-context parsing rejects the same rule; banned wrappers (`sh -c`, `sudo`) are hard-denied under a marker rule; a family rule covers cargo commands but not other families.
- A5: The diff touches exactly the expected places.

## Risks

- The all-bash grant is broad by design — bounded to an explicit interactive choice (marker required), unreachable from config paths (parse rejects), auditable via `/permissions`; banned wrappers stay hard-denied.
- Bare shell binaries (`bash`/`sh`/`zsh` without `-c`) are not banned prefixes — all-bash/family rules can cover them; an interactive shell hangs rather than executes and turn guards bound it — inherent to the user's explicit grant.
- Family matching uses word-boundary prefixes — "cargo" matches `cargo build` but not `cargox`; a family grant covers any command starting with that word.
- The permissions.json format is additive — existing files are unaffected; the marker field appears only on rules saved via the new `f`/`b` choices.
- Last-match-wins in the rule loop is unchanged — a later deny rule can override a marker allow, consistent with existing semantics.