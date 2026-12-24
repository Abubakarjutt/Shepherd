/**
 * diff.ts tests — base-ref detection, changed-line parsing, diff text.
 * All tests use temporary git fixture repos built with Bun.spawn (local git
 * only; no network, no live API calls).
 */

import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectBaseRef, changedLines, diffText } from "../src/gates/diff";

const tempDirs: string[] = [];
afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
  for (const k of ["SHEPHERD_BASE_SHA", "SHEPHERD_BASE_REF"]) delete process.env[k];
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr.trim()}`);
  return stdout;
}

/** Set env vars for one test, restoring the previous values afterwards. */
async function withEnv(values: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(values)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/**
 * A repo on `main` with one base commit, then a HEAD commit that:
 *   - edits a.txt in two hunks (line 1 replaced; line 5 replaced + line 6 appended)
 *   - deletes the last line of keep.txt (deletion-only hunk → no added lines)
 *   - adds a whole new file c.txt
 */
async function makeRepo(): Promise<{ dir: string; baseSha: string; headSha: string }> {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-diff-"));
  tempDirs.push(dir);
  await git(dir, "init", "-b", "main");
  await git(dir, "config", "user.email", "shepherd@test.local");
  await git(dir, "config", "user.name", "Shepherd Test");
  await git(dir, "config", "commit.gpgsign", "false");

  writeFileSync(join(dir, "a.txt"), "L1\nL2\nL3\nL4\nL5\n");
  writeFileSync(join(dir, "keep.txt"), "K1\nK2\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "base");
  const baseSha = (await git(dir, "rev-parse", "HEAD")).trim();

  writeFileSync(join(dir, "a.txt"), "X1\nL2\nL3\nL4\nX5\nX6\n");
  writeFileSync(join(dir, "keep.txt"), "K1\n");
  writeFileSync(join(dir, "c.txt"), "C1\nC2\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "change");
  const headSha = (await git(dir, "rev-parse", "HEAD")).trim();
  return { dir, baseSha, headSha };
}

// ── detectBaseRef ───────────────────────────────────────────────────────

test("SHEPHERD_BASE_SHA wins over everything", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-nogit-"));
  tempDirs.push(dir);
  await withEnv({ SHEPHERD_BASE_SHA: "abc123", SHEPHERD_BASE_REF: "origin/main" }, async () => {
    const base = await detectBaseRef(dir);
    expect(base).toEqual({ ref: "abc123", source: "env-sha" });
  });
});

test("SHEPHERD_BASE_REF is used when no SHA is set", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-nogit-"));
  tempDirs.push(dir);
  await withEnv({ SHEPHERD_BASE_SHA: undefined, SHEPHERD_BASE_REF: "release/1.2" }, async () => {
    const base = await detectBaseRef(dir);
    expect(base).toEqual({ ref: "release/1.2", source: "env-ref" });
  });
});

test("blank env values are treated as unset", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-nogit-"));
  tempDirs.push(dir);
  await withEnv({ SHEPHERD_BASE_SHA: "   ", SHEPHERD_BASE_REF: "" }, async () => {
    const base = await detectBaseRef(dir);
    expect(base).toBeNull();
  });
});

test("git candidates: a repo with main resolves source 'git'", async () => {
  const { dir } = await makeRepo();
  await withEnv({ SHEPHERD_BASE_SHA: undefined, SHEPHERD_BASE_REF: undefined }, async () => {
    const base = await detectBaseRef(dir);
    expect(base).toEqual({ ref: "main", source: "git" });
  });
});

test("no base anywhere → null (diff-dependent gates route to needs-human)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-nogit-"));
  tempDirs.push(dir);
  await withEnv({ SHEPHERD_BASE_SHA: undefined, SHEPHERD_BASE_REF: undefined }, async () => {
    expect(await detectBaseRef(dir)).toBeNull();
  });
});

test("stale event SHA strictly ancestor of main, checkout merged beyond → substituted (stale-sha)", async () => {
  const { dir, baseSha } = await makeRepo();
  // The CI topology: the checkout (a merge commit) advanced past the base
  // branch — main is a strict ancestor of HEAD.
  await git(dir, "checkout", "-b", "work");
  writeFileSync(join(dir, "w.txt"), "W1\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "checkout commit");
  await withEnv({ SHEPHERD_BASE_SHA: baseSha, SHEPHERD_BASE_REF: undefined }, async () => {
    const base = await detectBaseRef(dir);
    expect(base).toEqual({ ref: "main", source: "stale-sha", superseded: baseSha });
  });
});

test("candidate IS the checkout (local single-branch run) → kept as env-sha", async () => {
  // makeRepo leaves HEAD on main's tip: the event SHA is a strict ancestor of
  // the candidate, but the candidate is not an ancestor of HEAD — substituting
  // would empty the diff and blind the gate, so the env SHA is kept.
  const { dir, baseSha } = await makeRepo();
  await withEnv({ SHEPHERD_BASE_SHA: baseSha, SHEPHERD_BASE_REF: undefined }, async () => {
    const base = await detectBaseRef(dir);
    expect(base).toEqual({ ref: baseSha, source: "env-sha" });
  });
});

test("event SHA equal to main's HEAD → kept as env-sha (not stale)", async () => {
  const { dir, headSha } = await makeRepo();
  await withEnv({ SHEPHERD_BASE_SHA: headSha, SHEPHERD_BASE_REF: undefined }, async () => {
    const base = await detectBaseRef(dir);
    expect(base).toEqual({ ref: headSha, source: "env-sha" });
  });
});

test("event SHA on a diverged branch → kept as env-sha (fail-closed)", async () => {
  const { dir, baseSha } = await makeRepo();
  await git(dir, "checkout", "-b", "diverged", baseSha);
  writeFileSync(join(dir, "d.txt"), "D1\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "divergent change");
  const divSha = (await git(dir, "rev-parse", "HEAD")).trim();
  await git(dir, "checkout", "main");
  await withEnv({ SHEPHERD_BASE_SHA: divSha, SHEPHERD_BASE_REF: undefined }, async () => {
    const base = await detectBaseRef(dir);
    expect(base).toEqual({ ref: divSha, source: "env-sha" });
  });
});

test("unresolvable event SHA with a candidate present → kept as env-sha", async () => {
  const { dir } = await makeRepo();
  const ghost = "0000000000000000000000000000000000000001";
  await withEnv({ SHEPHERD_BASE_SHA: ghost, SHEPHERD_BASE_REF: undefined }, async () => {
    const base = await detectBaseRef(dir);
    expect(base).toEqual({ ref: ghost, source: "env-sha" });
  });
});

// ── changedLines ─────────────────────────────────────────────────────────

test("changedLines: hunks, new files and deletion-only files", async () => {
  const { dir, baseSha } = await makeRepo();
  const result = await changedLines(dir, baseSha);
  expect(result.ok).toBe(true);
  if (!result.ok) return;

  const files = result.files;
  // a.txt: two hunks — line 1 replaced; line 5 replaced + line 6 appended.
  expect([...(files.get("a.txt") ?? [])].sort((x, y) => x - y)).toEqual([1, 5, 6]);
  // c.txt: whole new file → all its lines.
  expect([...(files.get("c.txt") ?? [])].sort((x, y) => x - y)).toEqual([1, 2]);
  // keep.txt: deletion-only hunk contributes no lines, but the file is "changed".
  expect(files.has("keep.txt")).toBe(true);
  expect(files.get("keep.txt")?.size).toBe(0);
  expect(files.size).toBe(3);
});

test("changedLines against HEAD itself → no files changed", async () => {
  const { dir, headSha } = await makeRepo();
  const result = await changedLines(dir, headSha);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.files.size).toBe(0);
});

test("changedLines with a bad base → error naming the base", async () => {
  const { dir } = await makeRepo();
  const result = await changedLines(dir, "no-such-ref-xyz");
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toContain("no-such-ref-xyz");
});

test("changedLines outside a git repo → error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-nogit-"));
  tempDirs.push(dir);
  const result = await changedLines(dir, "main");
  expect(result.ok).toBe(false);
});

// ── diffText ─────────────────────────────────────────────────────────────

test("diffText: file count and full text", async () => {
  const { dir, baseSha } = await makeRepo();
  const result = await diffText(dir, baseSha);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.fileCount).toBe(3);
  expect(result.truncated).toBe(false);
  expect(result.text).toContain("diff --git a/a.txt b/a.txt");
  expect(result.text).toContain("+X1");
});

test("diffText: truncation to maxChars", async () => {
  const { dir, baseSha } = await makeRepo();
  const result = await diffText(dir, baseSha, 50);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.truncated).toBe(true);
  expect(result.text.length).toBe(50);
});

test("diffText against HEAD itself → empty text, zero files", async () => {
  const { dir, headSha } = await makeRepo();
  const result = await diffText(dir, headSha);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.text).toBe("");
  expect(result.fileCount).toBe(0);
});

test("diffText with a bad base → error", async () => {
  const { dir } = await makeRepo();
  const result = await diffText(dir, "no-such-ref-xyz");
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toContain("no-such-ref-xyz");
});