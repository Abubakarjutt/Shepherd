/**
 * C10 @-mentions — attach workspace files to a turn by typing `@path`.
 *
 * A mention is a whitespace-delimited token starting with `@` (followed by at
 * least one character); tokens are taken literally — no punctuation stripping,
 * no space-containing paths. Resolution reuses `resolveWorkspacePath` (the
 * single confinement rule every file tool shares: absolute paths rejected,
 * lexical escapes rejected, symlink canonicalization) and requires a regular,
 * text-only file within the size cap. `expandMentions` appends the resolved
 * contents as framed `[file: <relPath>]` sections after the typed text and
 * throws MentionError on the first unresolvable token — the session seam sits
 * before any mutation, so a failed send leaves history, checkpoints, and the
 * provider untouched (C3 AttachmentError precedent). Without mentions the
 * text comes back byte-identical.
 */

import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { resolveWorkspacePath } from "../tools";
import { formatBytes } from "./images";

/** Unresolvable mention (spec R4) — thrown by expandMentions before history is touched. */
export class MentionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MentionError";
  }
}

/**
 * Size cap for mentioned file contents (spec R2) — the same 1 MB bound the
 * workspace scan enforces, so a pathological file can't flood the context.
 */
export const MENTION_MAX_BYTES = 1_000_000;

/** Hard cap on enumerated hint candidates (spec R6) — hints are convenience. */
const MENTION_HINT_MAX_FILES = 500;

/** Directories never walked for hints — dependency/VCS/build noise (same set as the scan). */
const HINT_SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", ".shepherd"]);

/** Resolution outcome: ok + paths/content, or an honest error string (never throws). */
export type MentionResolution =
  | { ok: true; absPath: string; relPath: string; content: string }
  | { ok: false; error: string };

/**
 * Mention tokens in `text`, in occurrence order (duplicates kept — expansion
 * dedups by resolved path). A token counts only when it starts with `@` and
 * carries at least one character after it: bare `@`, `@` mid-token
 * (`email@host`), and empty tokens are not mentions. Tokens are literal —
 * "@foo," mentions "foo," (punctuation is part of the token).
 */
export function parseMentions(text: string): string[] {
  const out: string[] = [];
  for (const token of text.split(/\s+/)) {
    if (token.startsWith("@") && token.length > 1) out.push(token);
  }
  return out;
}

/**
 * The trailing whitespace-delimited token when it is an @token (the one being
 * typed — TUI hint gating and Tab completion). null when the input ends with
 * plain text, a bare `@`, or nothing.
 */
export function lastAtToken(text: string): string | null {
  const tokens = text.split(/\s+/).filter((t) => t.length > 0);
  const last = tokens[tokens.length - 1];
  if (last !== undefined && last.startsWith("@") && last.length > 1) return last;
  return null;
}

/**
 * Replace the trailing @token with `completed` (plus a trailing space) — the
 * TUI Tab completion for mentions. Returns null when the input carries no
 * trailing @token (the caller keeps the tab as literal text).
 */
export function replaceTrailingToken(text: string, completed: string): string | null {
  const token = lastAtToken(text);
  if (token === null) return null;
  // The trailing token's LAST occurrence is itself — nothing sits after it.
  const at = text.lastIndexOf(token);
  if (at === -1) return null;
  return `${text.slice(0, at)}${completed} `;
}

/**
 * Resolve one mention token (with its `@`) against the workspace. Never
 * throws — every failure is an honest {ok:false} (C9 readResource precedent):
 * confinement rejects absolute paths and escapes, the target must be a
 * regular file within the cap, and binary content (a NUL byte) fails —
 * mentions carry text only. `relPath` is workspace-relative for display.
 */
