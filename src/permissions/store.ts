/**
 * "Always allow" rule persistence — Claude Code style. When the user answers an
 * approval prompt with "always allow", the rule is appended to the project-local
 * `.shepherd/permissions.json` (machine-local, gitignored — like overrides.jsonl)
 * and merged into the live session rule set.
 *
 * Reads and writes go through the SAME validation rails as config rules
 * (parsePermissionRules in src/config): a persisted rule must pass exactly what
 * a `.shepherd.yaml` rule must — no blanket shell grants, no banned wrapper
 * resources. Corrupt or policy-violating files fail loudly (ConfigError), never
 * silently: a broken permission store must not quietly disable gates.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { ConfigError, parsePermissionRules } from "../config";
import type { ApprovalRequest, PermissionRule } from "../types";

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
  return parsePermissionRules(raw, path);
}

/**
 * Append a rule to the store (creating `.shepherd/` if needed). Validates first
 * through the config rails, then dedupes on exact (action, resource, effect) —
 * re-saving an existing rule is a no-op. Returns true when a rule was written.
 */
export function appendPermissionRule(cwd: string, rule: PermissionRule): boolean {
  const path = permissionsFilePath(cwd);
  // parsePermissionRules maps rules one-to-one; the guard satisfies noUncheckedIndexedAccess.
  const [validated] = parsePermissionRules([rule], path);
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