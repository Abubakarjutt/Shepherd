/**
 * D1 custom slash commands — multi-source discovery (Claude Code user/project
 * command dirs, Shepherd workspace markdown), precedence dedup, template
 * rendering with $ARGUMENTS/$1-$9 substitution, and the /name resolution
 * (command over skill). ALL pure units on tmpdir fixtures; no live API calls.
 *
 * Every loadCustomCommands call passes an explicit isolated homeDir so the
 * run never picks up the machine's real ~/.claude/commands.
 */
import { test, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  commandsDir,
  loadCustomCommands,
  renderCustomCommand,
  resolveSlashInvocation,
} from "../src/chat/commands";
import type { CustomCommand } from "../src/chat/commands";
import type { Skill } from "../src/chat/skills";

const root = mkdtempSync(join(tmpdir(), "shepherd-commands-"));
/** Isolated stand-in for the real home — NO test writes into it; tests that
 *  need user-source commands get a fresh makeHome() directory instead, so
 *  nothing ever leaks across tests. */
const home = join(root, "empty-home");
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A workspace root for tests that need one; fresh per caller. */
let wsSeq = 0;
function makeWorkspace(): string {
  const ws = join(root, `ws-${wsSeq++}`);
  mkdirSync(ws, { recursive: true });
  return ws;
}

/** A fresh isolated home per caller — for the tests that write ~/.claude/commands fixtures. */
let homeSeq = 0;
function makeHome(): string {
  const h = join(root, `home-${homeSeq++}`);
  mkdirSync(h, { recursive: true });
  return h;
}

function writeCommand(dir: string, file: string, body: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), body);
}

/** A command literal for tests that don't load from disk. */
function fakeCommand(overrides: Partial<CustomCommand> = {}): CustomCommand {
  return {
    name: "deploy",
    description: "Deploy the app.",
    template: "Deploy $ARGUMENTS now",
    path: "/x/deploy.md",
    source: "workspace",
    ...overrides,
  };
}

/** A skill literal for resolver tests. */
function fakeSkill(overrides: Partial<Skill> = {}): Skill {
  return {
    name: "review",
    description: "Review changes.",
    content: "Step 1. Step 2.",
    path: "/x/review.md",
    source: "workspace",
    ...overrides,
  };
}

// ---------------------------------------------------------------- discovery

test("workspace .md discovered — stem name, frontmatter description, body template", () => {
  const ws = makeWorkspace();
  writeCommand(commandsDir(ws), "deploy.md", "---\ndescription: Deploy the app.\n---\nDeploy $ARGUMENTS now");
  const commands = loadCustomCommands(ws, home);
  expect(commands.length).toBe(1);
  expect(commands[0]?.name).toBe("deploy");
  expect(commands[0]?.description).toBe("Deploy the app.");
  expect(commands[0]?.template).toBe("Deploy $ARGUMENTS now");
  expect(commands[0]?.source).toBe("workspace");
  expect(commands[0]?.path).toBe(join(commandsDir(ws), "deploy.md"));
});

test("workspace .markdown accepted; other extensions ignored", () => {
  const ws = makeWorkspace();
  writeCommand(commandsDir(ws), "notes.markdown", "Summarize $ARGUMENTS");
  writeCommand(commandsDir(ws), "ignore.txt", "not a command");
  const commands = loadCustomCommands(ws, home);
  expect(commands.map((c) => c.name)).toEqual(["notes"]);
});

test("Claude Code project + user dirs discovered with their sources", () => {
  const ws = makeWorkspace();
  const userHome = makeHome();
  writeCommand(join(ws, ".claude", "commands"), "fix.md", "Fix $ARGUMENTS");
  writeCommand(join(userHome, ".claude", "commands"), "release.md", "Release $1");
  const commands = loadCustomCommands(ws, userHome);
  expect(commands.map((c) => c.source)).toContain("claude-project");
  expect(commands.map((c) => c.source)).toContain("claude-user");
  const fix = commands.find((c) => c.name === "fix");
  const release = commands.find((c) => c.name === "release");
  expect(fix?.template).toBe("Fix $ARGUMENTS");
  expect(release?.template).toBe("Release $1");
});

test("precedence: workspace wins over claude-project wins over claude-user on the same name", () => {
  const ws = makeWorkspace();
  const userHome = makeHome();
  writeCommand(join(userHome, ".claude", "commands"), "deploy.md", "user deploy");
  writeCommand(join(ws, ".claude", "commands"), "deploy.md", "project deploy");
  writeCommand(commandsDir(ws), "deploy.md", "workspace deploy");
  const commands = loadCustomCommands(ws, userHome);
  expect(commands.length).toBe(1);
  expect(commands[0]?.source).toBe("workspace");
  expect(commands[0]?.template).toBe("workspace deploy");
});

test("name frontmatter overrides the filename stem", () => {
  const ws = makeWorkspace();
  writeCommand(commandsDir(ws), "custom-name.md", "---\nname: renamed\n---\nbody");
  const commands = loadCustomCommands(ws, home);
  expect(commands.map((c) => c.name)).toEqual(["renamed"]);
});

test("sanitization: spaces/underscores/uppercase collapse; 64-char cap", () => {
  const ws = makeWorkspace();
  writeCommand(commandsDir(ws), "My Cmd!.md", "a");
  const long = "x".repeat(80);
  writeCommand(commandsDir(ws), `${long}.md`, "b");
  const commands = loadCustomCommands(ws, home);
  expect(commands.map((c) => c.name)).toContain("my-cmd");
  expect(commands.find((c) => c.name === long.slice(0, 64))?.name.length).toBe(64);
});

