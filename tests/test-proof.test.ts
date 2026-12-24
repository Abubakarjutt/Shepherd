/** Tests that stay green on broken code prove nothing. */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mutate, testProofStage } from "../src/gates/stages/testProof";
import { undeclared } from "../scripts/gate-guard";
import { mountArgs } from "../src/gates/runner";
import type { Spec } from "../src/specs/parser";

const SOURCE = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
const HONEST = 'import { expect, test } from "bun:test";\nimport { add } from "../src/math";\ntest("adds", () => expect(add(2, 3)).toBe(5));\n';
/** Never touches the code it claims to test. */
const FAKE = 'import { expect, test } from "bun:test";\nconst add = (a: number, b: number) => a + b;\ntest("adds", () => expect(add(2, 3)).toBe(5));\n';

/** A repo whose branch adds src/math.ts together with `suite`. */
async function prove(suite: string, spec?: Spec) {
  const dir = mkdtempSync(join(tmpdir(), "tp-"));
  const put = (file: string, text: string): void => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  };
  const git = (...args: string[]): void => {
    Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir });
  };
  put("README.md", "x\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("checkout", "-qb", "work");
  put("src/math.ts", SOURCE);
  put("tests/math.test.ts", suite);
  git("add", "-A");
  git("commit", "-qm", "work");
  const ev = await testProofStage({
    cwd: dir,
    baseRef: "main",
    command: "bun test",
    sandbox: { mode: "local" },
    timeoutMs: 60_000,
    ...(spec !== undefined ? { approvedSpec: spec } : {}),
  });
  return { status: ev.status, restored: readFileSync(join(dir, "src/math.ts"), "utf8") === SOURCE };
}

describe("test proof", () => {
  test("passes when the tests notice a break, and restores the file", async () => {
    expect(await prove(HONEST)).toEqual({ status: "pass", restored: true });
  });

  test("holds a test that fakes the code it claims to test", async () => {
    expect(await prove(FAKE)).toEqual({ status: "error", restored: true });
  });

  test("a base spec can declare untested code", async () => {
    const spec = { requirements: { R1: "Untested code: `src/math.ts`." } } as unknown as Spec;
    expect((await prove(FAKE, spec)).status).toBe("pass");
  });

  test("mutates code, never strings, comments or imports", () => {
    expect(mutate("  if (a === b) {")).toBe("  if (a !== b) {");
    expect(mutate("  return total;")).toBe("  return undefined as never;");
    expect(mutate('  log("a === b"); // x && y')).toBeUndefined();
    expect(mutate('import { a } from "b";')).toBeUndefined();
  });
});

describe("gate guard", () => {
  test("holds undeclared workflow and action changes only", () => {
    const files = [".github/workflows/x.yml", "action.yml", "src/index.ts"];
    expect(undeclared(files, [])).toEqual([".github/workflows/x.yml", "action.yml"]);
    expect(undeclared(files, ["action.yml", ".github/**"])).toEqual([]);
  });
});

describe("docker mount", () => {
  test("the sandbox cannot write the repository's .git", () => {
    const dir = mkdtempSync(join(tmpdir(), "mnt-"));
    expect(mountArgs(dir)).toEqual(["-v", `${dir}:/workspace`, "-w", "/workspace"]);
    mkdirSync(join(dir, ".git"));
    expect(mountArgs(dir)).toContain(`${join(dir, ".git")}:/workspace/.git:ro`);
  });
});
