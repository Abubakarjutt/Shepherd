/**
 * Permission policy — execpolicy-as-config (design §6, OpenCode permission.ts
 * semantics): ordered rules, last-match-wins, unattended `ask` degrades to
 * deny (interactive runs keep the ask and route it to the user — M5), plus
 * two hard rails:
 *
 *  1. Safe-command auto-approval: when no config rule matches, read-only
 *     inspection commands and the repo's own test/typecheck commands are
 *     auto-approved; everything else is denied with feedback.
 *  2. Banned-prefix rails: interpreter/shell wrappers (`sh -c`, `bash -c`,
 *     `node -e`, `eval`, `sudo`, ...) are hard-denied at runtime regardless
 *     of config rules, and config validation rejects rules that would grant
 *     them — a `bash -c "<anything>"` rule is how a policy silently becomes
 *     no policy.
 *
 * Interactive auto modes (Claude Code parity, Shift+Tab in the TUI) may downgrade
 * `ask` decisions — "edits" covers file-edit tools, "bypass" covers everything —
 * but only asks, only interactively: hard rails and unattended semantics never bend.
 */

import type { PermissionDecision, PermissionMode, PermissionRule } from "../types";

/** The tool-name actions the policy understands (must match src/tools names). */
export const COMMAND_ACTION = "run_command";

/**
 * Auto-approved when no config rule matches: read-only inspection commands
 * plus the repo's own test/typecheck commands — the same commands the gates
 * run anyway, so auto-approving them adds no new exposure.
 */
export const SAFE_COMMANDS: readonly string[] = [
  "ls",
  "cat",
  "head",
  "tail",
  "pwd",
  "wc",
  "find",
  "grep",
  "rg",
  "file",
  "stat",
  "du",
  "df",
  "which",
  "date",
  "uname",
  "echo",
  "sort",
  "uniq",
  "cut",
  "tr",
  "diff",
  "git status",
  "git log",
  "git diff",
  "git show",
  "git rev-parse",
  "git branch",
  "git remote",
  "git blame",
  "bun test",
  "bun run test",
  "bunx tsc",
  "npx tsc",
  "tsc --noEmit",
  "npm test",
  "npm run test",
  "yarn test",
  "pnpm test",
];

/**
 * Interpreter/shell-wrapper and privilege-escalation prefixes — hard-denied at
 * runtime regardless of rules; also rejected by config validation.
 */
export const BANNED_COMMAND_PREFIXES: readonly string[] = [
  "sh -c",
  "bash -c",
  "zsh -c",
  "dash -c",
  "ksh -c",
  "fish -c",
  "python -c",
  "python3 -c",
  "node -e",
  "node --eval",
  "node --print",
  "perl -e",
  "ruby -e",
  "php -r",
  "eval ",
  "sudo ",
  "su ",
  "doas ",
];

/** Bare interpreter binaries — a rule whose resource is exactly one of these would grant arbitrary execution. */
export const BARE_INTERPRETERS: readonly string[] = [
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "python",
  "python3",
  "node",
  "bun",
  "deno",
  "perl",
  "ruby",
  "php",
  "eval",
  "sudo",
  "su",
  "doas",
];

/** Word-boundary prefix match: "bun test" matches "bun test" and "bun test --coverage", not "bun testcase". */
function matchesPrefix(command: string, prefix: string): boolean {
  const cmd = command.trim();
  const p = prefix.trim();
  if (cmd === p) return true;
  if (!cmd.startsWith(p)) return false;
  const next = cmd[p.length];
  return next === undefined || next === " " || next === "\t";
}

function firstWord(command: string): string {
  const cmd = command.trim();
  const space = cmd.search(/\s/);
  return space === -1 ? cmd : cmd.slice(0, space);
}

export function isBannedCommand(command: string): boolean {
  const cmd = command.trim();
  return BANNED_COMMAND_PREFIXES.some((prefix) => matchesPrefix(cmd, prefix));
}

// End-anchored trailing output-discarding redirect: whitespace + optional fd
// digit + > + the exact /dev/null target. Repeatedly stripped so
// `cmd 2>/dev/null >/dev/null` qualifies; redirects to real files, fd
// redirects (2>&1), pipes, and chains never match.
const _DEV_NULL_REDIRECT = /\s\d*>\s*\/dev\/null$/;

