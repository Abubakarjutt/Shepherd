/**
 * What the session has seen of each file, so it never overwrites contents it
 * has not read or that changed underneath it.
 */

import { readFileSync } from "node:fs";

const hashOf = (path: string): string | undefined => {
  try {
    return String(Bun.hash(readFileSync(path)));
  } catch {
    return undefined; // no such file
  }
};

export class FileTracker {
  private readonly seen = new Map<string, string>();

  /** Record the file as it is now: after a read, or after our own write. */
  saw(path: string): void {
    const hash = hashOf(path);
    if (hash !== undefined) this.seen.set(path, hash);
  }

  /** Why writing over `path` must wait, or undefined. `mustHaveRead`: the write replaces the whole file. */
  refusal(path: string, shown: string, mustHaveRead: boolean): string | undefined {
    const now = hashOf(path);
    if (now === undefined) return undefined;
    const before = this.seen.get(path);
    if (before === undefined) {
      return mustHaveRead ? `${shown} already exists and has not been read — read_file it before overwriting it` : undefined;
    }
    return before === now ? undefined : `${shown} changed on disk since it was last read — read_file it again`;
  }
}

/**
 * Replace the one run of whole lines that equals `oldString` but for trailing
 * space and line endings; undefined when there is no such run or more than one.
 */
export function replaceLoosely(content: string, oldString: string, newString: string): string | undefined {
  const wanted = oldString.replace(/\r\n/g, "\n").split("\n");
  const closed = wanted.length > 1 && wanted[wanted.length - 1] === "";
  if (closed) wanted.pop();
  if (wanted.every((line) => line.trim() === "")) return undefined;
  const lines = content.split("\n");
  const starts: number[] = [];
  for (let i = 0; i + wanted.length <= lines.length; i++) {
    if (wanted.every((line, k) => lines[i + k]?.trimEnd() === line.trimEnd())) starts.push(i);
  }
  const start = starts[0];
  if (start === undefined || starts.length > 1) return undefined;
  const crlf = lines[start]?.endsWith("\r") === true;
  let text = newString.replace(/\r\n/g, "\n");
  if (closed && text.endsWith("\n")) text = text.slice(0, -1);
  const put = text.split("\n");
  if (crlf) {
    const lastHadCr = lines[start + wanted.length - 1]?.endsWith("\r") === true;
    for (let i = 0; i < put.length; i++) if (i < put.length - 1 || lastHadCr) put[i] += "\r";
  }
  lines.splice(start, wanted.length, ...put);
  return lines.join("\n");
}
