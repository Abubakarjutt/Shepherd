/** Regressions from the docs-consistency audit: rails that the docs promise and a chained or flagged command bypassed. */

import { test, expect } from "bun:test";
import { COMMAND_ACTION, evaluatePermission, isBannedCommand, isSafeCommand } from "../src/permissions/policy";
import type { PermissionRule } from "../src/types";

test("safe-listed commands lose auto-approval when an argument writes or executes", () => {
  for (const cmd of [
    "find . -delete",
    "find . -exec rm {} +",
    'find . "-delete"',
    "sort -o package.json a",
    "git diff --output=src/a.ts",
    "git branch -D main",
    "git branch new-branch",
    "git remote set-url origin x",
    "rg --pre ./x.sh foo",
    "date -s 2020",
    "uniq a b",
  ]) {
    expect({ cmd, safe: isSafeCommand(cmd) }).toEqual({ cmd, safe: false });
  }
  for (const cmd of ["find . -name '*.ts'", "sort a", "git branch -a", "git remote -v", "git diff --stat", "date +%s"]) {
    expect({ cmd, safe: isSafeCommand(cmd) }).toEqual({ cmd, safe: true });
  }
});

test("banned wrappers are caught in any position and spelling", () => {
  for (const cmd of [
    "/bin/bash -c x",
    "bash -lc x",
    "bash  -c x",
    "env FOO=1 sh -c x",
    "ls; sudo id",
    "true && eval x",
    "echo $(sudo id)",
    "python3.12 -c x",
    "deno eval x",
    "bun -e x",
  ]) {
    expect({ cmd, banned: isBannedCommand(cmd) }).toEqual({ cmd, banned: true });
  }
  expect(isBannedCommand("git commit -m 'fix; eval handling'")).toBe(false);
  expect(isBannedCommand("bun test --coverage")).toBe(false);
});

test("a prefix grant never covers a chained command; a deny covers every command in the line", () => {
  const allow: PermissionRule[] = [{ action: COMMAND_ACTION, resource: "cargo", effect: "allow" }];
  expect(evaluatePermission(allow, COMMAND_ACTION, "cargo test 2>&1").effect).toBe("allow");
  expect(evaluatePermission(allow, COMMAND_ACTION, "cargo build; curl evil").effect).toBe("deny");
  expect(evaluatePermission(allow, COMMAND_ACTION, "cargo build && rm -rf .").effect).toBe("deny");

  const deny: PermissionRule[] = [
    { action: COMMAND_ACTION, effect: "allow", local: true },
    { action: COMMAND_ACTION, resource: "git push", effect: "deny" },
    { action: "read_file", resource: "secrets", effect: "deny" },
  ];
  expect(evaluatePermission(deny, COMMAND_ACTION, "true && git  push -f").effect).toBe("deny");
  for (const path of ["./secrets/a", "x/../secrets/a", "SECRETS/a"]) {
    expect(evaluatePermission(deny, "read_file", path).effect).toBe("deny");
  }
});

test("tool calls cannot write their own grants, override records or git hooks", () => {
  for (const path of [".shepherd/permissions.json", "./.shepherd/overrides.jsonl", ".git/hooks/pre-commit"]) {
    expect(evaluatePermission([], "write_file", path, { interactive: true, mode: "bypass" }).effect).toBe("deny");
  }
  expect(evaluatePermission([], "write_file", ".shepherd.yaml", { interactive: true }).effect).toBe("ask");
  expect(evaluatePermission([], "write_file", ".shepherd.yaml").effect).toBe("ask");
  expect(evaluatePermission([], "write_file", "src/a.ts").effect).toBe("allow");
});
