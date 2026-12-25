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
 * Both rails judge every command in a chained line, not just the first word.
 *
 * Interactive auto modes (Claude Code parity, Shift+Tab in the TUI) may downgrade
 * `ask` decisions — "edits" covers file-edit tools, "bypass" covers everything —
 * but only asks, only interactively: hard rails and unattended semantics never bend.
 */

import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";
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
  "npm test",
  "npm run test",
  "yarn test",
  "pnpm test",
];

/** Auto-approved only exactly as written: tsc's flags and @response files can write anywhere. */
const EXACT_COMMANDS: readonly string[] = ["tsc --noEmit", "bunx tsc --noEmit", "npx tsc --noEmit"];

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
  "bun -e",
  "deno eval",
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

/**
 * Split a command line into the simple commands a shell would run: on
 * `; & | newline ( )` and command substitutions, ignoring operators inside quotes.
 */
function commandSegments(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  const cut = (): void => {
    if (cur.trim() !== "") out.push(cur.trim());
    cur = "";
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i] ?? "";
    if (c === "\\" && quote !== "'") {
      cur += c + (command[++i] ?? "");
    } else if (quote === "'") {
      if (c === "'") quote = null;
      cur += c;
    } else if (c === "`" || (c === "$" && command[i + 1] === "(")) {
      cut();
      if (c === "$") i++;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      cur += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      cur += c;
    } else if (";&|\n\r()".includes(c)) {
      cut();
    } else {
      cur += c;
    }
  }
  cut();
  return out;
}

