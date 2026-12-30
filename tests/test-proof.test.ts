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
/** A suite that fails on the real code — the baseline is red. */
const WRONG = 'import { expect, test } from "bun:test";\nimport { add } from "../src/math";\ntest("adds", () => expect(add(2, 3)).toBe(6));\n';
/** A suite that never finishes — the baseline hangs. */
const HANGS = 'import { test } from "bun:test";\ntest("hangs", async () => {\n  await new Promise((resolve) => setTimeout(resolve, 30_000));\n});\n';

/** A repo whose branch adds src/math.ts together with `suite`. */
async function prove(suite: string, spec?: Spec, source = SOURCE, maxMutants?: number) {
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
  put("src/math.ts", source);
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
    ...(maxMutants !== undefined ? { maxMutants } : {}),
  });
  const restored = readFileSync(join(dir, "src/math.ts"), "utf8") === source;
  return { status: ev.status, restored, ...(maxMutants !== undefined ? { reason: String(ev.details?.["reason"]) } : {}) };
}

/** The prove() fixture again, but returning the stage's baseline details. */
async function proveBaseline(suite: string, source = SOURCE, timeoutMs = 60_000) {
  const dir = mkdtempSync(join(tmpdir(), "tpb-"));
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
  put("src/math.ts", source);
  put("tests/math.test.ts", suite);
  git("add", "-A");
  git("commit", "-qm", "work");
  const ev = await testProofStage({
    cwd: dir,
    baseRef: "main",
    command: "bun test",
    sandbox: { mode: "local" },
    timeoutMs,
  });
  const restored = readFileSync(join(dir, "src/math.ts"), "utf8") === source;
  return { status: ev.status, restored, baseline: ev.details?.["baseline"], reason: String(ev.details?.["reason"]) };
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

  test("one proven function does not prove the other one in the file", async () => {
    const two = `${SOURCE}\nexport function sub(a: number, b: number): number {\n  return a - b;\n}\n`;
    expect(await prove(HONEST, undefined, two)).toEqual({ status: "error", restored: true });
  });

  test("an untested-code declaration may be a glob", async () => {
    const spec = { requirements: { R1: "Untested code: `src/**`." } } as unknown as Spec;
    expect((await prove(FAKE, spec)).status).toBe("pass");
  });

  test("declaring another file excuses nothing", async () => {
    const spec = { requirements: { R1: "Untested code: `src/other.ts`." } } as unknown as Spec;
    expect((await prove(FAKE, spec)).status).toBe("error");
  });

  test("a block over the mutant limit is reported as not checked, not as proven", async () => {
    const two = `${SOURCE}\nexport function sub(a: number, b: number): number {\n  return a - b;\n}\n`;
    const result = await prove(HONEST, undefined, two, 1);
    expect(result.status).toBe("error");
    expect(result.reason).toContain("src/math.ts:5 (not checked: over the mutant limit)");
  });

  test("mutates code, never strings, comments or imports", () => {
    expect(mutate("  if (a === b) {")).toBe("  if (a !== b) {");
    expect(mutate("  return total;")).toBe("  return undefined as never;");
    expect(mutate('  log("a === b"); // x && y')).toBeUndefined();
    expect(mutate('import { a } from "b";')).toBeUndefined();
  });
});

describe("joint success baseline", () => {
  test("a red baseline errors before any mutant is attempted", async () => {
    const result = await proveBaseline(WRONG);
    expect(result.status).toBe("error");
    expect(result.restored).toBe(true);
    expect(result.baseline).toBe("fail");
    expect(result.reason).toContain("joint success");
  });

  test("a hung baseline errors before any mutant", async () => {
    const result = await proveBaseline(HANGS, SOURCE, 400);
    expect(result.status).toBe("error");
    expect(result.baseline).toBe("fail");
    expect(result.reason).toContain("joint success");
  });

  test("a green baseline proceeds and still proves a caught break", async () => {
    const result = await proveBaseline(HONEST);
    expect(result.status).toBe("pass");
    expect(result.restored).toBe(true);
    expect(result.baseline).toBe("pass");
  });

  test("a diff with no blocks skips the baseline", async () => {
    const result = await proveBaseline(HONEST, "// nothing here\n");
    expect(result.status).toBe("pass");
    expect(result.baseline).toBe("skipped");
  });
});

describe("gate guard", () => {
  test("holds undeclared workflow and action changes only", () => {
    const files = [".github/workflows/x.yml", "action.yml", "src/index.ts"];
    expect(undeclared(files, [])).toEqual([".github/workflows/x.yml", "action.yml"]);
    expect(undeclared(files, ["action.yml", ".github/**"])).toEqual([]);
    expect(undeclared(files, ["action.yml"])).toEqual([".github/workflows/x.yml"]);
  });

  test("the command exits 1 unless the base spec declares the change", () => {
    const dir = mkdtempSync(join(tmpdir(), "guard-"));
    mkdirSync(join(dir, ".shepherd/specs"), { recursive: true });
    writeFileSync(
      join(dir, ".shepherd/specs/ci-change.md"),
      "# change: ci\n\n## Goal\n\ng\n\n## Requirements\n\n- R1: Changes the gate: `action.yml`.\n\n## Out of scope\n\n- x\n\n## Expected places\n\n- action.yml\n\n## Acceptance checks\n\n- A1: ok\n\n## Risks\n\n- none",
    );
    // The real checkout is a git repository; declarations are dated from its history.
    for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base"]]) {
      Bun.spawnSync(["git", ...args], { cwd: dir });
    }
    const guard = (changed: string, body: string) =>
      Bun.spawnSync(["bun", join(import.meta.dir, "../scripts/gate-guard.ts")], {
        cwd: dir,
        stdin: Buffer.from(changed),
        env: { ...process.env, PR_BODY: body },
      }).exitCode;
    expect(guard("src/a.ts\n", "")).toBe(0);
    expect(guard("action.yml\n", "")).toBe(1);
    expect(guard("action.yml\n", "Spec: ci-change")).toBe(0);
    expect(guard("action.yml\n.github/x.yml\n", "Spec: ci-change")).toBe(1);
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