export function resolveMention(token: string, cwd: string): MentionResolution {
  const path = token.slice(1);
  if (path === "") return { ok: false, error: `mention "${token}" is empty` };
  let absPath: string;
  try {
    absPath = resolveWorkspacePath(cwd, path);
  } catch (err) {
    return { ok: false, error: `mention "${token}": ${err instanceof Error ? err.message : String(err)}` };
  }
  let stat;
  try {
    stat = statSync(absPath);
  } catch {
    return { ok: false, error: `mention "${token}" does not exist in the workspace` };
  }
  if (!stat.isFile()) {
    return { ok: false, error: `mention "${token}" is not a regular file` };
  }
  if (stat.size > MENTION_MAX_BYTES) {
    return {
      ok: false,
      error: `mention "${token}" is too large (${formatBytes(stat.size)} exceeds the ${formatBytes(MENTION_MAX_BYTES)} cap)`,
    };
  }
  let content: string;
  try {
    content = readFileSync(absPath, "utf8");
  } catch (err) {
    return { ok: false, error: `mention "${token}" could not be read (${err instanceof Error ? err.message : String(err)})` };
  }
  if (content.includes("\u0000")) {
    return { ok: false, error: `mention "${token}" is binary — mentions carry text only` };
  }
  // Display path relative to the REAL workspace root (cwd may itself be a symlink).
  let realCwd = cwd;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    // keep cwd — resolution already succeeded through the same root
  }
  return { ok: true, absPath, relPath: relative(realCwd, absPath), content };
}

/**
 * Expand every @mention in `text`: the typed text first (preserved verbatim),
 * then one blank line, then `[file: <relPath>]\n<content>` sections joined by
 * blank lines — first-occurrence order, deduplicated by resolved path. No
 * mentions → the text comes back byte-identical (every existing call site and
 * test unchanged). The first unresolvable token throws MentionError — session
 * callers sit before any mutation, so nothing is touched on failure. `source`
 * limits which text is scanned: a custom command's template stays literal, so
 * only the line the user typed is read.
 */
export function expandMentions(text: string, cwd: string, source: string = text): string {
  const tokens = parseMentions(source);
  if (tokens.length === 0) return text;
  const sections: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const res = resolveMention(token, cwd);
    if (!res.ok) throw new MentionError(res.error);
    if (seen.has(res.absPath)) continue; // same file twice (e.g. "@foo ./foo") attaches once
    seen.add(res.absPath);
    sections.push(`[file: ${res.relPath}]\n${res.content}`);
  }
  return `${text}\n\n${sections.join("\n\n")}`;
}

/**
 * Hint candidates for the token being typed (spec R6): files git would show
 * (`ls-files --cached --others --exclude-standard`, so ignored files never
 * hint), falling back to a bounded walk when the workspace is not inside a
 * git repo or git is unavailable. Paths are workspace(cwd)-relative; the list
 * is capped at 500 and the walk sorts for determinism.
 */
export async function listMentionCandidates(cwd: string): Promise<string[]> {
  try {
    const proc = Bun.spawn({
      cmd: ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    const code = await proc.exited;
    if (code === 0) {
      return out.split("\0").filter((p) => p.length > 0).slice(0, MENTION_HINT_MAX_FILES);
    }
  } catch {
    // git missing/unusable — fall through to the walk
  }
  return walkCandidates(cwd);
}

/** Bounded recursive walk for non-git workspaces — noise dirs skipped, files only, sorted, capped. */
function walkCandidates(root: string): string[] {
  const out: string[] = [];
  const queue: string[] = [""];
  while (queue.length > 0 && out.length < MENTION_HINT_MAX_FILES) {
    const dir = queue.shift() ?? "";
    let entries;
    try {
      entries = readdirSync(join(root, dir), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!HINT_SKIP_DIRS.has(entry.name)) queue.push(dir === "" ? entry.name : `${dir}/${entry.name}`);
      } else if (entry.isFile()) {
        out.push(dir === "" ? entry.name : `${dir}/${entry.name}`);
        if (out.length >= MENTION_HINT_MAX_FILES) break;
      }
      // symlinks and other types are never hinted (resolution stays authoritative)
    }
  }
  return out.sort();
}