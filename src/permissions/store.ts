/**
 * "Always allow" rule persistence — Claude Code style. When the user answers an
 * approval prompt with "always allow", the rule is appended to the project-local
 * `.shepherd/permissions.json` (machine-local, gitignored — like overrides.jsonl)
 * and merged into the live session rule set.
 *
 * Reads and writes go through the SAME validation rails as config rules
 * (parsePermissionRules in src/config, localStore context): no banned wrapper
 * resources, and blanket shell grants only via the approval-categories marker —
 * `local: true` on a resourceless run_command allow rule, valid ONLY here
 * (a `.shepherd.yaml` rule can never carry the marker, so config stays unable
 * to grant arbitrary shell). Corrupt or policy-violating files fail loudly
 * (ConfigError), never silently: a broken permission store must not quietly
 * disable gates.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { ConfigError, parsePermissionRules } from "../config";
import type { ApprovalRequest, PermissionRule } from "../types";
import { COMMAND_ACTION } from "./policy";

/** Project-local store path: `<cwd>/.shepherd/permissions.json`. */
export function permissionsFilePath(cwd: string): string {
  return resolve(cwd, ".shepherd", "permissions.json");
}

/**
 * Load persisted rules. Missing file → empty list. Corrupt JSON or a rule that
 * violates policy rails → ConfigError naming the file (fix or delete it).
 */
export function loadPermissionRules(cwd: string): PermissionRule[] {
  const path = permissionsFilePath(cwd);
  if (!existsSync(path)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new ConfigError(
      `invalid JSON in ${path}: ${err instanceof Error ? err.message : String(err)} — fix or delete the file`,
    );
  }
  return parsePermissionRules(raw, path, { localStore: true });
}

/**
 * Append a rule to the store (creating `.shepherd/` if needed). Validates first
 * through the config rails, then dedupes on exact (action, resource, effect) —
 * re-saving an existing rule is a no-op. Returns true when a rule was written.
 */
export function appendPermissionRule(cwd: string, rule: PermissionRule): boolean {
  const path = permissionsFilePath(cwd);
  // parsePermissionRules maps rules one-to-one; the guard satisfies noUncheckedIndexedAccess.
  const [validated] = parsePermissionRules([rule], path, { localStore: true });
  if (validated === undefined) throw new ConfigError(`${path}: invalid permission rule`);
  const existing = loadPermissionRules(cwd);
  const dupe = existing.some(
    (r) => r.action === validated.action && r.resource === validated.resource && r.effect === validated.effect,
  );
  if (dupe) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify([...existing, validated], null, 2)}\n`);
  return true;
}

/**
 * The rule an "always allow" approval answer persists: the approved tool, scoped
 * to the approved resource. For run_command the resource is the full command,
 * which matchesPrefix semantics extend to "commands starting with X" families
 * (Claude Code behavior); for file tools it is the exact path (or directory
 * prefix the model passed). Resourceless tools (e.g. MCP tools without a path
 * field) get a tool-wide allow — the runtime blanket-shell rail still protects
 * COMMAND_ACTION, so this can never grant arbitrary shell.
 */
export function ruleForApproval(request: ApprovalRequest): PermissionRule {
  const rule: PermissionRule = { action: request.tool, effect: "allow" };
  if (request.resource !== "") rule.resource = request.resource;
  return rule;
}

/**
 * The rule an "always allow this command family" answer persists
 * (approval-categories): run_command scoped to the FIRST whitespace-separated
 * word of the approved command — matchesPrefix word-boundary semantics extend
 * it to every command starting with that word ("cargo" covers "cargo build
 * --release" and "cargo test", never "cargox"). Null when the resource carries
 * no command (empty/whitespace-only) — the TUI never offers the family choice
 * then. A bare-interpreter family ("bash") still fails the banned-resource
 * rail on save, loudly — the marker rule (ruleForAllCommands) is the only
 * blanket-shell grant that persists.
 */
export function ruleForFamilyApproval(request: ApprovalRequest): PermissionRule | null {
  const family = request.resource.trim().split(/\s+/)[0];
  if (family === undefined || family === "") return null;
  return { action: COMMAND_ACTION, resource: family, effect: "allow" };
}

/**
 * The rule an "always allow all bash" answer persists (approval-categories):
 * a resourceless run_command allow carrying the local marker — valid only in
 * this machine-local store, chosen explicitly in an interactive session.
 * Banned wrapper invocations stay hard-denied under it (evaluatePermission's
 * first rail); the bare shells it covers are the user's explicit choice.
 */
export function ruleForAllCommands(): PermissionRule {
  return { action: COMMAND_ACTION, effect: "allow", local: true };
}