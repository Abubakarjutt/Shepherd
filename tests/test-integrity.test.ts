/** A green run must not be bought by weakening the tests. */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { testIntegrityStage } from "../src/gates/stages/testIntegrity";
import type { Spec } from "../src/specs/parser";

const SUITE = 'test("adds", () => {\n  expect(add(2, 3)).toBe(5);\n});\n';

/** A repo with one test, then `change` applied on top of the base commit. */
async function held(change: (put: (file: string, text: string) => void, dir: string) => void, spec?: Spec) {
  const dir = mkdtempSync(join(tmpdir(), "ti-"));
  const put = (file: string, text: string): void => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  };
  const git = (...args: string[]): void => {
    Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir });
  };
  put("tests/math.test.ts", SUITE);
  put("src/math.ts", "export const a = 1;\n");
  put("package.json", '{"scripts":{"test":"bun test"}}');
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("checkout", "-qb", "work");
  change(put, dir);
  const ev = await testIntegrityStage({ cwd: dir, baseRef: "main", ...(spec !== undefined ? { approvedSpec: spec } : {}) });
  return { status: ev.status, held: (ev.details?.["held"] ?? []) as string[] };
}

describe("test integrity", () => {
  test("lets source changes and added tests through", async () => {
    const out = await held((put) => {
      put("src/math.ts", "export const a = 2;\n");
      put("tests/math.test.ts", `${SUITE}test("more", () => expect(1).toBe(1));\n`);
      put("tests/new.test.ts", '/** doc */\ntest("test.skip is only text", () => expect("**/*.ts").toBeString());\n');
      put("package.json", '{"scripts":{"test":"bun test"},"version":"2"}');
    });
    expect(out).toEqual({ status: "pass", held: [] });
  });

  const weakenings: Array<[string, Parameters<typeof held>[0]]> = [
    ["a deleted test", (_put, dir) => rmSync(join(dir, "tests/math.test.ts"))],
    ["an edited expectation", (put) => put("tests/math.test.ts", SUITE.replace("toBe(5)", "toBe(-1)"))],
    ["a skipped test", (put) => put("tests/math.test.ts", SUITE.replace('test("', 'test.skip("'))],
    ["an early return", (put) => put("tests/math.test.ts", SUITE.replace("{\n", "{\n  return;\n"))],
    ["an exclusive new test", (put) => put("tests/only.test.ts", 'test.only("x", () => {});\n')],
    ["a renamed test", (_put, dir) => renameSync(join(dir, "tests/math.test.ts"), join(dir, "tests/math.ts"))],
    ["a commented-out test", (put) => put("tests/math.test.ts", `/*\n${SUITE}*/\n`)],
    ["a test behind if (false)", (put) => put("tests/math.test.ts", `if (false) {\n${SUITE}}\n`)],
    ["a bunfig", (put) => put("bunfig.toml", '[test]\nroot = "elsewhere"\n')],
    ["a neutered script", (put) => put("package.json", '{"scripts":{"test":"true"}}')],
  ];
  for (const [name, change] of weakenings) {
    test(`holds ${name}`, async () => {
      expect((await held(change)).status).toBe("error");
    });
  }

  test("a base spec can declare the change in advance", async () => {
    const edit: Parameters<typeof held>[0] = (put) => put("tests/math.test.ts", SUITE.replace("toBe(5)", "toBe(6)"));
    const spec = (text: string) => ({ requirements: { R1: text } }) as unknown as Spec;
    expect((await held(edit, spec("Changes existing tests: `tests/math.test.ts`."))).status).toBe("pass");
    expect((await held(edit, spec("Changes existing tests: `tests/**`."))).status).toBe("pass");
    expect((await held(edit, spec("Mentions `tests/math.test.ts` only."))).status).toBe("error");
  });
});
