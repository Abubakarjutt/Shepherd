/** Behaviour added or settled by the open-items bundle. */

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandMentions } from "../src/chat/mentions";
import { buildSkillMessage } from "../src/chat/skills";
import type { Skill } from "../src/chat/skills";
import { evaluatePermission, isSafeCommand } from "../src/permissions/policy";
import { loadConfig } from "../src/config";
import { EXIT_CODES } from "../src/gates/verdict";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-open-"));
  dirs.push(dir);
  return dir;
};

test("reading outside the workspace is not auto-approved", () => {
  for (const cmd of ["cat /etc/passwd", "cat ~/.ssh/id_rsa", "cat ../secret", "grep -f/etc/passwd x", "diff a --to=/etc/x"]) {
    expect({ cmd, safe: isSafeCommand(cmd) }).toEqual({ cmd, safe: false });
  }
  for (const cmd of ["cat src/index.ts", "git log main..HEAD", "ls ./src", "git status 2>/dev/null"]) {
    expect({ cmd, safe: isSafeCommand(cmd) }).toEqual({ cmd, safe: true });
  }
});

test("a command template's @references stay literal; the typed line still attaches", () => {
  const dir = tempDir();
  writeFileSync(join(dir, "typed.txt"), "typed-content");
  writeFileSync(join(dir, "tmpl.txt"), "template-content");
  const out = expandMentions("Review @tmpl.txt @missing", dir, "/review @typed.txt");
  expect(out).toContain("typed-content");
  expect(out).not.toContain("template-content");
});

test("exit_plan_mode is not asked about twice, and a deny still holds", () => {
  const ask = [{ action: "*", effect: "ask" as const }];
  expect(evaluatePermission(ask, "exit_plan_mode", "", { interactive: true }).effect).toBe("allow");
  const deny = [{ action: "exit_plan_mode", effect: "deny" as const }];
  expect(evaluatePermission(deny, "exit_plan_mode", "", { interactive: true }).effect).toBe("deny");
});

test("a change to a sensitive path needs a person, and only then", async () => {
  const run = async (file: string): Promise<{ exitCode: number; stdout: string }> => {
    const dir = tempDir();
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", "-c", "user.email=t@t.local", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], {
        cwd: dir,
      });
    git("init", "-q", "-b", "main");
    writeFileSync(
      join(dir, ".shepherd.yaml"),
      'gates:\n  tests:\n    command: "test -f .shepherd.yaml"\n  security:\n    enabled: true\nsensitivePaths:\n  - "auth*"\ndocs:\n  enabled: false\n',
    );
    git("add", "-A");
    git("commit", "-qm", "base");
    git("checkout", "-qb", "pr");
    writeFileSync(join(dir, file), "x\n");
    git("add", "-A");
    git("commit", "-qm", "change");
    const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "index.ts"), "gate", "--cwd", dir, "--sandbox", "local"], {
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, SHEPHERD_BASE_SHA: "", SHEPHERD_BASE_REF: "main", SHEPHERD_SPEC: "", GITHUB_EVENT_PATH: "" },
    });
    const stdout = await new Response(proc.stdout).text();
    return { exitCode: await proc.exited, stdout };
  };
  const hit = await run("auth.ts");
  expect(hit.exitCode).toBe(EXIT_CODES["needs-human"]);
  expect(hit.stdout).toContain("sensitive paths changed: auth.ts");
  expect((await run("other.ts")).exitCode).toBe(EXIT_CODES.pass);
});

test("kind: oauth is rejected as an unknown kind", () => {
  const dir = tempDir();
  writeFileSync(join(dir, ".shepherd.yaml"), "providers:\n  c:\n    kind: oauth\n");
  expect(() => loadConfig(undefined, dir)).toThrow(/kind must be/);
});

test("harness-authored text with no typed source attaches nothing", () => {
  const dir = tempDir();
  writeFileSync(join(dir, "secret.txt"), "secret-content");
  const text = "- [pending] read @secret.txt and @missing";
  expect(expandMentions(text, dir, "")).toBe(text);
});

test("a skill body's @references stay literal; the typed line still attaches", () => {
  const dir = tempDir();
  writeFileSync(join(dir, "typed.txt"), "typed-content");
  writeFileSync(join(dir, "secret.txt"), "secret-content");
  const skill = { name: "s", description: "", content: "Read @secret.txt first", path: "s.md", source: "workspace" } as Skill;
  const message = buildSkillMessage(skill, "@typed.txt");
  expect(expandMentions(message, dir)).toContain("secret-content"); // scanned whole, it would attach
  const out = expandMentions(message, dir, "/s @typed.txt");
  expect(out).toContain("typed-content");
  expect(out).not.toContain("secret-content");
});
