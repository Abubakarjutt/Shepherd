/**
 * Skills system tests — multi-source discovery (builtin defaults, Claude Code
 * user/project SKILL.md directories, Shepherd workspace markdown), precedence
 * dedup, the progressive-disclosure catalog, the use_skill on-demand loader,
 * manual invocation messages, and session integration (catalog in the system
 * prompt + use_skill tool wiring). ALL mocks; no live API calls.
 *
 * Every loadSkills call passes an explicit isolated homeDir so the run never
 * picks up the machine's real ~/.claude/skills.
 */
import { test, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSkillCatalog,
  buildSkillMessage,
  createUseSkillTool,
  loadSkills,
  sanitizeSkillName,
  skillsDir,
} from "../src/chat/skills";
import type { Skill } from "../src/chat/skills";
import { ChatSession } from "../src/chat/session";
import { MockProvider, mockMessage, toolUseBlock } from "./mockProvider";

const root = mkdtempSync(join(tmpdir(), "shepherd-skills-"));
/** Isolated stand-in for the real home — kept empty unless a test writes CC skills into it. */
const home = join(root, "empty-home");
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A skill literal for tests that don't load from disk. */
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

/** Only the workspace-source skills — builtins are always present. */
function workspaceSkills(skills: Skill[]): Skill[] {
  return skills.filter((s) => s.source === "workspace");
}

/** The tool_result blocks of the last user message carrying tool results. */
function toolResults(session: ChatSession): Array<{ is_error?: boolean; content: unknown }> {
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const m = session.messages[i];
    if (m === undefined || m.role !== "user" || typeof m.content === "string") continue;
    const blocks = m.content as unknown[];
    return blocks.filter(
      (b) => typeof b === "object" && b !== null && (b as { type?: string }).type === "tool_result",
    ) as Array<{ is_error?: boolean; content: unknown }>;
  }
  return [];
}

test("sanitizeSkillName: lowercase, [a-z0-9-], trimmed", () => {
  expect(sanitizeSkillName("My Skill")).toBe("my-skill");
  expect(sanitizeSkillName("  Fix_IT Again!  ")).toBe("fix-it-again");
  expect(sanitizeSkillName("___")).toBe("");
  expect(sanitizeSkillName("Deploy 101")).toBe("deploy-101");
});

test("builtins are always present — no workspace or Claude skills needed", () => {
  const skills = loadSkills(join(root, "bare-cwd"), home);
  expect(skills.map((s) => s.name)).toEqual([
    "author-a-skill",
    "debug",
    "document",
    "plan",
    "refactor",
    "review",
    "test",
    "verify-app",
  ]);
  expect(skills.every((s) => s.source === "builtin")).toBe(true);
  expect(skills.every((s) => s.path.startsWith("builtin:"))).toBe(true);
});

test("loads workspace skills: frontmatter, filename fallback, empty/non-md skipped", () => {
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

  const skills = workspaceSkills(loadSkills(cwd, home));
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
  const skills = workspaceSkills(loadSkills(cwd, home));
  expect(skills.map((s) => s.name)).toEqual(["my-fancy-skill"]);
});

test("malformed frontmatter is not fatal — whole file is the body", () => {
  const cwd = join(root, "malformed");
  const dir = skillsDir(cwd);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "open.md"), "---\nname: unclosed\nno colon line\nbody text here\n");
  const open = workspaceSkills(loadSkills(cwd, home)).find((s) => s.name === "open");
  // The frontmatter block never closes: everything after the opening --- is body.
  expect(open?.content).toContain("body text here");
});

test("Claude Code user skills load from <home>/.claude/skills/<name>/SKILL.md", () => {
  const ccHome = join(root, "cc-user-home");
  const dir = join(ccHome, ".claude", "skills", "code-review");
  mkdirSync(dir, { recursive: true });
  // CC frontmatter style: quoted description with escaped inner quotes.
  writeFileSync(
    join(dir, "SKILL.md"),
    '---\nname: code-review\ndescription: "Two-axis review with \\"quoted\\" phrases"\n---\nReview the diff.\n',
  );

  const skills = loadSkills(join(root, "cc-ws"), ccHome);
  const skill = skills.find((s) => s.name === "code-review");
  expect(skill?.source).toBe("claude-user");
  expect(skill?.description).toBe('Two-axis review with "quoted" phrases');
  expect(skill?.content).toBe("Review the diff.");
  expect(skill?.path).toBe(join(dir, "SKILL.md"));
});

