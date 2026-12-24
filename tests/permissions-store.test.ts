/**
 * "Always allow" persistence tests — the machine-local .shepherd/permissions.json
 * store: path, missing-file default, append + dedupe, config-rail validation on
 * writes, loud failures on corrupt or policy-violating files, round-trip through
 * the policy engine, and the ruleForApproval mappings. Throwaway tmp dirs only;
 * no live API calls.
 */

import { test, expect, afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "../src/config";
import { evaluatePermission } from "../src/permissions/policy";
import {
  appendPermissionRule,
  loadPermissionRules,
  permissionsFilePath,
  ruleForAllCommands,
  ruleForApproval,
  ruleForFamilyApproval,
} from "../src/permissions/store";
import type { ApprovalRequest, PermissionRule } from "../src/types";

const dirs: string[] = [];
/** A fresh throwaway project dir; tracked so afterAll can clean it up. */
function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-permstore-"));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Pass a deliberately malformed rule through the type system — the runtime rails must reject it. */
function malformed(rule: object): PermissionRule {
  return rule as PermissionRule;
}

test("permissionsFilePath resolves under .shepherd; a missing file loads as an empty list", () => {
  const dir = freshDir();
  expect(permissionsFilePath(dir)).toBe(join(dir, ".shepherd", "permissions.json"));
  expect(loadPermissionRules(dir)).toEqual([]);
});

test("append creates the store, dedupes exact rules, and writes valid JSON", () => {
  const dir = freshDir();
  expect(appendPermissionRule(dir, { action: "run_command", resource: "cargo test", effect: "allow" })).toBe(true);
  expect(appendPermissionRule(dir, { action: "write_file", resource: "src/a.ts", effect: "allow" })).toBe(true);
  // Exact duplicate (action, resource, effect) → no-op.
  expect(appendPermissionRule(dir, { action: "run_command", resource: "cargo test", effect: "allow" })).toBe(false);
  // Same action+effect but a different resource → a new rule.
  expect(appendPermissionRule(dir, { action: "run_command", resource: "cargo build", effect: "allow" })).toBe(true);
  const stored = loadPermissionRules(dir);
  expect(stored).toEqual([
    { action: "run_command", resource: "cargo test", effect: "allow" },
    { action: "write_file", resource: "src/a.ts", effect: "allow" },
    { action: "run_command", resource: "cargo build", effect: "allow" },
  ]);
  const raw = readFileSync(permissionsFilePath(dir), "utf8");
  expect(JSON.parse(raw)).toEqual(stored);
  expect(raw.endsWith("\n")).toBe(true);
});

test("append rejects rules that violate the config rails — nothing is written", () => {
  const dir = freshDir();
  // Blanket shell grant (run_command allow without a resource).
  expect(() => appendPermissionRule(dir, { action: "run_command", effect: "allow" })).toThrow(ConfigError);
  expect(() => appendPermissionRule(dir, { action: "run_command", effect: "allow" })).toThrow(/blanket shell grants/);
  // Banned wrapper / bare-interpreter resources.
  expect(() => appendPermissionRule(dir, { action: "run_command", resource: "bash -c ls", effect: "allow" })).toThrow(ConfigError);
  expect(() => appendPermissionRule(dir, { action: "run_command", resource: "node", effect: "allow" })).toThrow(ConfigError);
  // Bad effect enum and unknown keys.
  expect(() => appendPermissionRule(dir, malformed({ action: "run_command", resource: "x", effect: "maybe" }))).toThrow(ConfigError);
  expect(() => appendPermissionRule(dir, malformed({ action: "run_command", resource: "x", effect: "allow", extra: true }))).toThrow(ConfigError);
  // The store stays absent — a rejected write leaves no trace.
  expect(existsSync(permissionsFilePath(dir))).toBe(false);
});

test("a resourceless run_command rule is rejected — the blanket-shell rail holds on persist too", () => {
  const dir = freshDir();
  const request: ApprovalRequest = { tool: "run_command", resource: "", reason: "ask rule" };
  expect(() => appendPermissionRule(dir, ruleForApproval(request))).toThrow(ConfigError);
});

test("corrupt JSON fails loudly with a fix-or-delete hint", () => {
  const dir = freshDir();
  mkdirSync(join(dir, ".shepherd"), { recursive: true });
  writeFileSync(permissionsFilePath(dir), "{not json");
  let thrown: unknown;
  try {
    loadPermissionRules(dir);
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(ConfigError);
  expect(String(thrown)).toContain("invalid JSON in");
  expect(String(thrown)).toContain("fix or delete the file");
});

test("policy-violating persisted rules fail loudly (same rails as config)", () => {
  const dir = freshDir();
  mkdirSync(join(dir, ".shepherd"), { recursive: true });
  writeFileSync(permissionsFilePath(dir), JSON.stringify([{ action: "run_command", effect: "allow" }]));
  expect(() => loadPermissionRules(dir)).toThrow(ConfigError);
  expect(() => loadPermissionRules(dir)).toThrow(/blanket shell grants/);
});

test("append fails loudly when the existing store is corrupt", () => {
  const dir = freshDir();
  mkdirSync(join(dir, ".shepherd"), { recursive: true });
  writeFileSync(permissionsFilePath(dir), "not json");
  expect(() => appendPermissionRule(dir, { action: "write_file", resource: "a.ts", effect: "allow" })).toThrow(ConfigError);
});

test("persisted command rules load back and match by prefix family", () => {
  const dir = freshDir();
  appendPermissionRule(dir, { action: "run_command", resource: "cargo test", effect: "allow" });
  const rules = loadPermissionRules(dir);
  expect(evaluatePermission(rules, "run_command", "cargo test --release").effect).toBe("allow");
  // "cargo teststuff" fails the word boundary → no rule match → default deny.
  expect(evaluatePermission(rules, "run_command", "cargo teststuff").effect).toBe("deny");
});

test("ruleForApproval: commands persist the full command, file tools the path, empty resource → tool-wide", () => {
  const cmd: ApprovalRequest = { tool: "run_command", resource: "cargo test", reason: "ask rule" };
  expect(ruleForApproval(cmd)).toEqual({ action: "run_command", resource: "cargo test", effect: "allow" });
  const file: ApprovalRequest = { tool: "write_file", resource: "src/a.ts", reason: "ask rule" };
  expect(ruleForApproval(file)).toEqual({ action: "write_file", resource: "src/a.ts", effect: "allow" });
  const bare: ApprovalRequest = { tool: "mcp_demo_echo", resource: "", reason: "ask rule" };
  expect(ruleForApproval(bare)).toEqual({ action: "mcp_demo_echo", effect: "allow" });
  expect("resource" in ruleForApproval(bare)).toBe(false);
});

test("ruleForAllCommands: the machine-local marker rule shape", () => {
  expect(ruleForAllCommands()).toEqual({ action: "run_command", effect: "allow", local: true });
});

test("ruleForFamilyApproval: the first word of the command; null when there is none", () => {
  const build: ApprovalRequest = { tool: "run_command", resource: "cargo build --release", reason: "family" };
  expect(ruleForFamilyApproval(build)).toEqual({ action: "run_command", resource: "cargo", effect: "allow" });
  const padded: ApprovalRequest = { tool: "run_command", resource: "  git status", reason: "family" };
  expect(ruleForFamilyApproval(padded)).toEqual({ action: "run_command", resource: "git", effect: "allow" });
  expect(ruleForFamilyApproval({ tool: "run_command", resource: "", reason: "family" })).toBeNull();
  expect(ruleForFamilyApproval({ tool: "run_command", resource: "   ", reason: "family" })).toBeNull();
});

test("marker rules append, dedupe, reload with the marker, and grant arbitrary commands at runtime", () => {
  const dir = freshDir();
  expect(appendPermissionRule(dir, ruleForAllCommands())).toBe(true);
  // Dedupe keys on (action, resource, effect) — the marker rule is an exact dupe.
  expect(appendPermissionRule(dir, ruleForAllCommands())).toBe(false);
  const rules = loadPermissionRules(dir);
  expect(rules).toEqual([{ action: "run_command", effect: "allow", local: true }]);
  expect(evaluatePermission(rules, "run_command", "curl example.com").effect).toBe("allow");
  // The banned-wrapper hard rail still holds under the marker rule.
  expect(evaluatePermission(rules, "run_command", "sudo reboot").effect).toBe("deny");
  // Family grants persist as scoped rules alongside the marker.
  const familyRule = ruleForFamilyApproval({ tool: "run_command", resource: "cargo build", reason: "family" });
  expect(familyRule).not.toBeNull();
  if (familyRule !== null) expect(appendPermissionRule(dir, familyRule)).toBe(true);
  const both = loadPermissionRules(dir);
  expect(both).toHaveLength(2);
  expect(evaluatePermission(both, "run_command", "cargo test --release").effect).toBe("allow");
});

test("misplaced or invalid markers fail loudly on persist — nothing is written", () => {
  const dir = freshDir();
  // Marker on a scoped rule → invalid placement.
  expect(() =>
    appendPermissionRule(dir, malformed({ action: "run_command", resource: "cargo", effect: "allow", local: true })),
  ).toThrow(/only valid on a resourceless run_command allow/);
  // Marker-less blanket grant → still rejected, now with the interactive-choice hint.
  expect(() => appendPermissionRule(dir, { action: "run_command", effect: "allow" })).toThrow(
    /must carry the local: true marker/,
  );
  // A bare-interpreter family ("bash") fails the banned-resource rail loudly.
  const bashFamily = ruleForFamilyApproval({ tool: "run_command", resource: "bash ls", reason: "family" });
  expect(bashFamily).not.toBeNull();
  if (bashFamily !== null) {
    expect(() => appendPermissionRule(dir, bashFamily)).toThrow(/banned interpreter/);
  }
  expect(existsSync(permissionsFilePath(dir))).toBe(false);
});