/**
 * Durable rollout — the append-only JSONL audit log for one gate run
 * (design §7, OpenCode event-sourcing / Codex JSONL-rollout pattern).
 *
 * "The gate ran" must be provable from durable history — that is what makes
 * merge-without-human-review trustworthy. Every run writes a rollout under
 * `.shepherd/runs/<runId>.jsonl`: one JSON SessionEvent per line, in order,
 * ending with the terminal verdict event carrying the full GateVerdict
 * document. `shepherd audit` replays a rollout and checks the recorded
 * verdict against the evidence it contains.
 *
 * Writes are append-only and best-effort (a disk failure warns loudly but
 * never fakes a verdict); reads are strict — a corrupted line means the
 * history is not trustworthy and the audit fails.
 */

import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SessionEvent } from "../types";

export const STATE_DIR = ".shepherd";
export const RUNS_SUBDIR = "runs";

/** Run ids are UUIDs (crypto.randomUUID) — never a path fragment. */
const RUN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidRunId(runId: string): boolean {
  return RUN_ID_RE.test(runId);
}

export function runsDir(cwd: string): string {
  return resolve(cwd, STATE_DIR, RUNS_SUBDIR);
}

export function rolloutPath(cwd: string, runId: string): string {
  return join(runsDir(cwd), `${runId}.jsonl`);
}

/**
 * Append-only writer for one run. `append` returns false when the write
 * failed (disk full, read-only fs...) — the caller warns; the verdict is
 * never faked because of audit trouble.
 */
export class Rollout {
  readonly path: string;
  private readonly dir: string;

  constructor(cwd: string, runId: string) {
    this.dir = runsDir(cwd);
    this.path = join(this.dir, `${runId}.jsonl`);
  }

  append(event: SessionEvent): boolean {
    try {
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(this.path, `${JSON.stringify(event)}\n`);
      return true;
    } catch {
      return false;
    }
  }
}

export type RolloutRead =
  | { ok: true; events: SessionEvent[]; path: string }
  | { ok: false; error: string; path: string };

/** Strict read: every line must be a JSON event object; corruption fails the read. */
export function readRollout(cwd: string, runId: string): RolloutRead {
  if (!isValidRunId(runId)) {
    return { ok: false, error: `invalid run id "${runId}" — expected a UUID`, path: "" };
  }
  const path = rolloutPath(cwd, runId);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { ok: false, error: `rollout not found: ${path}`, path };
  }
  const events: SessionEvent[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined || line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return {
        ok: false,
        error: `rollout line ${i + 1}: invalid JSON — the rollout is append-only and must not be edited`,
        path,
      };
    }
    if (typeof parsed !== "object" || parsed === null || typeof (parsed as { type?: unknown }).type !== "string") {
      return { ok: false, error: `rollout line ${i + 1}: not a JSON event object`, path };
    }
    events.push(parsed as SessionEvent);
  }
  return { ok: true, events, path };
}

/** All run ids with a rollout file, newest first (by file mtime). */
export function listRunIds(cwd: string): string[] {
  const dir = runsDir(cwd);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const runs: Array<{ runId: string; mtime: number }> = [];
  for (const name of entries) {
    if (!name.endsWith(".jsonl")) continue;
    const runId = name.slice(0, -".jsonl".length);
    if (!isValidRunId(runId)) continue;
    try {
      runs.push({ runId, mtime: statSync(join(dir, name)).mtimeMs });
    } catch {
      /* vanished between readdir and stat — skip */
    }
  }
  runs.sort((a, b) => b.mtime - a.mtime);
  return runs.map((r) => r.runId);
}

export function latestRunId(cwd: string): string | null {
  const runs = listRunIds(cwd);
  const first = runs[0];
  return first !== undefined ? first : null;
}