test("Claude Code project skills load from <cwd>/.claude/skills; malformed entries skipped", () => {
  const cwd = join(root, "cc-project");
  const dir = join(cwd, ".claude", "skills");
  mkdirSync(join(dir, "tdd"), { recursive: true });
  writeFileSync(join(dir, "tdd", "SKILL.md"), "---\nname: tdd\ndescription: Test-driven development\n---\nRed. Green. Refactor.\n");
  // Frontmatter `name` overrides the directory name.
  mkdirSync(join(dir, "weird-dir"), { recursive: true });
  writeFileSync(join(dir, "weird-dir", "SKILL.md"), "---\nname: Fancy Skill\n---\nBody.\n");
  // Skipped: directory without SKILL.md.
  mkdirSync(join(dir, "no-skill-md"), { recursive: true });
  // Skipped: empty body.
  mkdirSync(join(dir, "empty-body"), { recursive: true });
  writeFileSync(join(dir, "empty-body", "SKILL.md"), "---\nname: empty-body\n---\n   \n");
  // Skipped: entry is a file, not a directory.
  writeFileSync(join(dir, "not-a-dir"), "x");

  const project = loadSkills(cwd, home).filter((s) => s.source === "claude-project");
  expect(project.map((s) => s.name)).toEqual(["fancy-skill", "tdd"]);
  const tdd = project.find((s) => s.name === "tdd");
  expect(tdd?.description).toBe("Test-driven development");
  expect(tdd?.content).toBe("Red. Green. Refactor.");
});

test("precedence: workspace > claude-project > claude-user > builtin, one skill per name", () => {
  const ccHome = join(root, "cc-prec-home");
  mkdirSync(join(ccHome, ".claude", "skills", "review"), { recursive: true });
  writeFileSync(
    join(ccHome, ".claude", "skills", "review", "SKILL.md"),
    "---\nname: review\ndescription: user-level\n---\nUSER LEVEL.\n",
  );

  // claude-user beats the builtin "review".
  const userOnly = loadSkills(join(root, "prec-bare"), ccHome).find((s) => s.name === "review");
  expect(userOnly?.source).toBe("claude-user");
  expect(userOnly?.content).toBe("USER LEVEL.");

  // claude-project beats claude-user.
  const projCwd = join(root, "prec-proj");
  mkdirSync(join(projCwd, ".claude", "skills", "review"), { recursive: true });
  writeFileSync(
    join(projCwd, ".claude", "skills", "review", "SKILL.md"),
    "---\nname: review\ndescription: project-level\n---\nPROJECT LEVEL.\n",
  );
  const projectOnly = loadSkills(projCwd, ccHome).find((s) => s.name === "review");
  expect(projectOnly?.source).toBe("claude-project");
  expect(projectOnly?.content).toBe("PROJECT LEVEL.");

  // workspace beats everything — and the name appears exactly once.
  const wsCwd = join(root, "prec-ws");
  mkdirSync(skillsDir(wsCwd), { recursive: true });
  mkdirSync(join(wsCwd, ".claude", "skills", "review"), { recursive: true });
  writeFileSync(
    join(wsCwd, ".claude", "skills", "review", "SKILL.md"),
    "---\nname: review\ndescription: project-level\n---\nPROJECT LEVEL.\n",
  );
  writeFileSync(join(skillsDir(wsCwd), "review.md"), "---\nname: review\ndescription: workspace\n---\nWORKSPACE LEVEL.\n");
  const skills = loadSkills(wsCwd, ccHome);
  const reviews = skills.filter((s) => s.name === "review");
  expect(reviews.length).toBe(1);
  expect(reviews[0]?.source).toBe("workspace");
  expect(reviews[0]?.content).toBe("WORKSPACE LEVEL.");
});

test("buildSkillCatalog: empty → \"\"; names + truncated descriptions + use_skill guidance", () => {
  expect(buildSkillCatalog([])).toBe("");

  const long = "a".repeat(120);
  const catalog = buildSkillCatalog([
    fakeSkill({ name: "review", description: "Review changes for correctness." }),
    fakeSkill({ name: "chatty", description: long }),
    fakeSkill({ name: "multi", description: "first line\nsecond line" }),
  ]);
  expect(catalog).toContain("# Skills");
  expect(catalog).toContain("- review: Review changes for correctness.");
  expect(catalog).toContain("- multi: first line second line"); // whitespace collapsed
  expect(catalog).toContain("use_skill");
  // Long descriptions truncate to 90 chars with an ellipsis — the full text never appears.
  const line = catalog.split("\n").find((l) => l.startsWith("- chatty:"));
  expect(line).toBeDefined();
  expect(line?.endsWith("…")).toBe(true);
  expect(line?.length).toBe("- chatty: ".length + 90);
  expect(catalog).not.toContain(long);
});

