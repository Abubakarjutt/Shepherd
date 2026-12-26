/**
 * The bound on what a tool puts into the context: the start and the end stay,
 * and the full text goes to a file the model can read back.
 */

import { lstatSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Cap on any one tool result; read_file's own limit sits under it. */
export const MAX_TOOL_RESULT_CHARS = 60_000;

/** Where full outputs go, relative to the workspace. */
export const SPILL_DIR = ".shepherd/tool-output";

/** Saved outputs are for the session that made them; a week is plenty. */
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

function expire(dir: string): void {
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".txt")) continue;
    try {
      if (Date.now() - lstatSync(join(dir, file)).mtimeMs > KEEP_MS) rmSync(join(dir, file));
    } catch {
      // gone already, or not ours to remove
    }
  }
}

/**
 * The spill directory, or undefined when any part of it is not a real directory.
 * A cloned repository can carry a symlink there that points anywhere.
 */
function spillDir(root: string): string | undefined {
  let dir = root;
  for (const part of SPILL_DIR.split("/")) {
    dir = join(dir, part);
    try {
      mkdirSync(dir);
    } catch {
      // already there, or the check below says why not
    }
    if (!lstatSync(dir).isDirectory()) return undefined;
  }
  return dir;
}

/** Write a new file; `wx` never follows a link or overwrites. False when the name is taken. */
function create(path: string, content: string): boolean {
  try {
    writeFileSync(path, content, { flag: "wx", mode: 0o600 }); // commands print secrets
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === "EEXIST") return false;
    throw err;
  }
}

/** read_file pages by line, so a line longer than a page could never be read: wrap those. */
const wrapLongLines = (text: string): string => text.replace(/[^\n]{40000,}/g, (line) => line.replace(/.{2000}(?=.)/g, "$&\n"));

function save(root: string, content: string): string | undefined {
  // Named by content, so the same output twice gives the same note.
  const name = `${new Bun.CryptoHasher("sha256").update(content).digest("hex").slice(0, 32)}.txt`;
  try {
    const dir = spillDir(root);
    if (dir === undefined) return undefined;
    create(join(dir, ".gitignore"), "*\n");
    expire(dir);
    const path = join(dir, name);
    if (!create(path, wrapLongLines(content))) {
      if (!lstatSync(path).isFile()) return undefined;
      utimesSync(path, new Date(), new Date()); // still in use
    }
    return `${SPILL_DIR}/${name}`;
  } catch {
    return undefined; // a read-only workspace still gets the bounded text
  }
}

/** `content` unchanged when it fits; otherwise its head and tail around a note. */
export function boundOutput(content: string, limit: number, root: string | undefined): string {
  if (content.length <= limit) return content;
  const head = Math.floor(limit * 0.4);
  const tail = limit - head; // errors and summaries tend to come last
  const path = root === undefined ? undefined : save(root, content);
  const where = path === undefined ? "" : ` — full output: ${path} (read_file with offset/limit)`;
  return `${content.slice(0, head)}\n[${content.length - limit} chars cut${where}]\n${content.slice(-tail)}`;
}
