/**
 * M6 skills: markdown files under `.shepherd/skills/*.md` in the workspace.
 * Each file is a reusable prompt template — optional YAML-ish frontmatter
 * (name/description) followed by the body. Invoking a skill (`/<name> args`
 * in the TUI) builds a user message that carries the skill content plus the
 * request, so the model gets both the template and the task.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface Skill {
  /** Sanitized invocation name: [a-z0-9-]. */
  name: string;
  /** One-line description (frontmatter `description`, or first body line). */
  description: string;
  /** Markdown body, frontmatter stripped. */
  content: string;
  path: string;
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
 * frontmatter is not an error — the whole file is then the body.
 */
function parseFrontmatter(raw: string): { fields: Record<string, string>; body: string } {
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
      const value = line.slice(colon + 1).trim().replace(/^["']|["']$/g, "");
      if (key !== "") fields[key] = value;
    }
  }
  // Unterminated block is malformed, not fatal: the whole file is the body.
  if (!closed) return { fields: {}, body: raw };
  return { fields, body: lines.slice(i).join("\n") };
}

/** Load all skills from .shepherd/skills/*.md (and .markdown). Missing dir → []. */
export function loadSkills(cwd: string): Skill[] {
  const dir = skillsDir(cwd);
  if (!fs.existsSync(dir)) return [];
  const skills: Skill[] = [];
  for (const name of fs.readdirSync(dir)) {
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
    // Filename stem is the default name; frontmatter `name` overrides.
    const stem = sanitizeSkillName(name.replace(/\.(md|markdown)$/, ""));
    const skillName = sanitizeSkillName(fields["name"] ?? stem);
    if (skillName === "") continue;
    const description =
      fields["description"] ??
      content.split("\n").find((l) => l.trim() !== "")?.trim() ??
      "";
    skills.push({ name: skillName, description, content, path: path.join(dir, name) });
  }
  skills.sort((a, b) => a.name.localeCompare(b.name));
  return skills;
}

/**
 * Build the user message for a skill invocation: skill content first, then
 * the user's request under a separator. With no args the request line says
 * so explicitly — the model should ask what the skill is for.
 */
export function buildSkillMessage(skill: Skill, args: string): string {
  const request = args.trim() === "" ? "(no arguments given — ask the user what they want before proceeding)" : args.trim();
  return `[skill: ${skill.name}]\n\n${skill.content}\n\n---\nUser request: ${request}`;
}