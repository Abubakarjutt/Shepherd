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

interface Seen {
  hash: string;
  /** Line ranges read so far; "all" after a full read or our own write. */
  read: Array<[number, number]> | "all";
}

export class FileTracker {
  private readonly seen = new Map<string, Seen>();

  private put(path: string, read: (before: Seen["read"]) => Seen["read"]): void {
    const hash = hashOf(path);
    if (hash === undefined) return;
    const before = this.seen.get(path);
    this.seen.set(path, { hash, read: read(before?.hash === hash ? before.read : []) });
  }

  /** Lines `from`–`to` of `total` were shown. */
  sawLines(path: string, from: number, to: number, total: number): void {
    this.put(path, (before) => {
      if (before === "all") return before;
      const ranges = [...before, [from, to] as [number, number]].sort((a, b) => a[0] - b[0]);
      let reached = 0;
      for (const [start, end] of ranges) if (start <= reached + 1) reached = Math.max(reached, end);
      return reached >= total ? "all" : ranges;
    });
  }

  /** We wrote the whole file, so all of it is known. */
  wrote(path: string): void {
    this.put(path, () => "all");
  }

  /** We changed part of it: what had been read still counts. */
  edited(path: string): void {
    const read = this.seen.get(path)?.read ?? [];
    this.put(path, () => read);
  }

  /** The conversation that held the file contents is gone. */
  forget(): void {
    this.seen.clear();
  }

  /** Why writing over `path` must wait, or undefined. `whole`: the write replaces the whole file. */
  refusal(path: string, shown: string, whole: boolean): string | undefined {
    const now = hashOf(path);
    if (now === undefined) return undefined;
    const before = this.seen.get(path);
    if (before !== undefined && before.hash !== now) return `${shown} changed on disk since it was last read — read_file it again`;
    if (!whole || before?.read === "all") return undefined;
    return `${shown} already exists and has not been read in full — read_file all of it before overwriting it`;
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
  // Deleting whole lines takes the lines, not just their text.
  lines.splice(start, wanted.length, ...(closed && newString === "" ? [] : put));
  return lines.join("\n");
}
