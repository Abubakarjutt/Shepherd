/**
 * Override escape hatch (design §9, PRGate pattern): a human approver can
 * record `shepherd override <40-char-sha> <reason>` to downgrade a fail
 * verdict for that exact commit. Overrides are append-only records in
 * `.shepherd/overrides.jsonl`; the gate run surfaces the matching record on
 * the verdict, so every override ships with who approved and why.
 *
 * Fail-closed semantics: malformed lines are ignored (a corrupted record can
 * never *grant* a pass — it can only leave the fail verdict standing), and
 * the approver must be listed in config `approvers`.
 */

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { OverrideRecord } from "../types";

export const OVERRIDES_FILE = ".shepherd/overrides.jsonl";

/** Full 40-character commit sha — short shas are ambiguous and can drift. */
const SHA_RE = /^[0-9a-f]{40}$/i;

export function isValidSha(sha: string): boolean {
  return SHA_RE.test(sha);
}

export function overridesPath(cwd: string): string {
  return resolve(cwd, OVERRIDES_FILE);
}

export interface OverridesLoad {
  records: OverrideRecord[];
  /** Lines that parsed as JSON but were not a valid OverrideRecord (or were not JSON). */
  badLines: number;
  path: string;
}

function isOverrideRecord(v: unknown): v is OverrideRecord {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.approver === "string" &&
    r.approver.trim() !== "" &&
    typeof r.reason === "string" &&
    r.reason.trim() !== "" &&
    typeof r.headSha === "string" &&
    isValidSha(r.headSha) &&
    typeof r.createdAt === "string"
  );
}

/** Lenient read: a missing file means "no overrides" (not an error); bad lines are counted. */
export function loadOverrides(cwd: string): OverridesLoad {
  const path = overridesPath(cwd);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { records: [], badLines: 0, path };
  }
  const records: OverrideRecord[] = [];
  let badLines = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isOverrideRecord(parsed)) records.push(parsed);
      else badLines++;
    } catch {
      badLines++;
    }
  }
  return { records, badLines, path };
}

/** Last recorded override for the sha wins (append order = chronology). */
export function findOverride(records: OverrideRecord[], headSha: string): OverrideRecord | null {
  const target = headSha.toLowerCase();
  let match: OverrideRecord | null = null;
  for (const r of records) {
    if (r.headSha.toLowerCase() === target) match = r;
  }
  return match;
}

/** Append one override record; returns the file path written. */
export function appendOverride(cwd: string, record: OverrideRecord): string {
  const dir = resolve(cwd, ".shepherd");
  mkdirSync(dir, { recursive: true });
  const path = overridesPath(cwd);
  appendFileSync(path, `${JSON.stringify(record)}\n`);
  return path;
}