/**
 * Test integrity — the gate's defence against a green run that was bought by
 * weakening the tests. It holds (status "error" → needs-human) a change that
 * deletes, moves out or edits existing tests, adds a skip/only marker, or
 * changes what the test and typecheck commands do. Adding tests passes.
 *
 * The one exemption is declared in advance: a requirement of a spec read from
 * the BASE ref — "Changes existing tests: `path`, `glob/**`" — so a branch
 * cannot excuse itself.
 *
 * Mechanical, not semantic: it cannot see a new test that stubs out the code
 * under test, or tests written inside source files.
 */

import { globMatch } from "../glob";
import { isTestFile, scriptsOf } from "../proveTest";
import type { Spec } from "../../specs/parser";
import type { Evidence } from "../../types";

/** Files that decide what the test and typecheck commands actually run. */
const SETTINGS =
  /(^|\/)(bunfig\.toml|(jest|vitest|playwright)\.config\.[cm]?[jt]s(on)?|\.mocharc[^/]*|pytest\.ini|tox\.ini|conftest\.py|tsconfig[^/]*\.json)$|^\.github\/workflows\//;

/** Lines that switch tests off. */
const SKIPS =
  /\.(skip|only|todo|failing)\s*[(.]|\b(skipIf|todoIf)\s*\(|\bx(it|test|describe)\s*\(|\bt\.Skip(f|Now)?\s*\(|@(pytest\.mark\.(skip|xfail)|unittest\.skip)|#\[ignore|\bprocess\.exit\s*\(/;

/** In an existing test, a bare return also cuts a test short. */
const EARLY_RETURN = /^\s*return;?\s*$/;

/** String contents are data, not code: fixtures may spell out "test.skip". */
function code(line: string): string {
  return line.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
}

/** Added lines that open a block comment they do not close (or the reverse). */
function splitsComment(hunk: string[]): boolean {
  const rest = hunk.map(code).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
  return rest.includes("/*") || rest.includes("*/");
}

interface Change {
  status: string;
  /** The path before the change; differs from `path` only for renames. */
  from: string;
  path: string;
}

export interface TestIntegrityOptions {
  cwd: string;
  baseRef?: string;
  /** A spec loaded from the base ref; any other spec must not be passed. */
  approvedSpec?: Spec | null;
}

async function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  return { ok: (await proc.exited) === 0, out };
}

/** The paths a base spec says this work may change. */
export function declaredTestChanges(spec: Spec | null | undefined): string[] {
  return Object.values(spec?.requirements ?? {})
    .filter((text) => /^\**changes existing tests\b/i.test(text))
    .flatMap((text) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? ""));
}

function parseChanges(nameStatus: string): Change[] {
  const tokens = nameStatus.split("\0").filter((t) => t !== "");
  const out: Change[] = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++] ?? "";
    const from = tokens[i++] ?? "";
    const path = /^[RC]/.test(status) ? (tokens[i++] ?? "") : from;
    out.push({ status, from, path });
  }
  return out;
}

/** Why this change needs a person, or undefined when it only strengthens or is unrelated. */
async function concern(cwd: string, base: string, change: Change): Promise<string | undefined> {
  const { status, from, path } = change;
  if (SETTINGS.test(path) || SETTINGS.test(from)) return "test settings changed";
  if (from === "package.json" || path === "package.json") {
    const before = await git(cwd, ["show", `${base}:package.json`]);
    if (!before.ok) return undefined; // new file: nothing to weaken
    const after = await Bun.file(`${cwd}/package.json`).text().catch(() => "");
    return scriptsOf(before.out) !== scriptsOf(after) ? "package.json scripts changed" : undefined;
  }
  if (!isTestFile(from) && !isTestFile(path)) return undefined;
  if (status.startsWith("A")) {
    const text = await Bun.file(`${cwd}/${path}`).text().catch(() => "");
    return text.split("\n").some((l) => SKIPS.test(code(l))) ? "new test file that can switch tests off" : undefined;
  }
  if (status.startsWith("D")) return "test deleted";
  const name = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
  if (status.startsWith("R") && (!isTestFile(path) || name(from) !== name(path))) return "test renamed";
  const diff = await git(cwd, ["diff", "--merge-base", base, "-M", "--unified=0", "--no-color", "--", from, path]);
  if (!diff.ok) return "test change could not be read";
  if (/^Binary files /m.test(diff.out)) return "test file replaced";
  const body = diff.out.slice(Math.max(0, diff.out.indexOf("\n@@"))).split("\n");
  if (body.some((l) => l.startsWith("-") && l.slice(1).trim() !== "")) return "existing test lines edited or removed";
  const hunks = body.join("\n").split(/^@@.*$/m).map((h) => h.split("\n").filter((l) => l.startsWith("+")).map((l) => l.slice(1)));
  const off = (l: string): boolean => SKIPS.test(code(l)) || EARLY_RETURN.test(l) || /\bif\s*\(\s*(false|0)\s*\)/.test(code(l));
  return hunks.some((h) => h.some(off) || splitsComment(h)) ? "test switched off" : undefined;
}

export async function testIntegrityStage(opts: TestIntegrityOptions): Promise<Evidence> {
  const started = Date.now();
  const stage = "test-integrity" as const;
  const base = opts.baseRef?.trim();
  if (base === undefined || base === "") {
    return { stage, status: "skip", durationMs: 0, details: { reason: "no base ref — nothing to compare the tests with" } };
  }
  // Merge base against the working tree: committed and uncommitted changes alike.
  const tracked = await git(opts.cwd, ["diff", "--merge-base", base, "--name-status", "-M", "-z"]);
  const untracked = await git(opts.cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!tracked.ok || !untracked.ok) {
    return { stage, status: "error", durationMs: Date.now() - started, details: { reason: `cannot compare with ${base}` } };
  }
  const changes = [
    ...parseChanges(tracked.out),
    ...untracked.out.split("\0").filter((p) => p !== "").map((p) => ({ status: "A", from: p, path: p })),
  ];
  const declared = declaredTestChanges(opts.approvedSpec);
  const allowed = (p: string): boolean => declared.some((d) => d === p || globMatch(p, d));
  const held: string[] = [];
  let excused = 0;
  for (const change of changes) {
    const why = await concern(opts.cwd, base, change);
    if (why === undefined) continue;
    if (allowed(change.from)) excused++;
    else held.push(`${change.from} (${why})`);
  }
  const durationMs = Date.now() - started;
  const details = { heldCount: held.length, declaredCount: excused, held: held.slice(0, 20) };
  if (held.length === 0) return { stage, status: "pass", durationMs, details };
  const reason =
    `${String(held.length)} change(s) could weaken verification — a person must confirm them, ` +
    "or the base spec must declare them (\"Changes existing tests: `path`\")";
  return { stage, status: "error", durationMs, details: { ...details, reason }, outputExcerpt: `${reason}\n${details.held.join("\n")}` };
}
