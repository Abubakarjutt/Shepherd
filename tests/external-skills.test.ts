/** Skills from Codex and from enabled plugins. */

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { filterSkills, loadSkills } from "../src/chat/skills";

const put = (file: string, text: string): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const skill = (dir: string, name: string, body = name): void => put(join(dir, name, "SKILL.md"), `---\nname: ${name}\n---\n${body}`);

test("loads Codex and enabled plugin skills without replacing your own", () => {
  const home = mkdtempSync(join(tmpdir(), "sk-"));
  const on = join(home, "on");
  const off = join(home, "off");
  skill(join(on, "skills"), "from-plugin");
  skill(join(off, "skills"), "from-disabled");
  put(join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "a@m": true, "b@m": false } }));
  put(
    join(home, ".claude", "plugins", "installed_plugins.json"),
    JSON.stringify({ plugins: { "a@m": [{ scope: "user", installPath: on }], "b@m": [{ scope: "user", installPath: off }] } }),
  );
  skill(join(home, ".codex", "skills"), "from-codex");
  skill(join(home, ".codex", "skills", ".system"), "codex-system");
  skill(join(home, ".codex", "skills"), "mine", "codex copy");
  skill(join(home, ".claude", "skills"), "mine", "my copy");
  skill(join(home, ".codex", "skills"), "review", "codex review");
  const cache = join(home, ".codex", "plugins", "cache", "m");
  skill(join(cache, "tool", "1.9.0", "skills"), "old-version");
  skill(join(cache, "tool", "1.10.0", "skills"), "new-version");
  skill(join(cache, "quiet", "1.0.0", "skills"), "quiet-skill");
  put(join(home, ".codex", "config.toml"), '[plugins."tool@m"]\nenabled = true\n\n[plugins."quiet@m"]\nenabled = false\n\n[other]\nenabled = true\n');

  const skills = loadSkills(join(home, "project"), home);
  const names = skills.map((s) => s.name);
  expect(names).toEqual(expect.arrayContaining(["from-plugin", "from-codex", "codex-system", "new-version"]));
  for (const absent of ["from-disabled", "old-version", "quiet-skill"]) expect(names).not.toContain(absent);
  expect(skills.find((s) => s.name === "mine")?.content).toBe("my copy");
  expect(skills.find((s) => s.name === "review")?.source).toBe("builtin");
});

test("the skill search needs every word, and ranks name matches first", () => {
  const make = (name: string, description: string) => ({ name, description, content: "c", path: name, source: "builtin" as const });
  const all = [make("review", "look at a diff"), make("pdf", "read and review PDF files"), make("plan", "plan work")];
  expect(filterSkills(all, "review").map((s) => s.name)).toEqual(["review", "pdf"]);
  expect(filterSkills(all, "PDF read").map((s) => s.name)).toEqual(["pdf"]);
  expect(filterSkills(all, "").length).toBe(3);
  expect(filterSkills(all, "zzz")).toEqual([]);
});
