# safe-command-redirects: harmless /dev/null redirects in the safe-command list, plus newline hardening

isSafeCommand rejects any command carrying a shell metacharacter — [|;&<>`] — because metacharacters turn a "safe" head word into an arbitrary pipeline. That conservatism has two costs. First, output-discarding redirects are rejected too: `git status 2>/dev/null` writes nothing anywhere, yet fails the whole safe list and routes to ask/deny in unattended runs. Second — and this is a real bypass — the prefix match does not reject newlines: `git status` followed by a newline and an arbitrary command passes the safe list (the character after the prefix is a space), yet run_command executes the string as a shell program, so the second line runs auto-approved. The fix: strip trailing output-discarding redirects to /dev/null before the checks (redirects to real files, pipes, and chains stay unsafe), and add newline and carriage-return to the rejected metacharacter set.

## Goal

Make the safe-command list trustable in both directions: `git status 2>/dev/null` and `bun run test >/dev/null` auto-approve (nothing is written, nothing is piped), while every other metacharacter form — including multi-line commands — stays excluded. The rejected set grows by \n and \r; the /dev/null exemption is end-anchored, exact-target, and repeatable, and the stripped remainder still faces every existing check.

## Requirements

- R1: **Harmless-redirect stripping** (src/permissions/policy.ts). Before the metacharacter and prefix checks, strip trailing output-discarding redirects: tokens matching whitespace + optional fd digit + > + /dev/null at the end of the command (exact /dev/null target, end-anchored), stripped repeatedly so `cmd 2>/dev/null >/dev/null` qualifies. The stripped remainder then faces the unchanged metacharacter check and SAFE_COMMANDS prefix match. Redirects to real files (`> out.txt`), fd redirects (`2>&1`), pipes (`|`), chains (`;`, `&&`, `&`), and backtick/dollar forms stay unsafe exactly as today.
- R2: **Newline hardening** (src/permissions/policy.ts). Add \n and \r to the metacharacter rejection set: a multi-line command is a multi-line shell program under run_command, never safe-list material.
- R3: **Tests** (tests/permissions.test.ts). isSafeCommand: `git status 2>/dev/null` true; `git status >/dev/null` true; `git status 2>/dev/null >/dev/null` true; `git status > out.txt` false; `git status 2>&1` false; `git status 2>/dev/null | grep x` false; `git status 2>/dev/null && evil` false; `git status` + newline + `evil` false; `bash -c "evil" 2>/dev/null` stays hard-denied by the banned-prefix rail (unchanged). Existing safe-list and banned-rail tests pass unchanged.

## Out of scope

- SAFE_COMMANDS contents — the list itself is unchanged.
- Banned-prefix and bare-interpreter rails — untouched; they run on the raw command.
- Config-rule semantics (resource matching, store, persistence) — untouched.
- run_command execution — the tool and its sandbox path are unchanged; this is a policy-matching fix only.
- `2>&1` and other fd redirects — stay unsafe (scope is /dev/null targets only).

## Expected places

- src/permissions/policy.ts
- tests/permissions.test.ts

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green — new redirect and newline tests pass; all existing permission tests pass unchanged. Zero live API calls.
- A3: `bun run src/index.ts docs check` passes.
- A4: The diff touches exactly the two expected places.

## Risks

- Stripping enabling a bypass: a trailing redirect is only exempt when the target is exactly /dev/null and the token is end-anchored — `>/dev/nullx`, `> out.txt`, and mid-command redirects all keep failing the metacharacter check; the stripped remainder still faces the full check.
- Newline hardening rejecting legitimate multi-line commands: intended — multi-line shell programs are never safe-list material; callers split them into separate run_command invocations.
- Quote-blind metacharacter scan: the check is a naive character scan (pre-existing), so quoted metacharacters like `grep ">" file` stay unsafe — conservative by design, unchanged by this bundle.