/** Words of one simple command with quoting and backslashes removed. */
function words(segment: string): string[] {
  return segment
    .split(/\s+/)
    .map((w) => w.replace(/["'\\]/g, ""))
    .filter((w) => w !== "");
}

/**
 * A simple command as the rails see it: leading assignments and pass-through
 * launchers dropped, the program reduced to its basename, single spaces.
 */
function normalizeSegment(segment: string): string {
  const w = words(segment);
  while (w.length > 0 && /^(?:[A-Za-z_]\w*=.*|env|command|exec|nohup|time|\{|!|then|do|else)$/.test(w[0] ?? "")) {
    w.shift();
  }
  const head = w[0];
  if (head !== undefined) w[0] = head.slice(head.lastIndexOf("/") + 1);
  return w.join(" ");
}

/** Wrapper forms a prefix list cannot express: clustered flags (`-lc`) and versioned binaries. */
const WRAPPER_PATTERNS: readonly RegExp[] = [
  /^(?:sh|bash|zsh|dash|ksh|fish)(?: -\S+)* -[a-zA-Z]*c(?: |$)/,
  /^python[\d.]*(?: -\S+)* -[a-zA-Z]*c/,
  /^(?:node|bun)(?: -\S+)* (?:-e|-p|--eval|--print)(?:[ =]|$)/,
  /^deno eval(?: |$)/,
];

export function isBannedCommand(command: string): boolean {
  return commandSegments(command).some((segment) => {
    const cmd = normalizeSegment(segment);
    return (
      BANNED_COMMAND_PREFIXES.some((prefix) => matchesPrefix(cmd, prefix)) ||
      WRAPPER_PATTERNS.some((re) => re.test(cmd))
    );
  });
}

// End-anchored trailing output-discarding redirect: whitespace + optional fd
// digit + > + the exact /dev/null target. Repeatedly stripped so
// `cmd 2>/dev/null >/dev/null` qualifies; redirects to real files, fd
// redirects (2>&1), pipes, and chains never match.
const _DEV_NULL_REDIRECT = /\s\d*>\s*\/dev\/null$/;

const SORT_LONG =
  /^--(?:reverse|unique|numeric-sort|ignore-case|human-numeric-sort|version-sort|stable|check|key=.*|field-separator=.*)$/;

/** Whether a long option is `name` or an abbreviation GNU tools would accept for it. */
function abbreviates(arg: string, ...names: string[]): boolean {
  const flag = arg.split("=")[0] ?? "";
  return flag.length > 2 && flag.startsWith("--") && names.some((name) => name.startsWith(flag));
}

/** Arguments that make an otherwise read-only safe-list command write or execute. */
function hasMutatingArgs(command: string): boolean {
  const w = words(command);
  const [head, sub] = w;
  const args = w.slice(1);
  if (head === undefined) return false;
  if (head === "find") return args.some((a) => /^-(?:delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/.test(a));
  // Long options abbreviate, so sort's are allow-listed; -o writes, -T picks a write directory.
  if (head === "sort") {
    return args.some((a) => (a.startsWith("--") ? a !== "--" && !SORT_LONG.test(a) : /^-[a-zA-Z]*[oT]/.test(a)));
  }
  if (head === "file") return args.some((a) => /^-[^-]*C/.test(a) || abbreviates(a, "--compile"));
  if (head === "rg") return args.some((a) => /^--(?:pre(?:=|$)|hostname-bin)/.test(a));
  if (head === "date") return args.some((a) => /^(?:-s|--s)/.test(a) || /^\d/.test(a));
  // The word after the input is the output file, even one that starts with a dash.
  if (head === "uniq") {
    const input = args.findIndex((a) => a === "-" || !a.startsWith("-"));
    return input !== -1 && input < args.length - 1;
  }
  if (head !== "git") return false;
  const rest = w.slice(2);
  if (rest.some((a) => abbreviates(a, "--output") || abbreviates(a, "--ext-diff") || /^--output/.test(a))) return true;
  if (sub === "branch") {
    const listing = /^(?:-a|-r|-v|-vv|--all|--remotes|--verbose|--list|--show-current|--contains|--merged|--no-merged|--sort=.*)$/;
    const takesPattern = rest.some((a) => /^(?:--list|--contains|--merged|--no-merged)$/.test(a));
    return rest.some((a) => (a.startsWith("-") ? !listing.test(a) : !takesPattern));
  }
  if (sub === "remote") {
    const verb = rest.find((a) => !a.startsWith("-"));
    return verb !== undefined && verb !== "show" && verb !== "get-url";
  }
  return false;
}

/** Words as the shell splits them: quotes group, quotes and backslashes are removed. */
function shellWords(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let open = false;
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i] ?? "";
    // Inside double quotes a backslash escapes only these; otherwise it is kept.
    if (c === "\\" && quote !== "'" && (quote === null || /["\\$`]/.test(command[i + 1] ?? ""))) {
      cur += command[++i] ?? "";
      open = true;
    } else if (quote !== null) {
      if (c === quote) quote = null;
      else cur += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      open = true;
    } else if (c === " " || c === "\t") {
      if (open) out.push(cur);
      cur = "";
      open = false;
    } else {
      cur += c;
      open = true;
    }
  }
  if (open) out.push(cur);
  return out;
}

/** Short flags and long options that make a command follow symlinks, or read file names from a file. */
const FOLLOWING_FLAGS: Readonly<Record<string, { short?: RegExp; long: string[] }>> = {
  grep: { short: /^-[^-]*[RS]/, long: ["--dereference-recursive"] },
  rg: { short: /^-[^-]*L/, long: ["--follow"] },
  find: { short: /^(?:-[a-zA-Z]*[HL][a-zA-Z]*$|-follow$|-files0-from)/, long: [] },
  du: { short: /^-[^-]*[HL]/, long: ["--dereference", "--dereference-args", "--files0-from"] },
  ls: { short: /^-[^-]*L/, long: ["--dereference"] },
  diff: { short: /^-[^-]*[rN]/, long: ["--recursive", "--new-file"] },
  file: { short: /^-[^-]*f/, long: ["--files-from"] },
  wc: { long: ["--files0-from"] },
  sort: { long: ["--files0-from"] },
};

function isDirectory(root: string, path: string): boolean {
  try {
    return statSync(resolve(root, path)).isDirectory();
  } catch {
    return false;
  }
}

/** Whether an existing path resolves (through symlinks) to somewhere outside the root. */
function resolvesOutside(root: string, path: string): boolean {
  let real: string;
  try {
    real = realpathSync(resolve(root, path));
  } catch {
    // Missing is harmless. Present but unresolvable (Bun fails on a backslash
    // in a name) cannot be vouched for.
    try {
      lstatSync(resolve(root, path));
      return true;
    } catch {
      return false;
    }
  }
  const rel = relative(realpathSync(root), real);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/** Whether the shell would expand a filename pattern: `*`, `?` or `[` outside quotes. */
function hasUnquotedGlob(command: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i] ?? "";
    if (c === "\\" && quote !== "'") i++;
    else if (quote !== null) {
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "*" || c === "?" || c === "[") return true;
  }
  return false;
}

/**
 * Whether a command may read outside the workspace: by naming such a path, by
 * shell expansion, or through a symlink. Those need a yes. Expansion is never
 * predicted: what a pattern or brace turns into (a flag included) is the shell's
 * to decide.
 */
function leavesWorkspace(command: string, root: string): boolean {
  if (command.includes("{") || hasUnquotedGlob(command)) return true;
  const [head, ...args] = shellWords(command);
  const following = head === undefined ? undefined : FOLLOWING_FLAGS[head];
  if (following !== undefined && args.some((a) => following.short?.test(a) || abbreviates(a, ...following.long))) {
    return true;
  }
  // diff follows the links inside a directory it compares.
  if (head === "diff" && args.some((a) => isDirectory(root, a.slice(a.indexOf("=") + 1)))) return true;
  return args
    .flatMap((w) => {
      // A leading dash does not make a word a flag (BSD tools stop at the first
      // operand), and a flag may carry its path attached.
      const attached = /^-[^-]/.test(w) ? Array.from(w, (_, i) => w.slice(i + 1)) : [];
      return [w, w.slice(w.indexOf("=") + 1), ...attached];
    })
    .some((w) => {
      if (w.startsWith("~") || w.split("/").includes("..")) return true;
      if (w === "" || w === "/dev/null") return false;
      return w.startsWith("/") || resolvesOutside(root, w);
    });
}

/** Drop redirects that write nothing to disk, so they don't count as shell control. */
function stripHarmlessRedirects(command: string): string {
  let cmd = command.trim();
  const harmless = /\s(?:\d*>\s*\/dev\/null|2>&1)$/;
  while (harmless.test(cmd)) cmd = cmd.replace(harmless, "").trimEnd();
  return cmd;
}

export function isSafeCommand(command: string, root: string = process.cwd()): boolean {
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
  if (EXACT_COMMANDS.includes(cmd)) return true;
  return SAFE_COMMANDS.some((prefix) => matchesPrefix(cmd, prefix)) && !hasMutatingArgs(cmd) && !leavesWorkspace(cmd, root);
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
  if (action === COMMAND_ACTION) return commandRuleMatches(rule.effect, rule.resource, resource);
  if (!PATH_ACTIONS.includes(action)) return resourceMatches(rule.resource, resource);
  const path = posix.normalize(resource);
  const scope = posix.normalize(rule.resource);
  // Restrictive rules ignore case: the default macOS filesystem does too.
  return rule.effect === "allow"
    ? resourceMatches(scope, path)
    : resourceMatches(scope.toLowerCase(), path.toLowerCase());
}

/**
 * A prefix grant covers one command, never a chain riding behind it (an exact
 * match still covers a chain the rule spells out). Deny and ask rules look at
 * every command in the line.
 */
function commandRuleMatches(effect: PermissionRule["effect"], scope: string, command: string): boolean {
  if (effect === "allow") {
    if (command.trim() === scope.trim()) return true;
    if (/[|;&<>\n\r`$]/.test(stripHarmlessRedirects(command))) return false;
    return matchesPrefix(command, scope);
  }
  const wanted = scope.trim().replace(/\s+/g, " ");
  return (
    matchesPrefix(command, scope) ||
    commandSegments(command).some((segment) => matchesPrefix(normalizeSegment(segment), wanted))
  );
}

/** Redirects that put nothing on disk, wherever they sit in a line. */
const DISCARDS = /(^|\s)(?:(?:\d*|&)>\s*\/dev\/null|2>&1|>&2)(?=$|[\s;|&])/g;

/**
 * The simple commands of a line, or null when it cannot be vouched for part by
 * part: a redirect, substitution, variable, subshell, group, second line or
 * unclosed quote can run or write something no part names.
 */
function plainSegments(command: string): string[] | null {
  const line = command.trim().replace(DISCARDS, "$1").trim();
  if (/[\n\r]/.test(line)) return null;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] ?? "";
    if (quote === "'") {
      if (c === "'") quote = null;
    } else if (c === "\\") i++;
    else if (c === "`" || c === "$") return null;
    else if (quote === '"') {
      if (c === '"') quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if ("<>(){}".includes(c)) return null;
  }
  return quote === null ? commandSegments(line) : null;
}

/** Whether one rule speaks about one simple command. */
function ruleCoversSegment(rule: PermissionRule, segment: string): boolean {
  if (rule.action !== "*" && rule.action !== COMMAND_ACTION) return false;
  if (rule.effect !== "allow") return ruleMatches(rule, COMMAND_ACTION, segment);
  if (rule.resource === undefined) return rule.action === COMMAND_ACTION && rule.local === true;
  return matchesPrefix(segment, rule.resource);
}

/** The segments neither an allow rule nor the safe list lets through. */
function uncoveredSegments(rules: readonly PermissionRule[], segments: readonly string[], root: string): string[] {
  const out: string[] = [];
  // Where a later part may be running: a `cd` adds to this, or makes it unknown.
  let dirs = [root];
  let lost = false;
  for (const segment of segments) {
    let last: PermissionRule | undefined;
    for (const rule of rules) if (ruleCoversSegment(rule, segment)) last = rule;
    const covered =
      last !== undefined ? last.effect === "allow" : !lost && dirs.every((dir) => isSafeCommand(segment, dir));
    if (!covered) out.push(segment);
    const [head, ...args] = shellWords(normalizeSegment(segment));
    if (head !== "cd" && head !== "pushd" && head !== "popd") continue;
    const target = head === "cd" && args.length === 1 ? (args[0] ?? "") : "";
    // Only a plain folder inside the workspace keeps the safe list meaningful.
    if (/^[\w.][\w./-]*$/.test(target) && !target.split("/").includes("..") && !resolvesOutside(root, target)) {
      dirs = [...dirs, ...dirs.map((dir) => resolve(dir, target))];
    } else lost = true;
  }
  return out;
}

/** Words that run or wrap other commands: a rule for one would cover anything. */
const NOT_A_PROGRAM = /^(?:for|while|until|if|then|else|elif|fi|do|done|case|esac|function|select|env|exec|command|builtin|nohup|time|xargs)$/;

/**
 * The words "don't ask again" would save for a command line: the first word of
 * each part not yet allowed. Empty when saving words cannot stop the question.
 */
export function uncoveredFamilies(rules: readonly PermissionRule[], command: string, root: string = process.cwd()): string[] {
  const segments = plainSegments(command);
  if (segments === null || isBannedCommand(command)) return [];
  const pending = segments.length > 1 ? uncoveredSegments(rules, segments, root) : segments;
  const families = [...new Set(pending.map(firstWord))];
  const savable = families.every((f) => /^[\w./-]+$/.test(f) && !NOT_A_PROGRAM.test(f) && !isBannedRuleResource(f));
  return savable ? families : [];
}

/** Actions whose resource is a workspace path. */
const PATH_ACTIONS: readonly string[] = ["read_file", "write_file", "edit_file"];

/** Where a write would land: symlinks followed (dangling ones too), relative to the root. */
function writeTarget(root: string, resource: string): string {
  const base = realpathSync(root);
  let current = base;
  const parts = resource.split("/");
  for (let hops = 0; parts.length > 0 && hops < 40; ) {
    const next = resolve(current, parts.shift() ?? "");
    let link: string | null = null;
    try {
      if (lstatSync(next).isSymbolicLink()) link = readlinkSync(next);
    } catch {
      // does not exist yet
    }
    if (link === null) {
      current = next;
      continue;
    }
    hops++;
    if (isAbsolute(link)) current = sep;
    parts.unshift(...link.split("/"));
  }
  return relative(base, current);
}

/** The spellings a written path is judged by: as given, and where it resolves. */
export function writtenPaths(resource: string, root: string): string[] {
  const forms = [resource];
  try {
    // Both readings of "..": as the OS walks it, and collapsed first as the tools do.
    forms.push(writeTarget(root, resource), writeTarget(root, posix.normalize(resource)));
  } catch {
    // an unreadable root: the given spelling still counts
  }
  // Upper then lower: APFS folds "ſ" to "s", which toLowerCase alone leaves.
  return forms.map((f) => posix.normalize(f).replace(/\/+$/, "").toUpperCase().toLowerCase());
}

/**
 * Harness state a tool call must never write: the grant and override stores
 * (an agent could approve itself), session logs (they record what the person
 * said) and git internals (hooks execute).
 */
function isProtectedPath(path: string): boolean {
  return (
    path === ".shepherd/permissions.json" ||
    path === ".shepherd/overrides.jsonl" ||
    path.startsWith(".shepherd/sessions/") ||
    path.split("/").includes(".git")
  );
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

/** Cycle order of Shift+Tab: default → edits → plan → auto → bypass → default. */
export function cyclePermissionMode(mode: PermissionMode): PermissionMode {
  if (mode === "default") return "edits";
  if (mode === "edits") return "plan";
  if (mode === "plan") return "auto";
  if (mode === "auto") return "bypass";
  return "default";
}

/** Evaluation context — M5 seam: interactive runs keep `ask` decisions instead of degrading them. */
export interface PolicyContext {
  /** Interactive mode (chat TUI): `ask` decisions are presented to the user rather than degrading to deny. */
  interactive?: boolean;
  /** Permission mode (auto mode): with `interactive`, asks the mode covers are auto-approved instead. */
  mode?: PermissionMode;
  /** The workspace commands run in; symlinks are resolved against it. */
  cwd?: string;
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

  const writes = EDIT_ACTIONS.includes(action);
  const written = writes ? writtenPaths(resource, ctx?.cwd ?? process.cwd()) : [];
  if (written.some(isProtectedPath)) {
    return {
      effect: "deny",
      rule: { action, effect: "deny" },
      feedback:
        "this path holds harness permissions, override records or git internals — tool calls never write it. " +
        "Ask the user to make the change themselves.",
    };
  }

  let decision: PermissionDecision | null = null;
  for (const rule of rules) {
    if (ruleMatches(rule, action, resource)) decision = applyRule(rule, ctx);
  }
  // A chain is allowed when every command in it is. Interactive only: unattended
  // runs keep refusing chains. An ask written for the chain as a whole still asks.
  if (action === COMMAND_ACTION && ctx?.interactive === true && (decision === null || decision.effect === "ask")) {
    const segments = plainSegments(resource);
    const asking = decision !== null && "rule" in decision ? decision.rule : undefined;
    if (
      segments !== null &&
      segments.length > 1 &&
      (asking === undefined || segments.some((segment) => ruleCoversSegment(asking, segment))) &&
      uncoveredSegments(rules, segments, ctx.cwd ?? process.cwd()).length === 0
    ) {
      return { effect: "allow", rule: { action, resource: "<every part allowed>", effect: "allow" } };
    }
  }
  // exit_plan_mode is itself the approval prompt; asking first would ask twice.
  if (decision !== null && decision.effect === "ask" && action === "exit_plan_mode") {
    return { effect: "allow", rule: { action, effect: "allow" } };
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
    if (isSafeCommand(resource, ctx?.cwd)) {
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
  // The config declares hooks, plugins and permission rules: changing it needs a yes.
  if (written.includes(".shepherd.yaml")) {
    if (ctx?.interactive !== true) {
      return { effect: "ask", degradedTo: "deny", reason: "unattended" };
    }
    if (!modeAutoApproves(ctx.mode, action)) return { effect: "ask" };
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