export function isSafeCommand(command: string): boolean {
  let cmd = command.trim();
  // Output-discarding redirects to /dev/null write nothing anywhere and pipe
  // nothing: strip them so harmless forms like `git status 2>/dev/null` stay
  // safe-list material. The stripped remainder still faces every check below.
  while (_DEV_NULL_REDIRECT.test(cmd)) cmd = cmd.replace(_DEV_NULL_REDIRECT, "").trimEnd();
  // Shell metacharacters turn a "safe" head word into an arbitrary pipeline —
  // conservative denial keeps the auto-approval list trustworthy. Newline and
  // carriage return join the set: run_command executes the string as a shell
  // program, so a multi-line command is a multi-line program, never safe-list
  // material (`git status \nevil` must not auto-approve the second line).
  if (/[|;&<>\n\r`$]/.test(cmd)) return false;
  return SAFE_COMMANDS.some((prefix) => matchesPrefix(cmd, prefix));
}

/** True when a config rule resource would grant a banned interpreter/wrapper form. */
export function isBannedRuleResource(resource: string): boolean {
  const r = resource.trim();
  if (BANNED_COMMAND_PREFIXES.some((prefix) => matchesPrefix(r, prefix))) return true;
  return BARE_INTERPRETERS.includes(firstWord(r)) && r.split(/\s+/).length === 1;
}

function resourceMatches(ruleResource: string, actual: string): boolean {
  if (ruleResource === "*") return true;
  if (actual === ruleResource) return true;
  // Directory-prefix semantics for file paths; word-boundary semantics for commands (handled by caller).
  const normalized = ruleResource.endsWith("/") ? ruleResource.slice(0, -1) : ruleResource;
  return actual.startsWith(normalized + "/");
}

function ruleMatches(rule: PermissionRule, action: string, resource: string): boolean {
  if (rule.action !== "*" && rule.action !== action) return false;
  // Runtime rail: an allow rule that can grant arbitrary shell must name a
  // resource prefix — config validation rejects these, but enforce here too
  // (defense in depth; a future config path must not bypass the rail). The ONE
  // exception (approval-categories): a machine-local rule the user explicitly
  // chose in an interactive session ("always allow all bash") carries the
  // local marker and may grant all run_command resources. Config parsing
  // rejects both the marker and resourceless shell grants, so this branch is
  // unreachable from any config path; "*" stays rejected. The banned-wrapper
  // hard rail in evaluatePermission runs BEFORE the rule loop — wrappers stay
  // hard-denied under a marker rule.
  if (
    rule.effect === "allow" &&
    (rule.action === COMMAND_ACTION || rule.action === "*") &&
    rule.resource === undefined
  ) {
    if (rule.action === COMMAND_ACTION && rule.local === true) return true;
    return false;
  }
  if (rule.resource === undefined) return true;
  if (action === COMMAND_ACTION) return matchesPrefix(resource, rule.resource);
  return resourceMatches(rule.resource, resource);
}

/** Actions the "edits" auto mode approves without prompting (file-edit tools). */
const EDIT_ACTIONS: readonly string[] = ["write_file", "edit_file"];

/**
 * Claude Code-style permission modes (cycled in the TUI with Shift+Tab): does the
 * mode auto-approve `ask` decisions for this action? Modes only exist for
 * interactive sessions — unattended runs ignore them (ask still degrades to
 * deny). Hard rails are never bent by a mode: banned interpreter/shell wrappers
 * stay denied and deny rules stay denied. "plan" restricts capability instead of
 * relaxing approval — it auto-approves nothing (falls through to false), so asks
 * still route to the user.
 */
export function modeAutoApproves(mode: PermissionMode | undefined, action: string): boolean {
  if (mode === "bypass") return true;
  if (mode === "edits") return EDIT_ACTIONS.includes(action);
  return false;
}

/** Cycle order matching Claude Code's Shift+Tab: default → edits → plan → bypass → default. */
export function cyclePermissionMode(mode: PermissionMode): PermissionMode {
  if (mode === "default") return "edits";
  if (mode === "edits") return "plan";
  if (mode === "plan") return "bypass";
  return "default";
}

/** Evaluation context — M5 seam: interactive runs keep `ask` decisions instead of degrading them. */
export interface PolicyContext {
  /** Interactive mode (chat TUI): `ask` decisions are presented to the user rather than degrading to deny. */
  interactive?: boolean;
  /** Permission mode (auto mode): with `interactive`, asks the mode covers are auto-approved instead. */
  mode?: PermissionMode;
}

/** Normalize an auto-mode-downgraded ask into an allow decision, keeping the rule's scope for traceability. */
function modeAllowRule(rule: PermissionRule | undefined, action: string): PermissionRule {
  const out: PermissionRule = { action, effect: "allow" };
  if (rule?.resource !== undefined) out.resource = rule.resource;
  return out;
}

function applyRule(rule: PermissionRule, ctx?: PolicyContext): PermissionDecision {
  if (rule.effect === "allow") return { effect: "allow", rule };
  if (rule.effect === "deny") {
    const scope = rule.resource !== undefined ? `, resource '${rule.resource}'` : "";
    return {
      effect: "deny",
      rule,
      feedback:
        `denied by permission rule (action '${rule.action}'${scope}). Do not retry this; ` +
        "find another way within policy, or stop and report why the task cannot proceed.",
    };
  }
  // effect "ask": interactive runs keep the ask — src/loop/step.ts routes it to the user.
  if (ctx?.interactive === true) return { effect: "ask", rule };
  // Unattended CI has no interactive approver — degrade to deny (shape preserved exactly).
  return { effect: "ask", degradedTo: "deny", reason: "unattended" };
}

/**
 * Evaluate the ordered ruleset (last-match-wins). When no rule matches, fall
 * back to built-in defaults: file tools are allowed (workspace-scoped
 * separately, in src/tools), commands must be in the safe list.
 */
export function evaluatePermission(
  rules: readonly PermissionRule[],
  action: string,
  resource: string,
  ctx?: PolicyContext,
): PermissionDecision {
  // Hard rail: interpreter/shell wrappers are never allowed, rules or no rules.
  if (action === COMMAND_ACTION && isBannedCommand(resource)) {
    return {
      effect: "deny",
      rule: { action: COMMAND_ACTION, effect: "deny" },
      feedback:
        "command uses a banned interpreter/shell wrapper (sh -c / bash -c / node -e / eval / sudo ...). " +
        "Shepherd policy never allows these forms — run the underlying command directly.",
    };
  }

  let decision: PermissionDecision | null = null;
  for (const rule of rules) {
    if (ruleMatches(rule, action, resource)) decision = applyRule(rule, ctx);
  }
  // Auto-mode downgrade (Claude Code style): an interactive session in edits/bypass
  // mode approves `ask` decisions the mode covers — ONLY asks. Deny decisions, the
  // banned-wrapper rail above, and unattended degradation are never mode-affected.
  if (
    decision !== null &&
    decision.effect === "ask" &&
    ctx?.interactive === true &&
    modeAutoApproves(ctx.mode, action)
  ) {
    return { effect: "allow", rule: modeAllowRule(decision.rule, action) };
  }
  if (decision !== null) return decision;

  // No config rule matched → built-in defaults.
  if (action === COMMAND_ACTION) {
    if (isSafeCommand(resource)) {
      return { effect: "allow", rule: { action: COMMAND_ACTION, resource: "<safe-command-list>", effect: "allow" } };
    }
    // Interactive harness: unknown commands are presented to the user instead
    // of hard-denied — the banned-wrapper rail above still applies in both modes.
    if (ctx?.interactive === true) {
      // bypass auto-approves these too; edits does not (commands still ask).
      if (modeAutoApproves(ctx.mode, action)) {
        return { effect: "allow", rule: { action, resource: "<auto-mode>", effect: "allow" } };
      }
      return { effect: "ask" };
    }
    return {
      effect: "deny",
      rule: { action: COMMAND_ACTION, resource: "<safe-command-list>", effect: "deny" },
      feedback:
        "command is not in the safe-command list (read-only inspection and repo test/typecheck commands) " +
        "and no config permission rule matched. Add an explicit allow rule in .shepherd.yaml to permit it.",
    };
  }
  // File tools default-allow; workspace confinement is enforced by src/tools path resolution.
  return { effect: "allow", rule: { action, effect: "allow" } };
}

/** CorrectedError-style feedback for a non-allow decision (fed back to the model as an is_error tool result). */
export function decisionFeedback(decision: PermissionDecision): string {
  if (decision.effect === "allow") return "";
  if (decision.effect === "deny") return decision.feedback;
  return decision.degradedTo !== undefined
    ? "action requires interactive approval, which is unavailable in unattended CI runs (degraded to deny)"
    : "action requires user approval — approval was not granted (treated as denied)";
}