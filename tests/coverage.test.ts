/**
 * G3 coverage stage tests — data-source priority (istanbul summary → lcov →
 * percentage text), threshold mapping, spawn/timeout/exit-error handling, and
 * diff coverage against a temporary git fixture repo. Local sandbox only; no
 * network, no live API calls.
 */

import { test, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coverageStage } from "../src/gates/stages/coverage";
import type { SandboxConfig } from "../src/types";

const local: SandboxConfig = { mode: "local" };
const tempDirs: string[] = [];
afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Run the stage with the given command; coverage files live in `dir`. */
async function stage(
  dir: string,
  command: string,
  opts: { minOverall?: number; minDiff?: number; baseRef?: string; timeoutMs?: number } = {},
) {
  return coverageStage({
    command,
    sandbox: local,
    timeoutMs: opts.timeoutMs ?? 10_000,
    cwd: dir,
    minOverall: opts.minOverall,
    minDiff: opts.minDiff,
    baseRef: opts.baseRef,
  });
}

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

/**
 * A repo on `main`: base commit a.txt "L1..L5", then HEAD replacing lines 2
 * and 5 and appending a comment line 6 (changed lines {2,5,6}) plus a brand-new
 * untracked-then-committed file b.txt (changed {1}, absent from lcov).
 * lcov.info reports a.txt with DA records on lines 1, 2, 5 only.
 */
async function makeDiffRepo(): Promise<{ dir: string; baseSha: string }> {
  const dir = makeDir("shepherd-cov-git-");
  await git(dir, "init", "-b", "main");
  await git(dir, "config", "user.email", "shepherd@test.local");
  await git(dir, "config", "user.name", "Shepherd Test");
  await git(dir, "config", "commit.gpgsign", "false");

  writeFileSync(join(dir, "a.txt"), "L1\nL2\nL3\nL4\nL5\n");
  // Reports are build output: a committed one is rejected as author-supplied.
  writeFileSync(join(dir, ".gitignore"), "coverage/\n");
  mkdirSync(join(dir, "coverage"), { recursive: true });
  writeFileSync(
    join(dir, "coverage", "lcov.info"),
    "TN:\nSF:a.txt\nDA:1,1\nDA:2,0\nDA:5,3\nLF:5\nLH:3\nend_record=\n",
  );
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "base");
  const baseSha = (await git(dir, "rev-parse", "HEAD")).trim();

  writeFileSync(join(dir, "a.txt"), "L1\nX2\nL3\nL4\nX5\n# note\n");
  writeFileSync(join(dir, "b.txt"), "B1\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "change");
  return { dir, baseSha };
}

// ── Data sources ─────────────────────────────────────────────────────────

test("istanbul coverage-summary.json is the preferred source", async () => {
  const dir = makeDir("shepherd-cov-");
  mkdirSync(join(dir, "coverage"), { recursive: true });
  writeFileSync(join(dir, "coverage", "coverage-summary.json"), JSON.stringify({
    total: { lines: { pct: 85.9, covered: 859, total: 1000 } },
  }));
  const ev = await stage(dir, "true", { minOverall: 80 });
  expect(ev.status).toBe("pass");
  expect(ev.details?.source).toBe("istanbul-summary");
  expect(ev.details?.overall).toBe(85.9);
});

test("overall threshold below → fail with the failure listed", async () => {
  const dir = makeDir("shepherd-cov-");
  mkdirSync(join(dir, "coverage"), { recursive: true });
  writeFileSync(join(dir, "coverage", "coverage-summary.json"), JSON.stringify({
    total: { lines: { pct: 50 } },
  }));
  const ev = await stage(dir, "true", { minOverall: 80 });
  expect(ev.status).toBe("fail");
  const failures = ev.details?.failures;
  expect(JSON.stringify(failures)).toContain("overall coverage 50% < minOverall 80%");
});

test("lcov.info LF/LH sums give overall coverage", async () => {
  const dir = makeDir("shepherd-cov-");
  mkdirSync(join(dir, "coverage"), { recursive: true });
  writeFileSync(
    join(dir, "coverage", "lcov.info"),
    "TN:\nSF:a.ts\nDA:1,1\nDA:2,1\nDA:3,0\nLF:3\nLH:2\nend_record=\n",
  );
  const ev = await stage(dir, "true", { minOverall: 60 });
  expect(ev.status).toBe("pass");
  expect(ev.details?.source).toBe("lcov");
  expect(ev.details?.overall).toBeCloseTo(66.67, 1);
});

test("istanbul-style percentage text: Lines, Statements, All files", async () => {
  const lines = await stage(makeDir("shepherd-cov-"), "echo 'Lines: 91.5%'", {});
  expect(lines.status).toBe("pass");
  expect(lines.details?.source).toBe("text");
  expect(lines.details?.overall).toBe(91.5);

  const stmts = await stage(makeDir("shepherd-cov-"), "echo 'Statements: 85%'", {});
  expect(stmts.details?.overall).toBe(85);

  const table = await stage(makeDir("shepherd-cov-"), "echo 'All files | 85.5 | 100 | 80'", {});
  expect(table.details?.overall).toBe(85.5);
});

// ── Command failures ─────────────────────────────────────────────────────

test("coverage command exiting non-zero → fail (the run itself failed)", async () => {
  const dir = makeDir("shepherd-cov-");
  const ev = await stage(dir, "echo oops >&2; exit 3", {});
  expect(ev.status).toBe("fail");
  expect(JSON.stringify(ev.details?.reason)).toContain("exited with code 3");
});

test("exit 0 but no parseable data → error (never a silent pass)", async () => {
  const dir = makeDir("shepherd-cov-");
  const ev = await stage(dir, "echo 'no coverage here'", {});
  expect(ev.status).toBe("error");
  expect(JSON.stringify(ev.details?.reason)).toContain("coverage data not found");
});

