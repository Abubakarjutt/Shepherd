/**
 * Loads a change spec from `.shepherd/specs/<id>.md` (+ its amendments).
 *
 * When a base ref is known (CI), every file is read from that ref via
 * `git show` — the PRGate principle: nothing on the PR branch can change the
 * spec it is reviewed against. Without a base ref (local dogfooding), files
 * are read from the worktree and the source is recorded in the evidence.
 *
 * A missing or unparseable spec comes back as `{ ok: false, error }` — the
 * caller turns that into ingest error evidence → needs-human. The error
 * message is shown to the person who reviews the PR.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SPEC_DIR, SPEC_ID, parseSpec, type Spec } from "./parser";

export interface LoadedSpec {
  spec: Spec;
  /** Where the files were read from: the base ref ("base", tamper-proof) or
   *  the working tree ("worktree"). */
  source: "base" | "worktree";
}

export type LoadSpecResult =
  | { ok: true; loaded: LoadedSpec }
  | { ok: false; error: string };

/** Amendment numbering is unbounded in theory; cap the scan so a broken
 *  repo can't make us loop forever. */
const MAX_AMENDMENTS = 64;

export async function loadSpec(cwd: string, id: string, baseRef?: string): Promise<LoadSpecResult> {
  // Validate the id before building any path (SPEC_ID admits only [a-z0-9-],
  // so path traversal is impossible — but validate anyway, and surface the
  // same message parseSpec would).
  if (!SPEC_ID.test(id)) {
    return {
      ok: false,
      error: `${JSON.stringify(id)} is not a valid spec id (${SPEC_ID.source})`,
    };
  }

  const originalPath = join(SPEC_DIR, `${id}.md`);
  const original =
    baseRef !== undefined
      ? await gitShowBytes(cwd, baseRef, originalPath)
      : readWorktreeBytes(cwd, originalPath);
  if (original === null) {
    return {
      ok: false,
      error:
        baseRef !== undefined
          ? `spec '${id}' not found in ${baseRef} at ${originalPath}`
          : `spec '${id}' not found at ${originalPath}`,
    };
  }

  const amendments: Uint8Array[] = [];
  for (let n = 1; n <= MAX_AMENDMENTS; n++) {
    const path = join(SPEC_DIR, `${id}.amend-${n}.md`);
    const bytes =
      baseRef !== undefined
        ? await gitShowBytes(cwd, baseRef, path)
        : readWorktreeBytes(cwd, path);
    if (bytes === null) break; // amendments are contiguous: stop at the first gap
    amendments.push(bytes);
  }

  try {
    const spec = parseSpec(id, original, amendments);
    if (baseRef !== undefined) {
      const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
      spec.origin = {
        ref: baseRef,
        files: [
          { path: originalPath, text: text(original) },
          ...amendments.map((bytes, i) => ({ path: join(SPEC_DIR, `${id}.amend-${String(i + 1)}.md`), text: text(bytes) })),
        ],
      };
    }
    return { ok: true, loaded: { spec, source: baseRef !== undefined ? "base" : "worktree" } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function readWorktreeBytes(cwd: string, relPath: string): Uint8Array | null {
  const abs = join(cwd, relPath);
  if (!existsSync(abs)) return null;
  try {
    return new Uint8Array(readFileSync(abs));
  } catch {
    return null;
  }
}

async function gitShowBytes(cwd: string, ref: string, relPath: string): Promise<Uint8Array | null> {
  try {
    const proc = Bun.spawn(["git", "show", `${ref}:${relPath}`], {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [body, code] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      proc.exited,
    ]);
    if (code !== 0) return null; // missing at this ref (or bad ref — both mean "not found")
    return new Uint8Array(body);
  } catch {
    return null;
  }
}