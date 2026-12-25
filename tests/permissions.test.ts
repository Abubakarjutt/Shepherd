/**
 * Policy rails tests — safe-command auto-approval, word-boundary matching,
 * metacharacter rejection, banned-wrapper hard denial, last-match-wins,
 * unattended ask→deny, the runtime rail against blanket shell grants, and the
 * interactive auto modes (edits / bypass) with the hard rails they never bend.
 */

import { test, expect } from "bun:test";
import {
  COMMAND_ACTION,
  cyclePermissionMode,
  decisionFeedback,
  evaluatePermission,
  isBannedCommand,
  isBannedRuleResource,
  isSafeCommand,
  modeAutoApproves,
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

test("harmless /dev/null redirects stay safe; every other redirect form stays unsafe", () => {
  expect(isSafeCommand("git status 2>/dev/null")).toBe(true);
  expect(isSafeCommand("git status >/dev/null")).toBe(true);
  expect(isSafeCommand("git status 2>/dev/null >/dev/null")).toBe(true);
  expect(isSafeCommand("bun run test >/dev/null")).toBe(true);
  expect(isSafeCommand("git status > out.txt")).toBe(false);
  expect(isSafeCommand("git status 2>&1")).toBe(false);
  expect(isSafeCommand("git status >/dev/nullx")).toBe(false);
  expect(isSafeCommand("git status 2>/dev/null | grep x")).toBe(false);
  expect(isSafeCommand("git status 2>/dev/null && evil")).toBe(false);
  expect(isSafeCommand("git status 2>/dev/null; evil")).toBe(false);
  // The stripped form still auto-approves end-to-end via the safe list.
  const decision = evaluatePermission([], COMMAND_ACTION, "git status 2>/dev/null");
  expect(decision.effect).toBe("allow");
});

test("multi-line commands are never safe-list material (newline hardening)", () => {
  expect(isSafeCommand("git status\nevil")).toBe(false);
  expect(isSafeCommand("git status \nevil")).toBe(false);
  expect(isSafeCommand("ls\rwhoami")).toBe(false);
  const decision = evaluatePermission([], COMMAND_ACTION, "git status\nevil");
  expect(decision.effect).toBe("deny");
  expect(decisionFeedback(decision)).toContain("safe-command list");
});

test("banned wrappers with a harmless redirect stay hard-denied (rail runs on the raw command)", () => {
  const decision = evaluatePermission([], COMMAND_ACTION, 'bash -c "evil" 2>/dev/null');
  expect(decision.effect).toBe("deny");
  expect(decisionFeedback(decision)).toContain("banned interpreter/shell wrapper");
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

test("resourceless wildcard allow never matches at runtime either", () => {
  const decision = evaluatePermission([{ action: "*", effect: "allow" }], COMMAND_ACTION, "cargo test");
  expect(decision.effect).toBe("deny");
});

test("the local marker rule grants arbitrary commands — only run_command, wrappers still hard-denied", () => {
  const marker: PermissionRule = { action: COMMAND_ACTION, effect: "allow", local: true };
  // An interactive always-allow choice grants any command, attended or unattended.
  expect(evaluatePermission([marker], COMMAND_ACTION, "curl example.com", { interactive: true })).toEqual({
    effect: "allow",
    rule: marker,
  });
  expect(evaluatePermission([marker], COMMAND_ACTION, "curl example.com").effect).toBe("allow");
  // The marker never matches other tool actions — write_file falls to its default, not the marker.
  const other = evaluatePermission([marker], "write_file", "src/a.ts", { interactive: true });
  expect(other.rule).toEqual({ action: "write_file", effect: "allow" });
  // Banned wrappers stay hard-denied under the marker — the rail runs before the rule loop.
  for (const cmd of ["bash -c 'ls'", "sudo reboot", "node -e 'x'", "eval something"]) {
    const denied = evaluatePermission([marker], COMMAND_ACTION, cmd);
    expect(denied.effect).toBe("deny");
    expect(decisionFeedback(denied)).toContain("banned interpreter/shell wrapper");
  }
});

test("a command-family rule covers every command starting with that word", () => {
  const family: PermissionRule = { action: COMMAND_ACTION, resource: "cargo", effect: "allow" };
  expect(evaluatePermission([family], COMMAND_ACTION, "cargo build --release").effect).toBe("allow");
  expect(evaluatePermission([family], COMMAND_ACTION, "cargo test").effect).toBe("allow");
  // Word boundary: "cargox" does not match; other families stay denied.
  expect(evaluatePermission([family], COMMAND_ACTION, "cargox").effect).toBe("deny");
  expect(evaluatePermission([family], COMMAND_ACTION, "docker run x").effect).toBe("deny");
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

// ── auto modes (Claude Code parity: edits / plan / bypass) ──────────────

test("modeAutoApproves: edits covers file-edit tools only; plan auto-approves nothing; bypass covers everything", () => {
  expect(modeAutoApproves(undefined, "write_file")).toBe(false);
  expect(modeAutoApproves("default", "write_file")).toBe(false);
  expect(modeAutoApproves("edits", "write_file")).toBe(true);
  expect(modeAutoApproves("edits", "edit_file")).toBe(true);
  expect(modeAutoApproves("edits", "run_command")).toBe(false);
  expect(modeAutoApproves("edits", "read_file")).toBe(false);
  // C6: plan restricts capability, it never relaxes approval.
  expect(modeAutoApproves("plan", "write_file")).toBe(false);
  expect(modeAutoApproves("plan", "edit_file")).toBe(false);
  expect(modeAutoApproves("plan", "run_command")).toBe(false);
  expect(modeAutoApproves("plan", "exit_plan_mode")).toBe(false);
  expect(modeAutoApproves("bypass", "run_command")).toBe(true);
  expect(modeAutoApproves("bypass", "mcp_anything")).toBe(true);
});

test("cyclePermissionMode cycles default → edits → plan → auto → bypass → default", () => {
  expect(cyclePermissionMode("default")).toBe("edits");
  expect(cyclePermissionMode("edits")).toBe("plan");
  expect(cyclePermissionMode("plan")).toBe("auto");
  expect(cyclePermissionMode("auto")).toBe("bypass");
  expect(cyclePermissionMode("bypass")).toBe("default");
});

test("plan mode never downgrades asks — interactive asks stay asks in plan mode", () => {
  const rules: PermissionRule[] = [{ action: "run_command", resource: "git commit", effect: "ask" }];
  const commit = evaluatePermission(rules, "run_command", "git commit -m x", { interactive: true, mode: "plan" });
  expect(commit).toEqual({ effect: "ask", rule: rules[0] });
  const unknown = evaluatePermission([], "run_command", "curl evil.com", { interactive: true, mode: "plan" });
  expect(unknown.effect).toBe("ask");
});

test("edits auto mode: file-edit asks auto-approve interactively; command asks still ask", () => {
  const rules: PermissionRule[] = [
    { action: "write_file", resource: "src/", effect: "ask" },
    { action: "run_command", resource: "git commit", effect: "ask" },
  ];
  const write = evaluatePermission(rules, "write_file", "src/a.ts", { interactive: true, mode: "edits" });
  expect(write).toEqual({
    effect: "allow",
    rule: { action: "write_file", resource: "src/", effect: "allow" },
  });
  const commit = evaluatePermission(rules, "run_command", "git commit -m x", { interactive: true, mode: "edits" });
  expect(commit).toEqual({ effect: "ask", rule: rules[1] });
});

test("bypass auto mode: rule-derived asks and the unknown-command fallback both auto-approve", () => {
  const rules: PermissionRule[] = [{ action: "run_command", resource: "git commit", effect: "ask" }];
  const commit = evaluatePermission(rules, "run_command", "git commit -m x", { interactive: true, mode: "bypass" });
  expect(commit).toEqual({
    effect: "allow",
    rule: { action: "run_command", resource: "git commit", effect: "allow" },
  });
  const unknown = evaluatePermission([], "run_command", "curl evil.com", { interactive: true, mode: "bypass" });
  expect(unknown).toEqual({
    effect: "allow",
    rule: { action: "run_command", resource: "<auto-mode>", effect: "allow" },
  });
});

test("auto modes never bend hard rails: deny rules and banned wrappers stay denied", () => {
  for (const mode of ["edits", "plan", "bypass"] as const) {
    const ctx = { interactive: true, mode };
    const denied = evaluatePermission(
      [{ action: "run_command", resource: "rm", effect: "deny" }],
      "run_command",
      "rm x",
      ctx,
    );
    expect(denied.effect).toBe("deny");
    expect(decisionFeedback(denied)).toContain("denied by permission rule");
    const banned = evaluatePermission([], "run_command", "bash -c ls", ctx);
    expect(banned.effect).toBe("deny");
    expect(decisionFeedback(banned)).toContain("banned interpreter/shell wrapper");
  }
});

test("unattended runs ignore auto modes — asks still degrade to deny in bypass", () => {
  const rules: PermissionRule[] = [{ action: "run_command", resource: "git commit", effect: "ask" }];
  const ruleAsk = evaluatePermission(rules, "run_command", "git commit -m x", { mode: "bypass" });
  expect(ruleAsk).toEqual({ effect: "ask", degradedTo: "deny", reason: "unattended" });
  const fallback = evaluatePermission([], "run_command", "curl evil.com", { mode: "bypass" });
  expect(fallback.effect).toBe("deny");
  expect(decisionFeedback(fallback)).toContain("safe-command list");
});