test("createUseSkillTool: strict schema, loads content by name, unknown names error", async () => {
  const tool = createUseSkillTool([fakeSkill({ name: "review", content: "Step 1. Step 2." })]);
  expect(tool.name).toBe("use_skill");
  expect(tool.definition.name).toBe("use_skill");
  expect(tool.definition.strict).toBe(true);
  const schema = tool.definition.input_schema as Record<string, unknown>;
  expect(schema["required"]).toEqual(["name"]);
  expect(schema["additionalProperties"]).toBe(false);

  const loaded = await tool.execute({ name: "review" });
  expect(loaded.content).toContain("[skill: review]");
  expect(loaded.content).toContain("Step 1. Step 2.");
  expect(loaded.isError).toBeUndefined();

  // Names are trimmed before lookup.
  const trimmed = await tool.execute({ name: "  review  " });
  expect(trimmed.content).toContain("[skill: review]");

  const unknown = await tool.execute({ name: "ghost" });
  expect(unknown.isError).toBe(true);
  expect(unknown.content).toContain('unknown skill "ghost"');

  const missing = await tool.execute({});
  expect(missing.isError).toBe(true);
  const wrongType = await tool.execute({ name: 42 });
  expect(wrongType.isError).toBe(true);
});

test("buildSkillMessage carries content + request; no-args asks the user", () => {
  const skill = fakeSkill({ name: "review-pr", content: "Step 1. Step 2.", path: "/x/review-pr.md" });
  const withArgs = buildSkillMessage(skill, "PR #42");
  expect(withArgs).toContain("[skill: review-pr]");
  expect(withArgs).toContain("Step 1. Step 2.");
  expect(withArgs).toContain("User request: PR #42");

  const noArgs = buildSkillMessage(skill, "   ");
  expect(noArgs).toContain("(no arguments given");
});

test("session with skills: catalog in the system prompt, use_skill tool present", async () => {
  const cwd = join(root, "sess-with");
  mkdirSync(cwd, { recursive: true });
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = new ChatSession({
    provider,
    cwd,
    skills: [
      fakeSkill({ name: "review", description: "Review changes." }),
      fakeSkill({ name: "test", description: "Add tests." }),
    ],
  });
  await session.send("hi");
  const system = provider.stepCalls[0]?.system ?? "";
  expect(system).toContain("# Skills");
  expect(system).toContain("- review: Review changes.");
  expect(system).toContain("- test: Add tests.");
  expect(system).toContain("use_skill");
  const names = (provider.stepCalls[0]?.tools ?? []).map((t) => t.name);
  expect(names).toContain("use_skill");
  expect(names).toContain("read_file"); // workspace tools still present
});

test("session without skills: no catalog section, no use_skill tool", async () => {
  const cwd = join(root, "sess-without");
  mkdirSync(cwd, { recursive: true });
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = new ChatSession({ provider, cwd });
  await session.send("hi");
  const system = provider.stepCalls[0]?.system ?? "";
  expect(system).not.toContain("# Skills");
  const names = (provider.stepCalls[0]?.tools ?? []).map((t) => t.name);
  expect(names).not.toContain("use_skill");
});

test("end-to-end: agent loads a skill via use_skill; unknown name returns an error result", async () => {
  const cwd = join(root, "sess-e2e");
  mkdirSync(cwd, { recursive: true });
  const skills = [fakeSkill({ name: "review", content: "Step 1. Step 2." })];

  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_s", "use_skill", { name: "review" })],
    }),
  );
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "reviewed per the skill", citations: null }] }));
  const session = new ChatSession({ provider, cwd, skills });
  const result = await session.send("use the review skill");
  expect(result.status).toBe("completed");
  expect(result.toolCalls).toBe(1);
  const blocks = toolResults(session);
  expect(blocks.length).toBe(1);
  expect(String(blocks[0]?.content)).toContain("[skill: review]");
  expect(String(blocks[0]?.content)).toContain("Step 1. Step 2.");
  expect(blocks[0]?.is_error).toBeUndefined();
  expect(session.textSince(0)).toBe("reviewed per the skill");

  // Unknown skill name → is_error result pointing at the catalog (not a crash).
  const provider2 = new MockProvider();
  provider2.enqueue(
    mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_g", "use_skill", { name: "ghost" })] }),
  );
  provider2.enqueue(mockMessage());
  const session2 = new ChatSession({ provider: provider2, cwd, skills });
  await session2.send("load ghost");
  const errBlocks = toolResults(session2);
  expect(errBlocks.length).toBe(1);
  expect(errBlocks[0]?.is_error).toBe(true);
  expect(String(errBlocks[0]?.content)).toContain('unknown skill "ghost"');
});