test("timeout → error", async () => {
  const dir = makeDir("shepherd-cov-");
  const ev = await stage(dir, "sleep 3", { timeoutMs: 200 });
  expect(ev.status).toBe("error");
  expect(JSON.stringify(ev.details?.reason)).toContain("timed out");
});

// ── Diff coverage ────────────────────────────────────────────────────────

test("minDiff without lcov DA data → error with diffNote (or fail if a threshold already failed)", async () => {
  // Text source: no per-line data, so diff coverage cannot run.
  const dirText = makeDir("shepherd-cov-");
  const err = await stage(dirText, "echo 'Lines: 91.5%'", { minDiff: 80 });
  expect(err.status).toBe("error");
  expect(JSON.stringify(err.details?.diffNote)).toContain("requires lcov.info per-line coverage");

  // Same impossibility, but overall already failed → fail outranks error.
  const dirFail = makeDir("shepherd-cov-");
  const fail = await stage(dirFail, "echo 'Lines: 50%'", { minOverall: 80, minDiff: 80 });
  expect(fail.status).toBe("fail");
  expect(JSON.stringify(fail.details?.diffNote)).toContain("requires lcov.info per-line coverage");
});

test("minDiff without a base ref → error", async () => {
  const { dir, baseSha } = await makeDiffRepo();
  expect(baseSha).toMatch(/^[0-9a-f]{40}$/);
  const ev = await stage(dir, "true", { minDiff: 80 }); // no baseRef passed
  expect(ev.status).toBe("error");
  expect(JSON.stringify(ev.details?.diffNote)).toContain("requires a base ref");
});

test("diff coverage: covered/missed changed lines, non-coverable lines ignored", async () => {
  const { dir, baseSha } = await makeDiffRepo();
  // Changed lines {2,5,6}: line 2 DA hit 0 → missed; line 5 DA hit 3 → covered;
  // line 6 (comment) has no DA record → not coverable; b.txt absent from lcov → ignored.
  // → coverable 2, covered 1 → 50%.
  const fail = await stage(dir, "true", { minDiff: 80, baseRef: baseSha });
  expect(fail.status).toBe("fail");
  expect(fail.details?.diffPct).toBe(50);
  expect(fail.details?.coverableChangedLines).toBe(2);
  expect(JSON.stringify(fail.details?.failures)).toContain("diff coverage 50% < minDiff 80%");

  const pass = await stage(dir, "true", { minDiff: 40, baseRef: baseSha });
  expect(pass.status).toBe("pass");
  expect(pass.details?.diffPct).toBe(50);
});

test("zero coverable changed lines → vacuous pass, noted in details", async () => {
  const dir = makeDir("shepherd-cov-vacuous-");
  await git(dir, "init", "-b", "main");
  await git(dir, "config", "user.email", "shepherd@test.local");
  await git(dir, "config", "user.name", "Shepherd Test");
  await git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "a.txt"), "L1\nL2\nL3\n");
  writeFileSync(join(dir, ".gitignore"), "coverage/\n");
  mkdirSync(join(dir, "coverage"), { recursive: true });
  writeFileSync(
    join(dir, "coverage", "lcov.info"),
    "TN:\nSF:a.txt\nDA:1,1\nDA:2,0\nDA:3,1\nLF:3\nLH:2\nend_record=\n",
  );
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "base");
  const baseSha = (await git(dir, "rev-parse", "HEAD")).trim();
  // HEAD only appends a comment line — no DA record → nothing coverable.
  writeFileSync(join(dir, "a.txt"), "L1\nL2\nL3\n# comment\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "comment");

  const ev = await stage(dir, "true", { minDiff: 80, baseRef: baseSha });
  expect(ev.status).toBe("pass");
  expect(ev.details?.diffPct).toBe(100);
  expect(ev.details?.coverableChangedLines).toBe(0);
});

test("docker-style absolute lcov paths normalize to repo-relative", async () => {
  const { dir, baseSha } = await makeDiffRepo();
  // Rewrite lcov with /workspace/-prefixed paths (what docker mode produces).
  writeFileSync(
    join(dir, "coverage", "lcov.info"),
    "TN:\nSF:/workspace/a.txt\nDA:1,1\nDA:2,0\nDA:5,3\nLF:5\nLH:3\nend_record=\n",
  );
  const ev = await stage(dir, "true", { minDiff: 40, baseRef: baseSha });
  expect(ev.status).toBe("pass");
  expect(ev.details?.diffPct).toBe(50);
});
test("a committed report the run did not rewrite is ignored", async () => {
  const dir = makeDir("shepherd-cov-committed-");
  await git(dir, "init", "-b", "main");
  await git(dir, "config", "user.email", "shepherd@test.local");
  await git(dir, "config", "user.name", "Shepherd Test");
  await git(dir, "config", "commit.gpgsign", "false");
  mkdirSync(join(dir, "coverage"), { recursive: true });
  writeFileSync(join(dir, "coverage", "coverage-summary.json"), '{"total":{"lines":{"pct":100}}}');
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "forged");
  await Bun.sleep(20);
  const ev = await stage(dir, "true", { minOverall: 90 });
  expect(ev.status).toBe("error");
});

test("a coverage table is read from its % Lines column, not the first one", async () => {
  const dir = makeDir("shepherd-cov-table-");
  const ev = await stage(dir, "printf 'File | %% Funcs | %% Lines |\\nAll files | 100.00 | 12.00 |\\n'", { minOverall: 90 });
  expect(ev.status).toBe("fail");
  expect(ev.details?.overall).toBe(12);
});
