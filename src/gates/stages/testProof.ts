/**
 * Test proof — tests that stay green when the changed code is broken on
 * purpose are not testing it. For each changed block of source (a run of
 * changed lines, split at top-level functions and classes), a few lines are
 * mutated one at a time and the test command is rerun; a block none of whose
 * mutants makes the tests fail ends "error" → needs-human.
 *
 * One caught mutant proves a block is exercised, not that every line in it is.
 * A base spec can declare code with no tests: "Untested code: `path`".
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isTestFile } from "../proveTest";
import { runCommand } from "../runner";
import { exemption } from "../../specs/exemptions";
import type { Spec } from "../../specs/parser";
import type { Evidence, SandboxConfig } from "../../types";

export interface TestProofOptions {
  cwd: string;
  baseRef?: string;
  command: string;
  sandbox: SandboxConfig;
  timeoutMs: number;
  /** Upper bound on test reruns. */
  maxMutants?: number;
  /** A spec loaded from the base ref; any other spec must not be passed. */
  approvedSpec?: Spec | null;
}

export interface Mutant {
  line: number;
  text: string;
}

const DEFAULT_MAX_MUTANTS = 24;
const TRIES_PER_BLOCK = 3;
/** A top-level function or class starts its own block, so a new file is not one. */
const DECLARATION = /^(?:export\s+)?(?:default\s+)?(?:(?:async\s+)?function|(?:abstract\s+)?class|def)\b/;
const CODE = /\.([cm]?[jt]sx?|py)$/;
/** Lines whose mutation cannot change behaviour. */
const INERT = /^\s*(\/\/|\/\*|\*|#|import\b|export\s+(type|interface)\b|type\s|interface\s|from\s)/;
/** A deleted line that reads like a guard — control flow the proof cannot mutate. */
const GUARD = /^\s*\}?\s*(?:if|else|elif|throw|raise|switch|case|catch|except|assert|break|continue|finally)\b/;

const SWAPS: Array<[RegExp, string]> = [
  [/===/, "!=="],
  [/!==/, "==="],
  [/(?<![=!<>])==(?!=)/, "!="],
  [/!=(?!=)/, "=="],
  [/ <= /, " > "],
  [/ >= /, " < "],
  [/ < /, " >= "],
  [/ > /, " <= "],
  [/&&/, "||"],
  [/\|\|/, "&&"],
  [/ \+ /, " - "],
  [/ - /, " + "],
  [/\btrue\b/, "false"],
  [/\bfalse\b/, "true"],
  [/\bTrue\b/, "False"],
  [/\bFalse\b/, "True"],
  [/ and /, " or "],
  [/ or /, " and "],
];

/** The line with strings and a trailing comment blanked, same length up to the comment. */
function mask(line: string): string {
  const blanked = line.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, (s) => "_".repeat(s.length));
  return blanked.replace(/\/\/.*$/, "");
}