test("empty or whitespace-only body skipped", () => {
  const ws = makeWorkspace();
  writeCommand(commandsDir(ws), "empty.md", "---\ndescription: no body\n---\n   \n");
  writeCommand(commandsDir(ws), "blank.md", "\n\n");
  const commands = loadCustomCommands(ws, home);
  expect(commands).toEqual([]);
});

test("directory named like a command skipped; file-only entries kept", () => {
  const ws = makeWorkspace();
  mkdirSync(join(commandsDir(ws), "folder.md"), { recursive: true });
  writeCommand(commandsDir(ws), "real.md", "real body");
  const commands = loadCustomCommands(ws, home);
  expect(commands.map((c) => c.name)).toEqual(["real"]);
});

test("missing dirs → empty result, never throws", () => {
  const ws = makeWorkspace(); // no command dirs anywhere
  expect(loadCustomCommands(ws, join(root, "no-such-home"))).toEqual([]);
});

test("malformed (unterminated) frontmatter: the whole file is the body", () => {
  const ws = makeWorkspace();
  writeCommand(commandsDir(ws), "broken.md", "---\ndescription: never closed\nbody line");
  const commands = loadCustomCommands(ws, home);
  expect(commands.length).toBe(1);
  expect(commands[0]?.template).toBe("---\ndescription: never closed\nbody line");
  // No usable fields → description falls back to the first non-empty body line.
  expect(commands[0]?.description).toBe("---");
});

test("output sorted by name", () => {
  const ws = makeWorkspace();
  writeCommand(commandsDir(ws), "zeta.md", "z");
  writeCommand(commandsDir(ws), "alpha.md", "a");
  writeCommand(commandsDir(ws), "middle.md", "m");
  const commands = loadCustomCommands(ws, home);
  expect(commands.map((c) => c.name)).toEqual(["alpha", "middle", "zeta"]);
});

test("description fallback: first non-empty body line when frontmatter has no description", () => {
  const ws = makeWorkspace();
  writeCommand(commandsDir(ws), "plain.md", "\nFirst line\n\nSecond line");
  const commands = loadCustomCommands(ws, home);
  expect(commands[0]?.description).toBe("First line");
});

// ---------------------------------------------------------------- rendering

test("$ARGUMENTS substituted with the full trimmed args", () => {
  const command = fakeCommand({ template: "Run $ARGUMENTS" });
  expect(renderCustomCommand(command, "  the tests  ")).toBe("Run the tests");
});

test("$1-$9 become whitespace-split tokens; absent token renders empty", () => {
  const command = fakeCommand({ template: "$1 then $3" });
  expect(renderCustomCommand(command, "a b c")).toBe("a then c");
  expect(renderCustomCommand(command, "a")).toBe("a then ");
  expect(renderCustomCommand(command, "")).toBe(" then ");
});

test("multiple mixed placeholders replaced in one pass", () => {
  const command = fakeCommand({ template: "$1 + $ARGUMENTS + $2" });
  expect(renderCustomCommand(command, "x y")).toBe("x + x y + y");
});

test("no placeholder + args → framed request appended (never dropped)", () => {
  const command = fakeCommand({ template: "Be brief." });
  expect(renderCustomCommand(command, "about foo")).toBe("Be brief.\n\n---\nUser request: about foo");
});

test("no placeholder + no args → template as-is", () => {
  const command = fakeCommand({ template: "Be brief." });
  expect(renderCustomCommand(command, "   ")).toBe("Be brief.");
});

test("placeholder-only template + no args → empty string (dispatch reports honestly)", () => {
  const command = fakeCommand({ template: "$ARGUMENTS" });
  expect(renderCustomCommand(command, "")).toBe("");
});

test("$10 is $1 plus the literal 0 (naive single-digit semantics, pinned)", () => {
  const command = fakeCommand({ template: "v$10" });
  expect(renderCustomCommand(command, "a")).toBe("va0");
});

test("placeholders inside code fences substitute too (CC-like naive semantics, pinned)", () => {
  const command = fakeCommand({ template: "```sh\nrun $1\n```" });
  expect(renderCustomCommand(command, "build")).toBe("```sh\nrun build\n```");
});

// ---------------------------------------------------------------- resolution

test("command shadows a same-name skill (documented precedence)", () => {
  const command = fakeCommand();
  const skill = fakeSkill({ name: "deploy" });
  const resolution = resolveSlashInvocation("/deploy go", [command], [skill]);
  expect(resolution?.kind).toBe("command");
  if (resolution?.kind === "command") {
    expect(resolution.command).toBe(command);
    expect(resolution.args).toBe("go");
  }
});

test("skill-only match resolves to the skill with args captured", () => {
  const skill = fakeSkill();
  const resolution = resolveSlashInvocation("/review the diff", [], [skill]);
  expect(resolution?.kind).toBe("skill");
  if (resolution?.kind === "skill") {
    expect(resolution.skill).toBe(skill);
    expect(resolution.args).toBe("the diff");
  }
});

test("multi-word args captured verbatim; no args → empty string", () => {
  const command = fakeCommand();
  expect(resolveSlashInvocation("/deploy run now please", [command], [])?.kind === "command").toBe(true);
  const r = resolveSlashInvocation("/deploy", [command], []);
  if (r?.kind === "command") expect(r.args).toBe("");
});

test("non-slash text and unknown names → null", () => {
  const command = fakeCommand();
  expect(resolveSlashInvocation("hello", [command], [])).toBeNull();
  expect(resolveSlashInvocation("/nope", [command], [])).toBeNull();
  // Uppercase never matches — sanitized names are lowercase, regex too.
  expect(resolveSlashInvocation("/DEPLOY", [command], [])).toBeNull();
});

test("empty command list with a skill present still resolves skills", () => {
  const skill = fakeSkill();
  const resolution = resolveSlashInvocation("/review", [], [skill]);
  expect(resolution?.kind).toBe("skill");
});