/**
 * M6 skills tests — markdown skill loading from .shepherd/skills/, name
 * sanitization, frontmatter parsing, and invocation message building.
 */
import { test, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSkillMessage, loadSkills, sanitizeSkillName, skillsDir } from "../src/chat/skills";

const root = mkdtempSync(join(tmpdir(), "shepherd-skills-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("sanitizeSkillName: lowercase, [a-z0-9-], trimmed", () => {
  expect(sanitizeSkillName("My Skill")).toBe("my-skill");
  expect(sanitizeSkillName("  Fix_IT Again!  ")).toBe("fix-it-again");
  expect(sanitizeSkillName("___")).toBe("");
  expect(sanitizeSkillName("Deploy 101")).toBe("deploy-101");
});

test("loads skills: frontmatter, filename fallback, empty/non-md skipped", () => {
  const cwd = join(root, "ws");
  const dir = skillsDir(cwd);
  mkdirSync(dir, { recursive: true });

  writeFileSync(
    join(dir, "review-pr.md"),
    "---\nname: review-pr\ndescription: Review a pull request against the repo standards\n---\nRead the diff, then check style, tests, and docs.\n",
  );
  writeFileSync(join(dir, "plain.md"), "No frontmatter here — just a body that is the first line fallback description.\n");
  writeFileSync(join(dir, "empty.md"), "---\nname: empty\n---\n\n   \n"); // empty body → skipped
  writeFileSync(join(dir, "notes.txt"), "not a skill");

  const skills = loadSkills(cwd);
  expect(skills.map((s) => s.name)).toEqual(["plain", "review-pr"]); // sorted by name

  const review = skills.find((s) => s.name === "review-pr");
  expect(review?.description).toBe("Review a pull request against the repo standards");
  expect(review?.content).toContain("Read the diff");
  expect(review?.content).not.toContain("---");

  const plain = skills.find((s) => s.name === "plain");
  expect(plain?.description).toBe("No frontmatter here — just a body that is the first line fallback description.");
});

test("frontmatter name overrides the filename stem; sanitization applies", () => {
  const cwd = join(root, "override");
  const dir = skillsDir(cwd);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "whatever.md"), "---\nname: My Fancy Skill\n---\nBody.\n");
  const skills = loadSkills(cwd);
  expect(skills[0]?.name).toBe("my-fancy-skill");
});

test("malformed frontmatter is not fatal — whole file is the body", () => {
  const cwd = join(root, "malformed");
  const dir = skillsDir(cwd);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "open.md"), "---\nname: unclosed\nno colon line\nbody text here\n");
  const skills = loadSkills(cwd);
  // The frontmatter block never closes: everything after the opening --- is body.
  expect(skills[0]?.content).toContain("body text here");
  expect(skills[0]?.name).toBe("open");
});

test("missing skills dir → []", () => {
  expect(loadSkills(join(root, "no-skills-dir"))).toEqual([]);
});

test("buildSkillMessage carries content + request; no-args asks the user", () => {
  const skill = {
    name: "review-pr",
    description: "d",
    content: "Step 1. Step 2.",
    path: "/x/review-pr.md",
  };
  const withArgs = buildSkillMessage(skill, "PR #42");
  expect(withArgs).toContain("[skill: review-pr]");
  expect(withArgs).toContain("Step 1. Step 2.");
  expect(withArgs).toContain("User request: PR #42");

  const noArgs = buildSkillMessage(skill, "   ");
  expect(noArgs).toContain("(no arguments given");
});