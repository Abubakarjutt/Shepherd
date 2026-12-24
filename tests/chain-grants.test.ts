/** A chain of commands is allowed when every command in it is. */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { evaluatePermission, uncoveredFamilies } from "../src/permissions/policy";
import type { PermissionRule } from "../src/types";

const root = mkdtempSync(join(tmpdir(), "shepherd-chain-"));
mkdirSync(join(root, "app"));

const allow = (resource: string): PermissionRule => ({ action: "run_command", effect: "allow", resource });
const chat = { interactive: true, cwd: root };
const effect = (rules: PermissionRule[], command: string) => evaluatePermission(rules, "run_command", command, chat).effect;

describe("chains", () => {
  test("run when each part is granted or safe", () => {
    expect(effect([allow("rm")], "rm a && rm b; ls")).toBe("allow");
    expect(effect([allow("cargo")], "cargo test --workspace 2>&1 | tail -40")).toBe("allow");
    expect(effect([allow("cargo")], 'cargo test 2>&1 | grep -E "^(error|running)"')).toBe("ask");
    expect(effect([allow("cargo"), allow("grep")], 'cargo test 2>&1 | grep -E "^(error|running)"')).toBe("allow");
  });

  test("ask when any part is not", () => {
    expect(effect([allow("rm")], "rm a && curl x.test")).toBe("ask");
    expect(effect([], "ls && rm a")).toBe("ask");
  });

  test("ask when a part could hide another command or write a file", () => {
    const rules = [allow("echo"), allow("ls")];
    for (const command of [
      "echo $(curl x.test) && ls",
      "echo `curl x.test` && ls",
      'echo "$X" && ls',
      "echo a > f && ls",
      "echo a >/dev/null/../f && ls",
      "(echo a) && ls",
      "echo a && ls\ncurl x.test",
      'echo "a && ls',
    ]) {
      expect(effect(rules, command)).toBe("ask");
    }
  });

  test("a cd out of the workspace stops the safe list counting", () => {
    expect(effect([allow("cd")], "cd app && ls")).toBe("allow");
    for (const command of ["cd .. && ls", "cd /etc && cat hosts", "cd && ls"]) {
      expect(effect([allow("cd")], command)).toBe("ask");
    }
  });

  test("deny and ask rules still reach into a chain", () => {
    const deny: PermissionRule = { action: "run_command", effect: "deny", resource: "rm" };
    const ask: PermissionRule = { action: "run_command", effect: "ask", resource: "cargo publish" };
    const whole: PermissionRule = { action: "run_command", effect: "ask", resource: "cargo a && cargo b" };
    expect(effect([allow("ls"), deny], "ls && rm a")).toBe("deny");
    expect(effect([allow("cargo"), ask], "ls && cargo publish")).toBe("ask");
    expect(effect([allow("cargo"), whole], "cargo a && cargo b")).toBe("ask");
    expect(effect([allow("ls")], "ls && sudo rm a")).toBe("deny");
  });

  test("unattended runs still refuse them", () => {
    expect(evaluatePermission([allow("rm")], "run_command", "rm a && rm b", { cwd: root }).effect).toBe("deny");
  });
});

describe("uncoveredFamilies — what f saves", () => {
  test("saving them stops the question", () => {
    for (const command of ["rm -rf build && mkdir build", "cd /tmp && cargo build 2>&1 | tail -5", "rm a"]) {
      const families = uncoveredFamilies([], command, root);
      expect(families.length).toBeGreaterThan(0);
      expect(effect(families.map(allow), command)).toBe("allow");
    }
  });

  test("names only what is not yet allowed", () => {
    expect(uncoveredFamilies([allow("rm")], "rm a && mkdir b | tail", root)).toEqual(["mkdir"]);
  });

  test("offers nothing when a saved word could not help or would cover anything", () => {
    for (const command of ["rm a > log", "rm $X", "FOO=1 make", "env make", "ls | xargs rm", "node x.js && rm a"]) {
      expect(uncoveredFamilies([], command, root)).toEqual([]);
    }
  });
});
