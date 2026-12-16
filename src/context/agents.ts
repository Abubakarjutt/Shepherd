/**
 * M6 project-context discovery: AGENTS.md / CLAUDE.md files found by walking
 * up from the workspace root to the filesystem root. Both filenames are
 * honored (AGENTS.md is the cross-tool convention; CLAUDE.md is what Claude
 * Code reads) — a directory may define both, and both are injected.
 *
 * Files are injected root-first so project-wide instructions read before
 * nested/subdirectory overrides. The combined text is capped so the system
 * prompt stays bounded no matter how many files a repo carries.
 */

import * as fs from "node:fs";
import * as path from "node:path";

/** Hard cap on injected context characters. */
export const MAX_CONTEXT_CHARS = 32_000;

const CONTEXT_FILE_NAMES = ["AGENTS.md", "CLAUDE.md"] as const;

export interface ContextFile {
  /** Absolute path of the file. */
  path: string;
  /** Path relative to the workspace root (may contain ../ for parents). */
  relativePath: string;
  content: string;
}

export interface LoadedProjectContext {
  /** Files found, root-first. Empty when nothing exists. */
  files: ContextFile[];
  /** Combined injection text (section per file), capped at MAX_CONTEXT_CHARS. */
  text: string;
}

/**
 * Walk from cwd up to the filesystem root collecting AGENTS.md/CLAUDE.md.
 * Unreadable files are skipped silently (a broken symlink or a permission
 * error must not kill a chat session); the walk itself never throws.
 */
export function loadProjectContext(cwd: string): LoadedProjectContext {
  // Build the directory chain root-first: [root, ..., parent(cwd), cwd].
  const chain: string[] = [];
  let dir = path.resolve(cwd);
  for (;;) {
    chain.unshift(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break; // filesystem root reached
    dir = parent;
  }

  const files: ContextFile[] = [];
  for (const dir of chain) {
    for (const name of CONTEXT_FILE_NAMES) {
      const file = path.join(dir, name);
      let content: string;
      try {
        content = fs.readFileSync(file, "utf8");
      } catch {
        continue; // missing or unreadable — skip
      }
      files.push({ path: file, relativePath: path.relative(cwd, file), content });
    }
  }

  // Cap the combined text: sections are added until the budget runs out; the
  // last file that fits partially is truncated (marker included in the budget)
  // and the walk stops there.
  const sections: string[] = [];
  let total = 0; // joined-text length, including "\n" separators
  for (const file of files) {
    const header = `## ${file.relativePath}\n`;
    const body = file.content.trim();
    const section = `${header}${body}\n`;
    const sep = sections.length > 0 ? 1 : 0;
    if (total + sep + section.length > MAX_CONTEXT_CHARS) {
      const marker = `\n\n[truncated — context cap ${MAX_CONTEXT_CHARS} chars]`;
      const remaining = MAX_CONTEXT_CHARS - total - sep - header.length - marker.length;
      if (remaining > 0) {
        sections.push(`${header}${body.slice(0, remaining)}${marker}`);
      }
      break;
    }
    sections.push(section);
    total += sep + section.length;
  }

  return { files, text: sections.join("\n") };
}