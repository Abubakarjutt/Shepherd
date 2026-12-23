/**
 * Skills — reusable workflow guides the agent (and the user) can invoke.
 *
 * Sources, in increasing precedence (a later source overrides an earlier one
 * with the same name):
 *   1. builtin     — embedded defaults (src/chat/builtin-skills.ts), always present.
 *   2. claude-user — ~/.claude/skills/<name>/SKILL.md (Claude Code user skills).
 *   3. claude-project — <cwd>/.claude/skills/<name>/SKILL.md (Claude Code project skills).
 *   4. workspace   — <cwd>/.shepherd/skills/*.md (Shepherd-native, highest precedence).
 *
 * Claude Code compatibility: CC stores each skill as a directory whose SKILL.md
 * carries `name`/`description` frontmatter — the same shape this loader parses,
 * so CC skills are discovered and usable without conversion.
 *
 * Progressive disclosure: the system prompt carries only a compact catalog
 * (name + short description) via buildSkillCatalog. Full skill content is never
 * preloaded — the agent pulls it in on demand with the use_skill tool, so only
 * the skills relevant to the task enter the context.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ToolExecutor, ToolResult } from "../tools";
import { BUILTIN_SKILLS } from "./builtin-skills";

export type SkillSource = "builtin" | "claude-user" | "claude-project" | "workspace";

export interface Skill {
  /** Sanitized invocation name: [a-z0-9-]. */
  name: string;
  /** One-line description (frontmatter `description`, or first body line). */
  description: string;
  /** Markdown body, frontmatter stripped. */
  content: string;
  /** Origin file path (or `builtin:<name>` for embedded skills). */
  path: string;
  /** Which source this skill came from — shown by /skills. */
  source: SkillSource;
}

export function skillsDir(cwd: string): string {
  return path.join(cwd, ".shepherd", "skills");
}

/** Sanitize a skill name: lowercase, [a-z0-9-], collapse runs, trim edges. */
export function sanitizeSkillName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/**
 * Parse optional frontmatter: a leading `---` block of `key: value` lines.
 * Returns the stripped body and the parsed fields. Missing/malformed
 * frontmatter is not an error — the whole file is then the body. Exported for
 * the custom-commands loader (D1) — one honest parser, no second dialect.
 */
export function parseFrontmatter(raw: string): { fields: Record<string, string>; body: string } {
  const lines = raw.split("\n");
  if (lines[0]?.trim() !== "---") return { fields: {}, body: raw };
  const fields: Record<string, string> = {};
  let i = 1;
  let closed = false;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) break;
    if (line.trim() === "---" || line.trim() === "...") {
      closed = true;
      i++;
      break;
    }
    const colon = line.indexOf(":");
    if (colon > 0) {
      const key = line.slice(0, colon).trim().toLowerCase();
      const value = line
        .slice(colon + 1)
        .trim()
        .replace(/^["']|["']$/g, "")
        .replace(/\\"/g, '"');
      if (key !== "") fields[key] = value;
    }
  }
  // Unterminated block is malformed, not fatal: the whole file is the body.
  if (!closed) return { fields: {}, body: raw };
  return { fields, body: lines.slice(i).join("\n") };
}

/**
 * Description fallback: frontmatter `description`, else first non-empty body
 * line. Exported for the custom-commands loader (D1).
 */
export function descriptionOf(fields: Record<string, string>, content: string): string {
  return fields["description"] ?? content.split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
}

/** Built-in skills — embedded, always available, lowest precedence. */
function loadBuiltinSkills(): Skill[] {
  return BUILTIN_SKILLS.map((s) => ({
    name: sanitizeSkillName(s.name),
    description: s.description,
    content: s.content,
    path: `builtin:${s.name}`,
    source: "builtin" as const,
  }));
}

/**
 * Claude Code skill directory: each skill is `<dir>/<name>/SKILL.md`. A missing
 * dir, non-directory entry, or unreadable/empty SKILL.md is skipped, never fatal.
 */
function loadClaudeSkillsDir(dir: string, source: SkillSource): Skill[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return []; // no such dir / unreadable — no skills from this source
  }
  const skills: Skill[] = [];
  for (const entry of entries) {
    const skillPath = path.join(dir, entry, "SKILL.md");
    let raw: string;
    try {
      const stat = fs.statSync(skillPath);
      if (!stat.isFile()) continue;
      raw = fs.readFileSync(skillPath, "utf8");
    } catch {
      continue; // no SKILL.md / unreadable — skip this entry
    }
    const { fields, body } = parseFrontmatter(raw);
    const content = body.trim();
    if (content === "") continue;
    // Frontmatter `name` overrides the directory name; both sanitized.
    const skillName = sanitizeSkillName(fields["name"] ?? entry);
    if (skillName === "") continue;
    skills.push({ name: skillName, description: descriptionOf(fields, content), content, path: skillPath, source });
  }
  return skills;
}

