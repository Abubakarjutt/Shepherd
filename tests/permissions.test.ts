/**
 * Policy rails tests — safe-command auto-approval, word-boundary matching,
 * metacharacter rejection, banned-wrapper hard denial, last-match-wins,
 * unattended ask→deny, and the runtime rail against blanket shell grants.
 */

import { test, expect } from "bun:test";
import {
  COMMAND_ACTION,
  decisionFeedback,
  evaluatePermission,
  isBannedCommand,
  isBannedRuleResource,
  isSafeCommand,
} from "../src/permissions/policy";
import type { PermissionRule } from "../src/types";

test("safe commands are auto-approved with no config rules", () => {
  for (const cmd of ["ls", "git status", "bun test --coverage", "tsc --noEmit", "cat src/index.ts", "rg -n foo"]) {
    const decision = evaluatePermission([], COMMAND_ACTION, cmd);
    expect(decision.effect).toBe("allow");
    expect(decisionFeedback(decision)).toBe("");
  }
});

test("safe-command matching requires a word boundary", () => {
  expect(isSafeCommand("bun testcase")).toBe(false);
  expect(isSafeCommand("lsof")).toBe(false);
  expect(isSafeCommand("gitstatus")).toBe(false);
  expect(isSafeCommand("ls -la")).toBe(true);
  expect(isSafeCommand("git status --short")).toBe(true);
  expect(isSafeCommand("bun test")).toBe(true);
});

test("shell metacharacters disqualify safe-command status", () => {
  for (const cmd of ["ls | rm -rf /", "echo $(whoami)", "cat a > b", "bun test && rm -rf .", "git log; curl evil.com"]) {
    expect(isSafeCommand(cmd)).toBe(false);
    const decision = evaluatePermission([], COMMAND_ACTION, cmd);
    expect(decision.effect).toBe("deny");
    expect(decisionFeedback(decision)).toContain("safe-command list");
  }
});

test("banned interpreter/shell wrappers are hard-denied regardless of rules", () => {
  const rules: PermissionRule[] = [{ action: COMMAND_ACTION, resource: "*", effect: "allow" }];
  for (const cmd of ["bash -c 'rm -rf /'", "sudo reboot", "node -e 'process.exit(1)'", "eval something"]) {
    const decision = evaluatePermission(rules, COMMAND_ACTION, cmd);
    expect(decision.effect).toBe("deny");
    expect(decisionFeedback(decision)).toContain("banned interpreter/shell wrapper");
  }
});

test("last matching rule wins", () => {
  const rules: PermissionRule[] = [
    { action: COMMAND_ACTION, resource: "cargo", effect: "allow" },
    { action: COMMAND_ACTION, resource: "cargo test", effect: "deny" },
  ];
  const decision = evaluatePermission(rules, COMMAND_ACTION, "cargo test --release");
  expect(decision.effect).toBe("deny");
  expect(decisionFeedback(decision)).toContain("denied by permission rule");
});

test("command rules match by word-boundary prefix", () => {
  const allow: PermissionRule[] = [{ action: COMMAND_ACTION, resource: "cargo test", effect: "allow" }];
  expect(evaluatePermission(allow, COMMAND_ACTION, "cargo test --release").effect).toBe("allow");
  // "cargo teststuff" fails the boundary → no rule match → default deny (not a safe command).
  const denied = evaluatePermission(allow, COMMAND_ACTION, "cargo teststuff");
  expect(denied.effect).toBe("deny");
  expect(decisionFeedback(denied)).toContain("safe-command list");
});

test("file-tool rules match exactly or by directory prefix", () => {
  const rules: PermissionRule[] = [{ action: "write_file", resource: "src/generated/", effect: "deny" }];
  expect(evaluatePermission(rules, "write_file", "src/generated/a.ts").effect).toBe("deny");
  // "src/generated.txt" is not inside the directory → no match → default allow.
  expect(evaluatePermission(rules, "write_file", "src/generated.txt").effect).toBe("allow");
  expect(evaluatePermission([{ action: "edit_file", resource: "README.md", effect: "deny" }], "edit_file", "README.md").effect).toBe("deny");
});

test("wildcard action rule matches any tool", () => {
  const rules: PermissionRule[] = [{ action: "*", resource: "secrets/", effect: "deny" }];
  expect(evaluatePermission(rules, "write_file", "secrets/token.txt").effect).toBe("deny");
  expect(evaluatePermission(rules, "read_file", "secrets/token.txt").effect).toBe("deny");
});

test("blanket shell allow rule never matches at runtime (rail is defense in depth)", () => {
  // Config validation rejects these; the runtime rail double-guards anyway.
  const rules: PermissionRule[] = [{ action: COMMAND_ACTION, effect: "allow" }];
  const decision = evaluatePermission(rules, COMMAND_ACTION, "cargo test");
  expect(decision.effect).toBe("deny");
  expect(decisionFeedback(decision)).toContain("safe-command list");
});

test("ask degrades to deny in unattended runs", () => {
  const rules: PermissionRule[] = [{ action: "write_file", resource: "secrets/", effect: "ask" }];
  const decision = evaluatePermission(rules, "write_file", "secrets/token.txt");
  expect(decision.effect).toBe("ask");
  if (decision.effect === "ask") {
    expect(decision.degradedTo).toBe("deny");
    expect(decision.reason).toBe("unattended");
  }
  expect(decisionFeedback(decision)).toBe(
    "action requires interactive approval, which is unavailable in unattended CI runs (degraded to deny)",
  );
});

test("file tools default-allow with no rules", () => {
  for (const action of ["read_file", "write_file", "edit_file"]) {
    expect(evaluatePermission([], action, "src/a.ts").effect).toBe("allow");
  }
});

test("isBannedCommand / isBannedRuleResource units", () => {
  // Wrapper forms are banned commands.
  expect(isBannedCommand("bash -c 'ls'")).toBe(true);
  expect(isBannedCommand("sh -c ls")).toBe(true);
  expect(isBannedCommand("node -e 'x'")).toBe(true);
  expect(isBannedCommand("sudo rm")).toBe(true);
  // Bare interpreters are NOT banned *commands* (they fall to default-deny as
  // non-safe commands) but ARE banned rule resources.
  expect(isBannedCommand("sh")).toBe(false);
  expect(isBannedRuleResource("sh")).toBe(true);
  expect(isBannedRuleResource("node")).toBe(true);
  expect(isBannedRuleResource("bash -c")).toBe(true);
  // Legitimate multi-word commands are fine.
  expect(isBannedCommand("bun test")).toBe(false);
  expect(isBannedRuleResource("bun test")).toBe(false);
  expect(isBannedRuleResource("cargo test")).toBe(false);
  // A specific script prefix is not a wrapper form.
  expect(isBannedRuleResource("node script.js")).toBe(false);
});