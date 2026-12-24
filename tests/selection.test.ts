/**
 * A3 task-adaptive gate selection tests — the file classifier (pure), the
 * changed-file computation against real temp git repos (committed + uncommitted
 * + untracked layers), and the fail-closed shape rules (unknown → no
 * adaptation). No gate commands run here; the pipeline-level wiring is covered
 * in pipeline.test.ts.
 */

import { test, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adaptivelySkipped,
  classifyFile,
  computeChangedFiles,
  selectChangeShape,
} from "../src/gates/selection";

const repoDirs: string[] = [];
afterAll(() => {
  for (const d of repoDirs) rmSync(d, { recursive: true, force: true });
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr.trim()}`);
  return stdout;
}

/** A git repo on `main` with one base commit; returns dir + base sha. */
async function makeRepo(): Promise<{ dir: string; baseSha: string }> {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-selection-"));
  repoDirs.push(dir);
  await git(dir, "init", "-b", "main");
  await git(dir, "config", "user.email", "shepherd@test.local");
  await git(dir, "config", "user.name", "Shepherd Test");
  await git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "app.ts"), "export const a = 1;\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "base");
  const baseSha = (await git(dir, "rev-parse", "HEAD")).trim();
  return { dir, baseSha };
}

// ── classifyFile (pure) ─────────────────────────────────────────────────

test("docs: prose extensions, doc basenames, docs/ directory", () => {
  expect(classifyFile("README.md")).toBe("docs");
  expect(classifyFile("docs/guide.md")).toBe("docs");
  expect(classifyFile("CHANGELOG")).toBe("docs");
  expect(classifyFile("LICENSE.txt")).toBe("docs");
  expect(classifyFile("docs/architecture.drawio")).toBe("docs");
  // A code file under docs/ is SOURCE — fail-closed: code changes keep the
  // code gates running even inside a documentation folder.
  expect(classifyFile("docs/helper.ts")).toBe("source");
  expect(classifyFile("docs/example.py")).toBe("source");
});

test("tests: directory membership and naming patterns", () => {
  expect(classifyFile("tests/foo.test.ts")).toBe("tests");
  expect(classifyFile("src/__tests__/thing.ts")).toBe("tests");
  expect(classifyFile("spec/models.js")).toBe("tests");
  expect(classifyFile("pkg/handler_test.go")).toBe("tests");
  expect(classifyFile("tests/conftest.py")).toBe("tests");
  expect(classifyFile("conftest.py")).toBe("tests");
  // Test-dir membership anywhere in the path wins over the doc extension —
  // over-detection is the safe direction (it keeps the shape at "code").
  expect(classifyFile("src/test/helpers.md")).toBe("tests");
  // Prose that merely mentions tests is docs.
  expect(classifyFile("docs/test-plan.md")).toBe("docs");
});

test("deps: manifests and lockfiles beat the generic .txt doc rule", () => {
  expect(classifyFile("package.json")).toBe("deps");
  expect(classifyFile("bun.lockb")).toBe("deps");
  expect(classifyFile("go.mod")).toBe("deps");
  expect(classifyFile("Cargo.lock")).toBe("deps");
  expect(classifyFile("pyproject.toml")).toBe("deps");
  expect(classifyFile("requirements.txt")).toBe("deps");
  expect(classifyFile("requirements-dev.txt")).toBe("deps");
});

test("config-ci: shepherd config, github workflows, container definitions", () => {
  expect(classifyFile(".shepherd.yaml")).toBe("config-ci");
  expect(classifyFile(".github/workflows/ci.yml")).toBe("config-ci");
  expect(classifyFile("Dockerfile")).toBe("config-ci");
  expect(classifyFile("docker-compose.yml")).toBe("config-ci");
});

test("config-ci: extensionless dotfiles are config, not source", () => {
  expect(classifyFile(".gitignore")).toBe("config-ci");
  expect(classifyFile(".npmrc")).toBe("config-ci");
  expect(classifyFile(".editorconfig")).toBe("config-ci");
  expect(classifyFile(".dockerignore")).toBe("config-ci");
  expect(classifyFile(".envrc")).toBe("config-ci");
  expect(classifyFile("sub/.gitignore")).toBe("config-ci"); // any depth
  // Boundary: a dotfile WITH an extension is not caught — stays source.
  expect(classifyFile(".babelrc.js")).toBe("source");
});

test("source: everything else", () => {
  expect(classifyFile("src/index.ts")).toBe("source");
  expect(classifyFile("cmd/main.go")).toBe("source");
  expect(classifyFile("Makefile")).toBe("source");
  expect(classifyFile("weird/custom.ext")).toBe("source");
});

test("adaptivelySkipped covers the code gates and never tests/security", () => {
  for (const stage of ["lint", "typecheck", "build", "advanced-tests", "runtime", "coverage", "ai-review"] as const) {
    expect(adaptivelySkipped(stage)).toBe(true);
  }
  expect(adaptivelySkipped("tests")).toBe(false);
  expect(adaptivelySkipped("security")).toBe(false);
  expect(adaptivelySkipped("ingest")).toBe(false);
  expect(adaptivelySkipped("hooks")).toBe(false);
});

// ── computeChangedFiles (real git repos) ─────────────────────────────────

test("committed changes since base are listed", async () => {
  const { dir, baseSha } = await makeRepo();
  writeFileSync(join(dir, "README.md"), "# hello\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "docs");
  const result = await computeChangedFiles(dir, baseSha);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.files).toEqual(["README.md"]);
});

test("uncommitted worktree changes and untracked files are included", async () => {
  const { dir, baseSha } = await makeRepo();
  // Uncommitted edit to a tracked file.
  writeFileSync(join(dir, "app.ts"), "export const a = 2;\n");
  // Untracked new file.
  writeFileSync(join(dir, "notes.md"), "# notes\n");
  const result = await computeChangedFiles(dir, baseSha);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.files.sort()).toEqual(["app.ts", "notes.md"]);
});

test("an invalid base ref is an error, not a crash", async () => {
  const { dir } = await makeRepo();
  const result = await computeChangedFiles(dir, "no-such-ref-1234567890ab");
  expect(result.ok).toBe(false);
});

// ── selectChangeShape (fail-closed rules) ────────────────────────────────

test("docs-only change → docs-only shape", async () => {
  const { dir, baseSha } = await makeRepo();
  writeFileSync(join(dir, "README.md"), "# hello\n");
  writeFileSync(join(dir, "guide.md"), "# guide\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "docs");
  const selection = await selectChangeShape(dir, baseSha);
  expect(selection.shape).toBe("docs-only");
  expect(selection.files.sort()).toEqual(["README.md", "guide.md"]);
  expect(selection.kinds.docs).toBe(2);
  expect(selection.reason).toBeUndefined();
});

test("any code/test/config/deps change → code shape (never docs-only)", async () => {
  const { dir, baseSha } = await makeRepo();
  writeFileSync(join(dir, "README.md"), "# hello\n");
  writeFileSync(join(dir, "app.ts"), "export const a = 2;\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "mixed");
  const selection = await selectChangeShape(dir, baseSha);
  expect(selection.shape).toBe("code");
  expect(selection.kinds.docs).toBe(1);
  expect(selection.kinds.source).toBe(1);
});

test("no base ref → unknown, fail-closed", async () => {
  const { dir } = await makeRepo();
  const selection = await selectChangeShape(dir, undefined);
  expect(selection.shape).toBe("unknown");
  expect(selection.files).toEqual([]);
  expect(selection.reason).toContain("no base ref");
  expect(selection.reason).toContain("fail-closed");
});

test("blank base ref → unknown, fail-closed", async () => {
  const { dir } = await makeRepo();
  const selection = await selectChangeShape(dir, "   ");
  expect(selection.shape).toBe("unknown");
  expect(selection.reason).toContain("no base ref");
});

test("invalid base ref → unknown with the git error named", async () => {
  const { dir } = await makeRepo();
  const selection = await selectChangeShape(dir, "no-such-ref-1234567890ab");
  expect(selection.shape).toBe("unknown");
  expect(selection.reason).toContain("change detection failed");
  expect(selection.reason).toContain("fail-closed");
});

test("empty diff (nothing changed since base) → unknown, fail-closed", async () => {
  const { dir, baseSha } = await makeRepo();
  // No edits at all — HEAD == base, clean worktree, no untracked files.
  const selection = await selectChangeShape(dir, baseSha);
  expect(selection.shape).toBe("unknown");
  expect(selection.reason).toContain("no changed files");
});

test("non-git directory → unknown (git failure), never a crash", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-selection-nogit-"));
  repoDirs.push(dir);
  const selection = await selectChangeShape(dir, "main");
  expect(selection.shape).toBe("unknown");
  expect(selection.reason).toContain("change detection failed");
});

// ── A7: rename detection (git diff --name-status -M) ────────────────────

test("committed rename contributes BOTH old and new paths", async () => {
  const { dir, baseSha } = await makeRepo();
  await git(dir, "mv", "app.ts", "lib.ts");
  await git(dir, "commit", "-m", "move");
  const result = await computeChangedFiles(dir, baseSha);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.files.sort()).toEqual(["app.ts", "lib.ts"]);
  const selection = await selectChangeShape(dir, baseSha);
  expect(selection.shape).toBe("code");
  expect(selection.kinds.source).toBe(2);
});

test("rename into docs land keeps the shape at code (fail-closed at both addresses)", async () => {
  const { dir, baseSha } = await makeRepo();
  mkdirSync(join(dir, "docs"), { recursive: true });
  await git(dir, "mv", "app.ts", "docs/app.md");
  await git(dir, "commit", "-m", "move");
  const selection = await selectChangeShape(dir, baseSha);
  expect(selection.shape).toBe("code");
  expect(selection.kinds.source).toBe(1);
  expect(selection.kinds.docs).toBe(1);
});

test("rename with modification contributes both paths", async () => {
  const { dir, baseSha } = await makeRepo();
  await git(dir, "mv", "app.ts", "lib.ts");
  writeFileSync(join(dir, "lib.ts"), "export const a = 2;\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "move+edit");
  const result = await computeChangedFiles(dir, baseSha);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.files.sort()).toEqual(["app.ts", "lib.ts"]);
});

test("staged (uncommitted) rename is detected in the worktree layer", async () => {
  const { dir, baseSha } = await makeRepo();
  await git(dir, "mv", "app.ts", "lib.ts"); // staged, not committed
  const result = await computeChangedFiles(dir, baseSha);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.files.sort()).toEqual(["app.ts", "lib.ts"]);
});

test("pure docs rename stays docs-only (behavior preservation: floor + probes still run)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-selection-docsrename-"));
  repoDirs.push(dir);
  await git(dir, "init", "-b", "main");
  await git(dir, "config", "user.email", "shepherd@test.local");
  await git(dir, "config", "user.name", "Shepherd Test");
  await git(dir, "config", "commit.gpgsign", "false");
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "docs", "old.md"), "# old\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "base");
  const baseSha = (await git(dir, "rev-parse", "HEAD")).trim();
  await git(dir, "mv", "docs/old.md", "docs/new.md");
  await git(dir, "commit", "-m", "rename");
  const selection = await selectChangeShape(dir, baseSha);
  expect(selection.shape).toBe("docs-only");
  expect(selection.files.sort()).toEqual(["docs/new.md", "docs/old.md"]);
});