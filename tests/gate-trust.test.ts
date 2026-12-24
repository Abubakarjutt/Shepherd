/** gate-trust: the gate is the base branch's, not the one the PR checkout brings. */

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_CODES, EXIT_CONFIG_ERROR } from "../src/gates/verdict";
import type { GateVerdict } from "../src/types";

const cli = join(import.meta.dir, "..", "src", "index.ts");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const config = (testCommand: string, extra = ""): string =>
  `gates:\n  tests:\n    command: "${testCommand}"\n  security:\n    enabled: true\n${extra}docs:\n  enabled: false\n`;

function git(cwd: string, ...args: string[]): void {
  const proc = Bun.spawnSync(
    ["git", "-c", "user.email=t@test.local", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args],
    { cwd, stderr: "pipe" },
  );
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
}

/** main holds `base` (if any); branch `pr` then applies `change`. */
function repo(base: string | null, change: (dir: string) => void): string {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-trust-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), ".shepherd/\n");
  if (base !== null) writeFileSync(join(dir, ".shepherd.yaml"), base);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  git(dir, "checkout", "-qb", "pr");
  change(dir);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "change", "--allow-empty");
  return dir;
}

async function gate(
  dir: string,
  args: string[] = [],
  env: Record<string, string> = {},
): Promise<{ exitCode: number; verdict: GateVerdict | null }> {
  const proc = Bun.spawn(["bun", cli, "gate", "--cwd", dir, "--sandbox", "local", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    env: {
      ...process.env,
      SHEPHERD_BASE_SHA: "",
      SHEPHERD_BASE_REF: "main",
      SHEPHERD_SPEC: "",
      GITHUB_EVENT_PATH: "",
      GITHUB_ACTIONS: "",
      ...env,
    },
  });
  const stdout = await new Response(proc.stdout).text();
  const exitCode = await proc.exited;
  return { exitCode, verdict: stdout.trim() === "" ? null : (JSON.parse(stdout) as GateVerdict) };
}

const source = (verdict: GateVerdict | null): unknown =>
  verdict?.evidence.find((e) => e.stage === "ingest")?.details?.["configSource"];

test("a branch that replaces the tests command is judged by the base command", async () => {
  const dir = repo(config("exit 7"), (d) => writeFileSync(join(d, ".shepherd.yaml"), config("test -f .gitignore")));
  for (const args of [[], ["--config", ".shepherd.yaml"], ["--config", join(dir, ".shepherd.yaml")]]) {
    const { exitCode, verdict } = await gate(dir, args);
    expect(exitCode).toBe(EXIT_CODES.fail);
    expect(source(verdict)).toBe("base");
  }
});

test("deleting the config does not remove the gate", async () => {
  const dir = repo(config("exit 7"), (d) => rmSync(join(d, ".shepherd.yaml")));
  expect((await gate(dir)).exitCode).toBe(EXIT_CODES.fail);
});

test("a config directory swapped for a symlink out of the repo still reads from the base", async () => {
  const outside = mkdtempSync(join(tmpdir(), "shepherd-outside-"));
  dirs.push(outside);
  writeFileSync(join(outside, "gate.yaml"), config("test -f .gitignore"));
  const dir = repo(null, () => {});
  git(dir, "checkout", "-q", "main");
  mkdirSync(join(dir, "ci"));
  writeFileSync(join(dir, "ci", "gate.yaml"), config("exit 7"));
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "config");
  git(dir, "checkout", "-qB", "pr");
  rmSync(join(dir, "ci"), { recursive: true });
  symlinkSync(outside, join(dir, "ci"));
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "swap");
  expect((await gate(dir, ["--config", "ci/gate.yaml"])).exitCode).toBe(EXIT_CODES.fail);
});

test("a config new in the branch cannot pass, even with every gate green", async () => {
  const dir = repo(null, (d) => writeFileSync(join(d, ".shepherd.yaml"), config("test -f .gitignore")));
  const { exitCode, verdict } = await gate(dir);
  expect(exitCode).toBe(EXIT_CODES["needs-human"]);
  expect(verdict?.reason).toContain("does not exist at base");
});

test("an unreadable base ref cannot pass", async () => {
  const dir = repo(config("test -f .gitignore"), () => {});
  const { exitCode } = await gate(dir, [], { SHEPHERD_BASE_REF: "no-such-ref" });
  expect(exitCode).toBe(EXIT_CODES["needs-human"]);
});

test("an unchanged config passes from the base ref", async () => {
  const dir = repo(config("test -f .gitignore"), (d) => writeFileSync(join(d, "a.txt"), "a"));
  const { exitCode, verdict } = await gate(dir);
  expect(exitCode).toBe(EXIT_CODES.pass);
  expect(source(verdict)).toBe("base");
});

test("an approver added by the branch cannot override", async () => {
  const dir = repo(config("exit 7", "approvers: []\n"), (d) =>
    writeFileSync(join(d, ".shepherd.yaml"), config("exit 7", 'approvers: ["mallory"]\n')),
  );
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: dir }).stdout.toString().trim();
  mkdirSync(join(dir, ".shepherd"));
  writeFileSync(
    join(dir, ".shepherd", "overrides.jsonl"),
    `${JSON.stringify({ approver: "mallory", reason: "r", headSha: head, createdAt: "2026-01-01T00:00:00Z" })}\n`,
  );
  expect((await gate(dir)).exitCode).toBe(EXIT_CODES.fail);
});

test("--worktree-config tries local edits, and is refused in GitHub Actions", async () => {
  const dir = repo(config("exit 7"), (d) => writeFileSync(join(d, ".shepherd.yaml"), config("test -f .gitignore")));
  const local = await gate(dir, ["--worktree-config"]);
  expect(local.exitCode).toBe(EXIT_CODES.pass);
  expect(source(local.verdict)).toBe("worktree");
  expect((await gate(dir, ["--worktree-config"], { GITHUB_ACTIONS: "true" })).exitCode).toBe(EXIT_CONFIG_ERROR);
});
