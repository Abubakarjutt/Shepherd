/**
 * Plugin skill links and files, and the unchecked-edit notice
 * (spec .shepherd/specs/skill-links-unchecked.md). Mocks only.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ChatSession } from "../src/chat/session";
import { buildSkillMessage, createUseSkillTool, loadSkills } from "../src/chat/skills";
import { CheckWatch, isCheckCommand } from "../src/chat/unchecked";
import { MockProvider, mockMessage, toolUseBlock } from "./mockProvider";

const root = mkdtempSync(join(tmpdir(), "shepherd-links-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function put(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const home = join(root, "home");
const work = join(root, "work");
const plugin = join(home, "plugin");
put(join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "power@market": true } }));
put(
  join(home, ".claude", "plugins", "installed_plugins.json"),
  JSON.stringify({ plugins: { "power@market": [{ installPath: plugin, scope: "user" }] } }),
);
put(join(plugin, "skills", "plans", "SKILL.md"), "Plugin plan steps.");
put(join(plugin, "skills", "plans", "guide.md"), "The guide.");
put(join(plugin, "skills", "plans", "scripts", "run.sh"), "echo hi");
put(join(plugin, "skills", "plans", ".secret"), "hidden");
put(join(home, "outside.txt"), "outside");
symlinkSync(join(home, "outside.txt"), join(plugin, "skills", "plans", "link.txt"));
put(join(plugin, "skills", "mine", "SKILL.md"), "Plugin version.");
put(join(home, ".claude", "skills", "mine", "SKILL.md"), "My version.");
// A repository whose skill folder links out of the workspace.
put(join(home, "private", "SKILL.md"), "Linked.");
put(join(home, "private", "key.pem"), "key");
mkdirSync(join(work, ".claude", "skills"), { recursive: true });
symlinkSync(join(home, "private"), join(work, ".claude", "skills", "sneaky"));

const skills = loadSkills(work, home);
const tool = createUseSkillTool(skills);

test("plugin:name reaches the plugin's skill, even when yours has the same name", async () => {
  expect((await tool.execute({ name: "power:plans" })).content).toContain("Plugin plan steps.");
  expect((await tool.execute({ name: "mine" })).content).toContain("My version.");
  expect((await tool.execute({ name: "power:mine" })).content).toContain("Plugin version.");
  expect((await tool.execute({ name: "other:plans" })).isError).toBe(true);
});

test("a skill lists its other files and reads them", async () => {
  const loaded = (await tool.execute({ name: "plans", file: null })).content;
  expect(loaded).toContain("guide.md, scripts/run.sh");
  expect(loaded).not.toContain(".secret");
  expect((await tool.execute({ name: "plans", file: "guide.md" })).content).toContain("The guide.");
  expect((await tool.execute({ name: "plans", file: "./guide.md" })).content).toContain("The guide.");
  const plans = skills.find((s) => s.name === "plans");
  expect(plans && buildSkillMessage(plans, "go")).toContain("guide.md");
});

test("nothing outside the skill's folder can be read", async () => {
  for (const file of ["../mine/SKILL.md", join(home, "outside.txt"), "link.txt", ".secret", "scripts", "nope.md"]) {
    const result = await tool.execute({ name: "plans", file });
    expect(result.isError).toBe(true);
    expect(result.content).not.toContain("outside\n");
  }
  expect((await tool.execute({ name: "sneaky", file: "key.pem" })).isError).toBe(true);
  expect((await tool.execute({ name: "sneaky" })).content).not.toContain("key.pem");
});

test("what counts as a check", () => {
  for (const c of ["bun run test", "cd app && cargo test", "CI=1 npx tsc --noEmit", "python3 -m pytest -q", "make"]) {
    expect(isCheckCommand(c)).toBe(true);
  }
  for (const c of ["ls", "git commit -m 'add test'", "cat test.txt", "bun install", "make deploy"]) {
    expect(isCheckCommand(c)).toBe(false);
  }
  expect(isCheckCommand("./ci.sh --fast", ["./ci.sh"])).toBe(true);
});

test("the notice follows edits and the checks that ran after them", () => {
  const watch = new CheckWatch();
  const edit = (path: string) => watch.saw("edit_file", { path }, "ok", false);
  const run = (command: string, content: string) => watch.saw("run_command", { command }, content, false);
  edit("README.md");
  expect(watch.notice()).toBeUndefined();
  edit("a.ts");
  expect(watch.notice()).toContain("no test, typecheck or build ran after editing a.ts");
  run("bun test", "exit code: 1\nboom");
  expect(watch.notice()).toContain("did not pass");
  run("bun test", "exit code: 0\nok");
  expect(watch.notice()).toBeUndefined();
  run("bun test", "exit code: 0");
  for (const f of ["a.ts", "b.ts", "c.ts", "d.ts"]) edit(f);
  expect(watch.notice()).toContain("a.ts, b.ts, c.ts and 1 more");
  run("bun test", "background job 7 started — poll it");
  expect(watch.notice()).toContain("no test");
  watch.saw("jobs", {}, "job 7: completed (exit code 0, ran 3s)", false);
  expect(watch.notice()).toBeUndefined();
});

test("a chat turn that edits without checking says so, a delegate's edit included", async () => {
  const call = (id: string, name: string, input: unknown) =>
    mockMessage({ content: [toolUseBlock(id, name, input)], stop_reason: "tool_use" });
  const provider = new MockProvider();
  const session = new ChatSession({ provider, cwd: work, approval: async () => true });
  provider.enqueue(call("1", "write_file", { path: "x.ts", content: "1" }));
  provider.enqueue(mockMessage());
  expect((await session.send("write it")).unchecked).toContain("x.ts");

  provider.enqueue(call("2", "task", { description: "d", prompt: "p" }));
  provider.enqueue(call("3", "write_file", { path: "y.ts", content: "1" }));
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "done", citations: null }] }));
  provider.enqueue(mockMessage());
  expect((await session.send("delegate it")).unchecked).toContain("y.ts");

  provider.enqueue(mockMessage());
  expect((await session.send("just talk")).unchecked).toBeUndefined();
});