/** Shepherd-native workspace skills: flat `<cwd>/.shepherd/skills/*.md|.markdown`. */
function loadWorkspaceSkills(cwd: string): Skill[] {
  const dir = skillsDir(cwd);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const skills: Skill[] = [];
  for (const name of names) {
    if (!name.endsWith(".md") && !name.endsWith(".markdown")) continue;
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(dir, name), "utf8");
    } catch {
      continue; // unreadable file — skip
    }
    const { fields, body } = parseFrontmatter(raw);
    const content = body.trim();
    if (content === "") continue; // empty skill — skip
    const stem = sanitizeSkillName(name.replace(/\.(md|markdown)$/, ""));
    const skillName = sanitizeSkillName(fields["name"] ?? stem);
    if (skillName === "") continue;
    skills.push({
      name: skillName,
      description: descriptionOf(fields, content),
      content,
      path: path.join(dir, name),
      source: "workspace",
    });
  }
  return skills;
}

/**
 * Discover skills from every source. `homeDir` defaults to the real home (so
 * Claude Code user skills are found); tests pass an isolated dir to keep the
 * run deterministic. Precedence: workspace > claude-project > claude-user >
 * builtin — a higher source replaces a lower one with the same name.
 */
export function loadSkills(cwd: string, homeDir: string = os.homedir()): Skill[] {
  const byName = new Map<string, Skill>();
  const ordered: Skill[][] = [
    loadBuiltinSkills(),
    loadClaudeSkillsDir(path.join(homeDir, ".claude", "skills"), "claude-user"),
    loadClaudeSkillsDir(path.join(cwd, ".claude", "skills"), "claude-project"),
    loadWorkspaceSkills(cwd),
  ];
  for (const list of ordered) for (const skill of list) byName.set(skill.name, skill);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Collapse to one line and cap length — keeps the system-prompt catalog compact. */
function shortDescription(description: string, max = 90): string {
  const oneLine = description.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/**
 * The skill catalog injected into the system prompt: names + short descriptions
 * only (never full content). The agent uses this to decide which skills are
 * relevant, then loads just those with use_skill — progressive disclosure.
 */
export function buildSkillCatalog(skills: Skill[]): string {
  if (skills.length === 0) return "";
  const lines = skills.map((s) => `- ${s.name}: ${shortDescription(s.description)}`);
  return [
    "# Skills",
    "",
    "Reusable workflow guides are available. Load only the ones that help with the current task:",
    lines.join("\n"),
    "",
    "When a skill applies, call use_skill with its name to load its full instructions, then follow them. Do not load skills you do not need — each load adds to the context.",
  ].join("\n");
}

/**
 * The use_skill tool — the agent's on-demand loader. Given a skill name it
 * returns the full markdown; unknown names return an error pointing at the
 * catalog. This is the mechanism behind "import only beneficial skills".
 */
export function createUseSkillTool(skills: Skill[]): ToolExecutor {
  const byName = new Map(skills.map((s) => [s.name, s]));
  return {
    name: "use_skill",
    definition: {
      name: "use_skill",
      description:
        "Load the full instructions of a skill by name. Available names are listed in the Skills catalog in your instructions. Call this when a skill is relevant to the task; it returns the skill's markdown to follow. Load only skills you need.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Skill name from the catalog" },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown): Promise<ToolResult> {
      const rec = input as Record<string, unknown>;
      const name = typeof rec["name"] === "string" ? rec["name"].trim() : "";
      const skill = byName.get(name);
      if (skill === undefined) {
        return { content: `unknown skill "${name}" — check the Skills catalog for valid names`, isError: true };
      }
      return { content: `[skill: ${skill.name}]\n\n${skill.content}` };
    },
  };
}

/**
 * Build the user message for a manual skill invocation (`/<name> args`): skill
 * content first, then the user's request under a separator. With no args the
 * request line says so explicitly — the model should ask what the skill is for.
 */
export function buildSkillMessage(skill: Skill, args: string): string {
  const request =
    args.trim() === "" ? "(no arguments given — ask the user what they want before proceeding)" : args.trim();
  return `[skill: ${skill.name}]\n\n${skill.content}\n\n---\nUser request: ${request}`;
}