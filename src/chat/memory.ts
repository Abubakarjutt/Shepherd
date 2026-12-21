/**
 * Writable workspace memory (B4). `.shepherd/memory.md` is the harness-owned
 * fact store: dated bullets appended by the TUI's /remember command and
 * injected into every chat session's system prompt.
 *
 * The role split is deliberate: CLAUDE.md / AGENTS.md are USER-managed
 * instructions the harness never writes; memory.md is DATA about the
 * workspace (current state, paths, conventions), and its only writers are
 * /remember and the user's own edits. The learning loop's promoted retro
 * principles (lessons) live elsewhere — retros — and are injected the same
 * way; memory is the explicit-facts side.
 *
 * The store is capped (MEMORY_MAX_CHARS) so injection stays bounded no
 * matter how much is remembered; when full, /remember refuses and points at
 * the file for manual pruning — fail-closed, never silently dropped. Reads
 * never throw: a missing or unreadable store injects nothing.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** Project-local memory store path: `<cwd>/.shepherd/memory.md`. */
export function memoryFilePath(cwd: string): string {
  return resolve(cwd, ".shepherd", "memory.md");
}

/** Cap on a single fact (characters) — facts are bullets, not essays. */
export const FACT_MAX_CHARS = 2_000;

/** Cap on the whole store (characters) — injection stays bounded per session. */
export const MEMORY_MAX_CHARS = 4_000;

export type RememberStatus = "remembered" | "duplicate" | "empty" | "too-long" | "full" | "error";

export interface RememberResult {
  status: RememberStatus;
  /** remembered → absolute path of the store; otherwise → human-readable reason. */
  detail: string;
  /** Fact count after the append (remembered only). */
  factCount?: number;
  /** Store size in characters after the append (remembered only). */
  chars?: number;
}

/**
 * Load the store for injection. Missing or unreadable → "" (a broken or
 * hand-mangled memory file must never kill a chat session). Surrounding
 * whitespace is trimmed; the bullets themselves are returned verbatim.
 */
export function loadMemory(cwd: string): string {
  try {
    return readFileSync(memoryFilePath(cwd), "utf8").trim();
  } catch {
    return "";
  }
}

/** Dedupe key: trimmed, whitespace-collapsed, lowercased — the same
 * normalized-substring convention the skill-proposal applier uses. */
function normalizeFact(fact: string): string {
  return fact.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Append one dated fact to the store, creating `.shepherd/` and the file on
 * first use. Refusals are fail-closed and never write: empty fact, fact over
 * FACT_MAX_CHARS, normalized duplicate of something already recorded, or a
 * store that would exceed MEMORY_MAX_CHARS. Returns a result instead of
 * throwing — the TUI renders the status; a write failure is reported, not
 * raised into the input loop.
 */
export function rememberFact(cwd: string, fact: string, now: Date = new Date()): RememberResult {
  const trimmed = fact.trim();
  if (trimmed === "") {
    return { status: "empty", detail: "nothing to remember — use /remember <fact>" };
  }
  if (trimmed.length > FACT_MAX_CHARS) {
    return {
      status: "too-long",
      detail: `fact is ${trimmed.length} chars — cap is ${FACT_MAX_CHARS}; split it into smaller facts`,
    };
  }
  const path = memoryFilePath(cwd);
  let existing = "";
  try {
    existing = readFileSync(path, "utf8");
  } catch {
    // missing store — the append below creates it; a real write error surfaces there
  }
  if (normalizeFact(existing).includes(normalizeFact(trimmed))) {
    return { status: "duplicate", detail: `already recorded in ${path}` };
  }
  const line = `- ${now.toISOString().slice(0, 10)}: ${trimmed}\n`;
  const base = existing === "" || existing.endsWith("\n") ? existing : `${existing}\n`;
  if (base.length + line.length > MEMORY_MAX_CHARS) {
    return {
      status: "full",
      detail: `memory is full (${base.length}/${MEMORY_MAX_CHARS} chars) — edit ${path} to prune, then retry`,
    };
  }
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${base}${line}`, "utf8");
  } catch (err) {
    return { status: "error", detail: `could not write ${path}: ${err instanceof Error ? err.message : String(err)}` };
  }
  const next = `${base}${line}`;
  const factCount = next.split("\n").filter((l) => /^\s*[-*+]\s+\S/.test(l)).length;
  return { status: "remembered", detail: path, factCount, chars: next.length };
}