/** One way to break this line, or undefined when there is none. */
export function mutate(line: string): string | undefined {
  if (INERT.test(line)) return undefined;
  const code = mask(line);
  for (const [from, to] of SWAPS) {
    const m = from.exec(code);
    if (m !== null) return line.slice(0, m.index) + to + line.slice(m.index + m[0].length);
  }
  const ret = /^(\s*return )(?!undefined\b)[^;{}]*[^;{}([,\s];\s*$/.exec(code);
  return ret?.[1] !== undefined ? `${ret[1]}undefined as never;` : undefined;
}

async function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  return { ok: (await proc.exited) === 0, out };
}

/** Line numbers (1-based) a zero-context diff added or rewrote. */
function addedLines(diff: string): number[] {
  const out: number[] = [];
  for (const m of diff.matchAll(/^@@ [^+]*\+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    for (let i = 0; i < count; i++) out.push(start + i);
  }
  return out;
}

/**
 * The deleted lines of a diff that read like guards — control flow the proof
 * cannot mutate, because a removed guard leaves no line to break. `--- a/…`
 * and `--- /dev/null` headers are skipped; the rest are diff `-` lines.
 */
export function removedGuardsIn(diff: string): string[] {
  const out: string[] = [];
  for (const line of diff.split("\n")) {
    if (!line.startsWith("-")) continue;
    if (line.startsWith("--- ")) continue;
    const content = line.slice(1);
    if (GUARD.test(content)) out.push(content.trim());
  }
  return out;
}

interface Block {
  file: string;
  /** First changed line of the block. */
  start: number;
  mutants: Mutant[];
}

/** What the proof found in the changed files, and what it cannot prove. */
interface ProofTargets {
  /** Changed blocks whose lines offer at least one mutant. */
  blocks: Block[];
  /** Deleted guard-like lines the proof cannot mutate — control flow removed. */
  removedGuards: Array<{ file: string; text: string }>;
  /** Changed files outside the mutation-provable languages, reported not proven. */
  unsupported: string[];
  /** Changed code blocks whose lines offer no mutant — reported, not enforced. */
  unmutated: Block[];
}

/** Changed blocks of source with the mutants their lines offer, plus what the proof cannot break. */
async function targets(cwd: string, base: string): Promise<ProofTargets | null> {
  const tracked = await git(cwd, ["diff", "--merge-base", base, "--name-only", "--diff-filter=AMR", "-z"]);
  const untracked = await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!tracked.ok || !untracked.ok) return null;
  const fresh = new Set(untracked.out.split("\0").filter((p) => p !== ""));
  const files = [...tracked.out.split("\0").filter((p) => p !== ""), ...fresh];
  const out: Block[] = [];
  const removedGuards: Array<{ file: string; text: string }> = [];
  const unsupported: string[] = [];
  const unmutated: Block[] = [];
  for (const file of files) {
    if (!CODE.test(file) && !file.endsWith(".d.ts") && !isTestFile(file)) unsupported.push(file);
    if (!CODE.test(file) || file.endsWith(".d.ts") || isTestFile(file)) continue;
    let lines: string[];
    try {
      lines = readFileSync(join(cwd, file), "utf8").split("\n");
    } catch {
      continue;
    }
    let changed = lines.map((_, i) => i + 1);
    if (!fresh.has(file)) {
      const diff = await git(cwd, ["diff", "--merge-base", base, "-M", "--unified=0", "--no-color", "--", file]);
      if (!diff.ok) return null;
      changed = addedLines(diff.out);
      for (const text of removedGuardsIn(diff.out)) removedGuards.push({ file, text });
    }
    let block: Block | undefined;
    let previous = 0;
    for (const n of changed) {
      const line = lines[n - 1] ?? "";
      if (block === undefined || n !== previous + 1 || DECLARATION.test(line)) block = { file, start: n, mutants: [] };
      previous = n;
      const text = mutate(line);
      if (text === undefined) continue;
      if (block.mutants.length === 0) out.push(block);
      block.mutants.push({ line: n, text });
    }
    if (block) {
      if (!block.mutants.length) unmutated.push(block);
    }
  }
  return { blocks: out, removedGuards, unsupported, unmutated };
}

export async function testProofStage(opts: TestProofOptions): Promise<Evidence> {
  const started = Date.now();
  const stage = "test-proof" as const;
  const done = (status: Evidence["status"], details: Record<string, unknown>): Evidence => ({
    stage,
    status,
    durationMs: Date.now() - started,
    details,
    ...(typeof details.reason === "string" ? { outputExcerpt: details.reason } : {}),
  });
  const base = opts.baseRef?.trim();
  if (base === undefined || base === "") return done("skip", { reason: "no base ref — no changed lines to prove" });
  const all = await targets(opts.cwd, base);
  if (all === null) return done("error", { reason: `cannot compare with ${base}` });
  const excused = exemption(opts.cwd, opts.approvedSpec, "untested code");
  const blocks = all.blocks.filter((t) => !excused(t.file));
  const removedGuards = all.removedGuards.filter((t) => !excused(t.file));
  const unsupported = all.unsupported.filter((file) => !excused(file));
  const unmutated = all.unmutated.filter((t) => !excused(t.file));

  // A removed guard leaves no line to break, so the proof cannot cover it —
  // refuse before any baseline run rather than pass the change silently.
  if (removedGuards.length > 0) {
    const listed = removedGuards.map((t) => `${t.file}: ${t.text}`).join("\n");
    return done("error", {
      reason:
        `the change removes ${String(removedGuards.length)} guard-like line(s) the proof cannot mutate — ` +
        `a removed guard is never exercised by a mutant, so restore it or declare the file in the base spec ("Untested code: \`path\`"):\n${listed}`,
    });
  }

  // Joint success (TestPrism 2026): a break proves a block only against a
  // green baseline — the suite must pass on the real code and fail on each
  // mutant. The pipeline runs this stage only once the tests stage passed,
  // but the stage keeps its own baseline so the contract holds for every caller.
  let baselineState = "skipped";
  if (blocks.length > 0) {
    const baseline = await runCommand(opts.command, { sandbox: opts.sandbox, timeoutMs: opts.timeoutMs, cwd: opts.cwd });
    if (!baseline.ok) return done("error", { reason: baseline.error });
    if (baseline.timedOut || baseline.exitCode !== 0) {
      return done("error", { baseline: "fail", reason: "the suite is not green on the real code — mutation proof needs joint success: tests pass on the real code and fail on each mutant" });
    }
    baselineState = "pass";
  }

  let budget = opts.maxMutants ?? DEFAULT_MAX_MUTANTS;
  const proven = new Set<Block>();
  const survived = new Map<Block, number[]>();
  // One mutant per block per round, so one large block cannot starve the others.
  for (let round = 0; round < TRIES_PER_BLOCK && budget > 0; round++) {
    for (const block of blocks) {
      const mutant = block.mutants[round];
      if (proven.has(block) || mutant === undefined || budget === 0) continue;
      budget--;
      const path = join(opts.cwd, block.file);
      const original = readFileSync(path);
      let res;
      try {
        const lines = original.toString("utf8").split("\n");
        lines[mutant.line - 1] = mutant.text;
        writeFileSync(path, lines.join("\n"));
        res = await runCommand(opts.command, { sandbox: opts.sandbox, timeoutMs: opts.timeoutMs, cwd: opts.cwd });
      } finally {
        writeFileSync(path, original);
      }
      if (!res.ok) return done("error", { reason: res.error });
      // A hang is a change the tests noticed.
      if (res.timedOut || res.exitCode !== 0) proven.add(block);
      else survived.set(block, [...(survived.get(block) ?? []), mutant.line]);
    }
  }

  const unproven = blocks
    .filter((t) => !proven.has(t))
    .map((t) => {
      const lines = survived.get(t);
      return lines === undefined
        ? `${t.file}:${String(t.start)} (not checked: over the mutant limit)`
        : `${t.file}:${String(t.start)} (broke line ${lines.join(", ")}; tests still passed)`;
    });
  const details = {
    provenCount: proven.size,
    unprovenCount: unproven.length,
    unproven: unproven.slice(0, 20),
    unmutated: unmutated.slice(0, 20).map((t) => `${t.file}:${String(t.start)}`),
    unsupported: unsupported.slice(0, 20),
    baseline: baselineState,
  };
  if (unproven.length === 0) return done("pass", details);
  const reason =
    `the tests do not prove ${String(unproven.length)} changed block(s) — add a test that fails when they break, ` +
    `or declare the file in the base spec ("Untested code: \`path\`"):\n${details.unproven.join("\n")}`;
  return done("error", { ...details, reason });
}
