/** Behaviour added or settled by the open-items bundle. */

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  const run = async (file: string, command = "test -f .shepherd.yaml"): Promise<{ exitCode: number; stdout: string }> => {
    const dir = tempDir();
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", "-c", "user.email=t@t.local", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], {
        cwd: dir,
      });
    git("init", "-q", "-b", "main");
    writeFileSync(
      join(dir, ".shepherd.yaml"),
      `gates:\n  tests:\n    command: "${command}"\n  security:\n    enabled: true\nsensitivePaths:\n  - "auth*"\ndocs:\n  enabled: false\n`,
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
  // git reset --hard main mutates the working tree — checkout-freeze detects it
  // and routes to needs-human with the mutation message (the sensitive-path
  // check does not fire because the verdict is already needs-human from the
  // mutation detection, not pass).
  const hidden = await run("auth.ts", "git reset -q --hard main");
  expect(hidden.exitCode).toBe(EXIT_CODES["needs-human"]);
  expect(hidden.stdout).toContain("command stages mutated the working tree");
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

test("expansion and symlinks cannot take a safe command outside the workspace", () => {
  const outside = tempDir();
  writeFileSync(join(outside, "secret"), "s");
  const root = tempDir();
  writeFileSync(join(root, "inside.txt"), "i");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.ts"), "a");
  symlinkSync(join(outside, "secret"), join(root, "link"));
  symlinkSync(join(outside, "secret"), join(root, "my link"));
  symlinkSync(outside, join(root, "dirlink"));
  symlinkSync(join(outside, "secret"), join(root, "-l"));
  symlinkSync(join(outside, "secret"), join(root, "a\\b"));
  symlinkSync(join(root, "inside.txt"), join(root, "ok-link"));
  const asks = [
    "git log HEAD@{1}",
    "cat {/etc/passwd,x}",
    "find . -name {\\},-o,-name,a,-delete}",
    "cat {x\\},/etc/passwd}",
    "sort --compress-prog=sh x",
    "sort --files0=inside.txt",
    "sort -T/x inside.txt",
    "uniq - inside.txt",
    "file -C -m inside.txt",
    "find -XL . -name x",
    "cat [[:alpha:]]ink",
    "cat -- -l",
    "diff src src",
    "tsc --noEmit --outDir .shepherd",
    "tsc --noEmit @args",
    "bunx tsc",
    "uniq inside.txt -c",
    "rg -.L s",
    "grep -r -2S s .",
    "file -0f inside.txt",
    "ls -1LR .",
    'cat "a\\b"',
    "cat src/*.ts",
    "sort -S 1b -* inside.txt",
    "rg --pr* x inside.txt",
    "find . -name x -delet?",
    "git diff --no-index --outp* a b",
    "uniq v*",
    "cat []l]ink",
    "cat inside.txt -l",
    "grep -nflink inside.txt",
    "cat link",
    'cat "my link"',
    "cat my\\ link",
    "cat dirlink/secret",
    "cat li*",
    "cat */secret",
    "cat .?/x",
    "grep -flink x",
    "grep -R s .",
    "rg --follow s",
    "find -L . -name x",
    "diff -r src src",
    "wc --files0-from=inside.txt",
  ];
  const auto = ["cat inside.txt", "tsc --noEmit", "bunx tsc --noEmit", "uniq -c inside.txt", "cat ok-link", "cat src/a.ts", "ls src", "grep -r 'a.*b' src", "cat missing"];
  for (const cmd of asks) expect({ cmd, safe: isSafeCommand(cmd, root) }).toEqual({ cmd, safe: false });
  for (const cmd of auto) expect({ cmd, safe: isSafeCommand(cmd, root) }).toEqual({ cmd, safe: true });
  expect(evaluatePermission([], "run_command", "cat link", { cwd: root }).effect).not.toBe("allow");
});

test("protected paths are judged by where a write lands", () => {
  const root = tempDir();
  mkdirSync(join(root, ".shepherd"));
  mkdirSync(join(root, ".git", "hooks"), { recursive: true });
  symlinkSync(".shepherd", join(root, "s"));
  symlinkSync(".git", join(root, "g"));
  symlinkSync(".shepherd/permissions.json", join(root, "dangling"));
  mkdirSync(join(root, "sub", "deep"), { recursive: true });
  symlinkSync("sub/deep", join(root, "d"));
  const effect = (path: string) => evaluatePermission([], "write_file", path, { cwd: root }).effect;
  for (const path of [".shepherd/permissions.json/", "d/../g/hooks/pre-commit", ".ſhepherd/permiſſions.json", ".ſhepherd.yaml", "s/overrides.jsonl", "g/hooks/pre-commit", "dangling", "sub/.git/config", ".shepherd.yaml/"]) {
    expect({ path, effect: effect(path) }).not.toEqual({ path, effect: "allow" });
  }
  expect(effect("src/a.ts")).toBe("allow");
});
