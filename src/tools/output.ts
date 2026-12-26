/**
 * The bound on what a tool puts into the context: the start and the end stay,
 * and the full text goes to a file the model can read back.
 */

import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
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
      if (Date.now() - statSync(join(dir, file)).mtimeMs > KEEP_MS) rmSync(join(dir, file));
    } catch {
      // gone already, or not ours to remove
    }
  }
}

function save(root: string, content: string): string | undefined {
  const name = `${crypto.randomUUID()}.txt`;
  try {
    const dir = join(root, SPILL_DIR);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "*\n");
    expire(dir);
    writeFileSync(join(dir, name), content, { mode: 0o600 }); // commands print secrets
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
