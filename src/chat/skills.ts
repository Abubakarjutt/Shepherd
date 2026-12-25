/**
 * Skills — reusable workflow guides the agent (and the user) can invoke.
 *
 * Sources, in increasing precedence (a later source overrides an earlier one
 * with the same name). Codex and plugin skills come first, so they only add
 * names and never replace one of yours:
 *   - codex        — ~/.codex/skills (and .system), plus enabled Codex plugins.
 *   - claude-plugin — plugins enabled in ~/.claude/settings.json.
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

export type SkillSource = "codex" | "claude-plugin" | "builtin" | "claude-user" | "claude-project" | "workspace";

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
  /** Folder whose other files the skill may read; unset when it has none to offer. */
  dir?: string;
  /** The plugin it came with, if any. */
  plugin?: string;
  /** Plugin skills of this name, by plugin: `plugin:name` reaches them. */
  qualified?: ReadonlyMap<string, Skill>;
}

const MAX_SKILL_FILES = 50;
const MAX_SKILL_FILE_CHARS = 100_000;

const inside = (dir: string, target: string): boolean => target.startsWith(dir + path.sep);

/** The skill folder's other files, relative, hidden ones left out. */
function skillFiles(dir: string): string[] {
  const found: string[] = [];
  const walk = (sub: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(dir, sub), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (found.length >= MAX_SKILL_FILES || entry.name.startsWith(".")) continue;
      const rel = sub === "" ? entry.name : `${sub}/${entry.name}`;
      if (entry.isDirectory() && depth < 3) walk(rel, depth + 1);
      else if (entry.isFile() && rel !== "SKILL.md") found.push(rel);
    }
  };
  walk("", 0);
  return found;
}

/** A file of the skill's own folder; nothing outside it, links included. */
function readSkillFile(skill: Skill, file: string): ToolResult {
  const refuse = (why: string): ToolResult => ({ content: `cannot read "${file}" of skill ${skill.name}: ${why}`, isError: true });
  if (skill.dir === undefined) return refuse("this skill has no files");
  if (file.split(/[\\/]/).some((part) => part.startsWith("."))) {
    return refuse("only the skill's own files; for another skill's file, call use_skill with that skill's name");
  }
  try {
    const root = fs.realpathSync(skill.dir);
    const target = fs.realpathSync(path.resolve(root, file));
    if (!inside(root, target)) return refuse("it is outside the skill's folder");
    const stat = fs.statSync(target);
    if (!stat.isFile()) return refuse("it is not a file");
    if (stat.size > MAX_SKILL_FILE_CHARS) return refuse("it is too large");
    return { content: `[skill: ${skill.name} · ${file}]\n\n${fs.readFileSync(target, "utf8")}` };
  } catch {
    return refuse("no such file");
  }
}

/** The skill's text, followed by what else its folder holds. */
function skillText(skill: Skill): string {
  const files = skill.dir === undefined ? [] : skillFiles(skill.dir);
  const note =
    files.length === 0
      ? ""
      : `\n\nFiles in this skill (read one with use_skill, name "${skill.name}" and file): ${files.join(", ")}`;
  return `[skill: ${skill.name}]\n\n${skill.content}${note}`;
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
function loadClaudeSkillsDir(dir: string, source: SkillSource, plugin?: string): Skill[] {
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
    skills.push({
      name: skillName,
      description: descriptionOf(fields, content),
      content,
      path: skillPath,
      source,
      dir: path.dirname(skillPath),
      ...(plugin !== undefined ? { plugin } : {}),
    });
  }
  return skills;
}

const readText = (file: string): string => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return ""; // absent or unreadable — no skills from it
  }
};

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readText(file));
  } catch {
    return undefined;
  }
};

const realPath = (file: string): string => {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
};

/** Skills of the Claude Code plugins the user has switched on. */
function claudePluginSkills(homeDir: string): Skill[] {
  const root = path.join(homeDir, ".claude");
  const settings = readJson(path.join(root, "settings.json")) as { enabledPlugins?: Record<string, unknown> } | undefined;
  const installed = readJson(path.join(root, "plugins", "installed_plugins.json")) as
    | { plugins?: Record<string, Array<{ installPath?: unknown; scope?: unknown }>> }
    | undefined;
  return Object.entries(settings?.enabledPlugins ?? {}).flatMap(([id, on]) => {
    if (on !== true) return [];
    const installs = installed?.plugins?.[id];
    const install = Array.isArray(installs) ? (installs.find((i) => i.scope === "user") ?? installs[0]) : undefined;
    return typeof install?.installPath === "string"
      ? loadClaudeSkillsDir(path.join(install.installPath, "skills"), "claude-plugin", id.split("@")[0])
      : [];
  });
}

