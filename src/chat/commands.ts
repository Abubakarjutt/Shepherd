/**
 * Custom slash commands (D1) — user-defined `/name` prompt templates.
 *
 * Sources, in ascending precedence (a later source replaces an earlier one
 * with the same sanitized name):
 *   1. claude-user     — ~/.claude/commands/*.md (Claude Code user commands).
 *   2. claude-project  — <cwd>/.claude/commands/*.md (Claude Code project commands).
 *   3. workspace       — <cwd>/.shepherd/commands/*.md|.markdown (Shepherd-native, highest).
 *
 * A command file's body is a prompt template. `$ARGUMENTS` and `$1`–`$9`
 * placeholders are substituted with the user's arguments at invocation; a
 * template with no placeholder gets the arguments appended under a separator,
 * so user input is never silently dropped. Dispatch precedence: built-in TUI
 * commands and MCP prompt commands dispatch first, then custom commands, then
 * skills — a custom command shadows a same-name skill.
 *
 * Deliberate limitations (documented): `!command` bash lines and `@file`
 * references stay literal template text — no arbitrary shell executes from
 * dispatch, and Claude Code frontmatter fields beyond `description`/`name`
 * are ignored. Commands are user-facing only: the agent never invokes them
 * (no catalog, no use_command tool), and only the interactive chat loads them
 * — print mode, the task runner, and subagents never do.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { descriptionOf, parseFrontmatter, sanitizeSkillName } from "./skills";
import type { Skill } from "./skills";

export type CustomCommandSource = "workspace" | "claude-project" | "claude-user";

export interface CustomCommand {
  /** Sanitized invocation name: [a-z0-9-]. */
  name: string;
  /** One-line description (frontmatter `description`, else first body line). */
  description: string;
  /** Prompt template, frontmatter stripped and trimmed. */
  template: string;
  /** Origin file path. */
  path: string;
  /** Which source this command came from. */
  source: CustomCommandSource;
}

/** The outcome of a `/name args` input: a custom command wins over a skill. */
export type SlashResolution =
  | { kind: "command"; command: CustomCommand; args: string }
  | { kind: "skill"; skill: Skill; args: string };

/** Shepherd-native workspace command directory. */
export function commandsDir(cwd: string): string {
  return path.join(cwd, ".shepherd", "commands");
}

/** The `/name args` shape — the same regex the TUI skill dispatch used. */
const SLASH_INVOCATION = /^\/([a-z0-9-]+)(?:\s([\s\S]*))?$/;
/** `$ARGUMENTS` and `$1`–`$9`, replaced in one pass. */
const PLACEHOLDER = /\$(ARGUMENTS|[1-9])/g;

/**
 * Discover custom commands from every source. `homeDir` defaults to the real
 * home (so Claude Code user commands are found in production); tests pass an
 * isolated dir so the run never picks up the machine's real ~/.claude/commands.
 * Precedence: workspace > claude-project > claude-user — a later source
 * replaces an earlier one with the same sanitized name. Never throws: a
 * missing directory, an unreadable entry, or an empty body skips that file or
 * source without error.
 */
export function loadCustomCommands(cwd: string, homeDir: string = os.homedir()): CustomCommand[] {
  const byName = new Map<string, CustomCommand>();
  const mdOnly = (name: string): boolean => name.endsWith(".md");
  const mdOrMarkdown = (name: string): boolean => name.endsWith(".md") || name.endsWith(".markdown");
  // Ascending precedence: user, project, workspace — later wins.
  const ordered: CustomCommand[][] = [
    loadCommandsDir(path.join(homeDir, ".claude", "commands"), "claude-user", mdOnly),
    loadCommandsDir(path.join(cwd, ".claude", "commands"), "claude-project", mdOnly),
    loadCommandsDir(commandsDir(cwd), "workspace", mdOrMarkdown),
  ];
  for (const list of ordered) for (const command of list) byName.set(command.name, command);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * One command directory: flat `*.md` (or `*.markdown` for the workspace
 * source) files. Frontmatter `name` overrides the filename stem; both are
 * sanitized with the skills sanitizer ([a-z0-9-], 64-char cap). An empty or
 * whitespace-only body is skipped — a command with no template is useless.
 */
function loadCommandsDir(dir: string, source: CustomCommandSource, accept: (name: string) => boolean): CustomCommand[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return []; // no such dir / unreadable — no commands from this source
  }
  const commands: CustomCommand[] = [];
  for (const entry of entries) {
    if (!accept(entry)) continue;
    const filePath = path.join(dir, entry);
    let raw: string;
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) continue;
      raw = fs.readFileSync(filePath, "utf8");
    } catch {
      continue; // unreadable / non-regular — skip this entry
    }
    const { fields, body } = parseFrontmatter(raw);
    const template = body.trim();
    if (template === "") continue; // empty template — skip
    const stem = sanitizeSkillName(entry.replace(/\.(md|markdown)$/, ""));
    const name = sanitizeSkillName(fields["name"] ?? stem);
    if (name === "") continue;
    commands.push({ name, description: descriptionOf(fields, template), template, path: filePath, source });
  }
  return commands;
}

/**
 * Render a command template with the user's arguments. `$ARGUMENTS` becomes
 * the full trimmed args string; `$1`–`$9` become the nth whitespace-split
 * token (empty when absent). A template with NO placeholder and non-empty
 * args gets the args appended under a `---` separator — user input is never
 * silently dropped. Never throws; a placeholder-only template with no args
 * renders the empty string, and the dispatch reports that honestly instead of
 * sending a turn. Note: `.match()` is used for placeholder detection —
 * `.test()` with a /g regex is stateful (advances lastIndex).
 */
export function renderCustomCommand(command: CustomCommand, args: string): string {
  const trimmed = args.trim();
  if (command.template.match(PLACEHOLDER) === null) {
    return trimmed === "" ? command.template : `${command.template}\n\n---\nUser request: ${trimmed}`;
  }
  const tokens = trimmed === "" ? [] : trimmed.split(/\s+/);
  return command.template.replace(PLACEHOLDER, (whole) => {
    if (whole === "$ARGUMENTS") return trimmed;
    return tokens[Number(whole.slice(1)) - 1] ?? "";
  });
}

/**
 * Resolve a `/name args` input against the custom commands and skills. A
 * custom command wins over a same-name skill (documented precedence);
 * anything else — non-slash text, an unknown name — resolves to null and the
 * dispatch reports "unknown command". Pure: no side effects, never throws.
 */
export function resolveSlashInvocation(
  text: string,
  commands: readonly CustomCommand[],
  skills: readonly Skill[],
): SlashResolution | null {
  const m = SLASH_INVOCATION.exec(text);
  if (m === null) return null;
  const name = m[1];
  if (name === undefined || name === "") return null;
  const args = m[2] ?? "";
  const command = commands.find((c) => c.name === name);
  if (command !== undefined) return { kind: "command", command, args };
  const skill = skills.find((s) => s.name === name);
  if (skill !== undefined) return { kind: "skill", skill, args };
  return null;
}