/** Codex's own skills and those of its enabled plugins (newest cached version). */
function codexSkills(homeDir: string): Skill[] {
  const root = path.join(homeDir, ".codex");
  const dirs: Array<{ dir: string; plugin?: string }> = [
    { dir: path.join(root, "skills", ".system") },
    { dir: path.join(root, "skills") },
  ];
  // `[plugins."name@marketplace"]` followed by its keys, up to the next table.
  for (const table of readText(path.join(root, "config.toml")).split(/^(?=\[)/m)) {
    const id = /^\[plugins\."([\w.-]+)@([\w.-]+)"\]/.exec(table);
    if (id === null || !/^enabled\s*=\s*true\b/m.test(table)) continue;
    const [, name = "", marketplace = ""] = id;
    const versions = path.join(root, "plugins", "cache", marketplace, name);
    let found: string[] = [];
    try {
      found = fs.readdirSync(versions).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    } catch {
      continue; // enabled but not downloaded
    }
    const latest = found.at(-1);
    if (latest !== undefined) dirs.push({ dir: path.join(versions, latest, "skills"), plugin: name });
  }
  return dirs.flatMap(({ dir, plugin }) => loadClaudeSkillsDir(dir, "codex", plugin));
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
    codexSkills(homeDir),
    claudePluginSkills(homeDir),
    loadBuiltinSkills(),
    loadClaudeSkillsDir(path.join(homeDir, ".claude", "skills"), "claude-user"),
    loadClaudeSkillsDir(path.join(cwd, ".claude", "skills"), "claude-project"),
    loadWorkspaceSkills(cwd),
  ];
  const qualified = new Map<string, Map<string, Skill>>();
  for (const list of ordered) {
    for (const skill of list) {
      byName.set(skill.name, skill);
      if (skill.plugin !== undefined) {
        const plugins = qualified.get(skill.name) ?? new Map<string, Skill>();
        qualified.set(skill.name, plugins.set(skill.plugin, skill));
      }
    }
  }
  // A repository's own skill folder may link anywhere: offer its files only from inside the workspace.
  const workspace = realPath(cwd);
  for (const skill of byName.values()) {
    if (skill.source === "claude-project" && skill.dir !== undefined && !inside(workspace, realPath(skill.dir))) delete skill.dir;
    const plugins = qualified.get(skill.name);
    if (plugins !== undefined) skill.qualified = plugins;
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The skills matching what was typed: every word must appear in the name or the
 * description; name matches come first.
 */
export function filterSkills(skills: readonly Skill[], query: string): Skill[] {
  const words = query.toLowerCase().split(/\s+/).filter((w) => w !== "");
  const has = (text: string): boolean => words.every((w) => text.toLowerCase().includes(w));
  const named = skills.filter((s) => has(s.name));
  return [...named, ...skills.filter((s) => !has(s.name) && has(`${s.name} ${s.description}`))];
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
        "Load the full instructions of a skill by name. Available names are listed in the Skills catalog in your instructions. Call this when a skill is relevant to the task; it returns the skill's markdown to follow. Pass file to read one of the other files it lists. Load only skills you need.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Skill name from the catalog; plugin:name also works" },
          file: { type: ["string", "null"], description: "A file the loaded skill lists, or null for the skill itself" },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown): Promise<ToolResult> {
      const rec = input as Record<string, unknown>;
      const name = typeof rec["name"] === "string" ? rec["name"].trim() : "";
      // Plugin skills name each other as `plugin:skill`.
      const colon = name.indexOf(":");
      const skill =
        byName.get(name) ??
        (colon > 0 ? byName.get(name.slice(colon + 1))?.qualified?.get(name.slice(0, colon)) : undefined);
      if (skill === undefined) {
        return { content: `unknown skill "${name}" — check the Skills catalog for valid names`, isError: true };
      }
      const file = rec["file"];
      if (typeof file === "string" && file.trim() !== "") return readSkillFile(skill, file.trim().replace(/^(?:\.\/)+/, ""));
      return { content: skillText(skill) };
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
  return `${skillText(skill)}\n\n---\nUser request: ${request}`;
}