/**
 * Change-spec tests — a faithful port of PRGate's spec semantics
 * (src/prgate/spec.py): parsing rules, amendments, `status: done`, the
 * `Spec:` PR-description line, naming text, and the loader (worktree vs
 * base-ref reads, contiguous amendments, missing/unparseable specs).
 */

import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SPEC_DIR,
  SpecError,
  namingText,
  parseSpec,
  specLine,
} from "../src/specs/parser";
import { loadSpec } from "../src/specs/loader";
import { specIdForGoal } from "../src/specs/slug";

const tempDirs: string[] = [];
afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** A valid original spec: the six fields in the required order. */
const ORIGINAL = `# Add rate limiting

## Goal
Limit API requests per user to prevent abuse.

## Requirements
- R1: The limiter tracks requests per user id.
- R2: Limits are configurable per route.

## Out of scope
- \`docs/\` — documentation changes.
- Distributed rate limiting across regions.

## Expected places
- \`src/limiter.ts\`
- \`src/middleware.ts\`

## Acceptance checks
- A1: Two requests over the limit in one minute return 429.

## Risks
False positives under shared NAT ip addresses.
`;

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSpec(dir: string, name: string, content: string): void {
  mkdirSync(join(dir, SPEC_DIR), { recursive: true });
  writeFileSync(join(dir, SPEC_DIR, name), content);
}

// ── parseSpec: the original ─────────────────────────────────────────────

test("a valid spec parses every field", () => {
  const spec = parseSpec("rate-limit", bytes(ORIGINAL), []);
  expect(spec.id).toBe("rate-limit");
  expect(spec.goal).toBe("Limit API requests per user to prevent abuse.");
  expect(spec.requirements).toEqual({
    R1: "The limiter tracks requests per user id.",
    R2: "Limits are configurable per route.",
  });
  expect(spec.acceptance).toEqual({ A1: "Two requests over the limit in one minute return 429." });
  // Expected places: surrounding backticks stripped.
  expect(spec.expectedPlaces).toEqual(["src/limiter.ts", "src/middleware.ts"]);
  // Out of scope: verbatim (backticks kept).
  expect(spec.outOfScope).toEqual(["`docs/` — documentation changes.", "Distributed rate limiting across regions."]);
  expect(spec.risks).toBe("False positives under shared NAT ip addresses.");
  expect(spec.closed).toBe(false);
});

test("wrong heading order → SpecError", () => {
  const wrong = ORIGINAL.replace("## Goal", "## Goals");
  expect(() => parseSpec("rate-limit", bytes(wrong), [])).toThrow(SpecError);
  const swapped = ORIGINAL.replace(
    "## Out of scope\n- `docs/` — documentation changes.\n- Distributed rate limiting across regions.\n\n## Expected places",
    "## Expected places",
  );
  expect(() => parseSpec("rate-limit", bytes(swapped), [])).toThrow(/wrong order|missing a field/);
});

test("missing heading → SpecError", () => {
  const noRisks = ORIGINAL.replace("## Risks\nFalse positives under shared NAT ip addresses.\n", "");
  expect(() => parseSpec("rate-limit", bytes(noRisks), [])).toThrow(/missing a field/);
});

test("duplicate heading in the original → SpecError (field list must match exactly)", () => {
  const dup = `${ORIGINAL}\n## Goal\nAnother goal.\n`;
  expect(() => parseSpec("rate-limit", bytes(dup), [])).toThrow(SpecError);
});

test("no requirements → SpecError", () => {
  const noReqs = ORIGINAL.replace(
    "## Requirements\n- R1: The limiter tracks requests per user id.\n- R2: Limits are configurable per route.\n",
    "## Requirements\n",
  );
  expect(() => parseSpec("rate-limit", bytes(noReqs), [])).toThrow(/at least one requirement/);
});

test("invalid spec ids → SpecError", () => {
  for (const bad of ["Rate-Limit", "ab", "../evil", "with spaces", "id.with.dots", ""]) {
    expect(() => parseSpec(bad, bytes(ORIGINAL), [])).toThrow(/not a valid spec id/);
  }
});

test("over the 64 KiB cap → SpecError", () => {
  const big = `${ORIGINAL}\n${"x".repeat(64 * 1024)}`;
  expect(() => parseSpec("rate-limit", bytes(big), [])).toThrow(/cap/);
});

test("invalid UTF-8 bytes → SpecError", () => {
  expect(() => parseSpec("rate-limit", new Uint8Array([0x23, 0x20, 0xff, 0xfe]), [])).toThrow(
    /not UTF-8/,
  );
});

test("a leading BOM is dropped; CRLF and CR normalize to LF", () => {
  const crlf = ORIGINAL.replace(/\n/g, "\r\n");
  const spec = parseSpec("rate-limit", bytes(crlf), []);
  expect(spec.goal).toBe("Limit API requests per user to prevent abuse.");

  const bommed = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes(ORIGINAL)]);
  const spec2 = parseSpec("rate-limit", bommed, []);
  expect(spec2.goal).toBe("Limit API requests per user to prevent abuse.");
  expect(spec2.text.startsWith("# Add rate limiting")).toBe(true);
});

test("indented items still count (lines are trimmed before matching)", () => {
  const indented = ORIGINAL.replace("- R1: The limiter tracks requests per user id.", "  - R1: The limiter tracks requests per user id.");
  const spec = parseSpec("rate-limit", bytes(indented), []);
  expect(spec.requirements.R1).toBe("The limiter tracks requests per user id.");
});

// ── parseSpec: amendments ────────────────────────────────────────────────

test("amendments add, replace in place, and append places/scope", () => {
  const amend = `## Requirements
- R1: The limiter tracks requests per user id AND per api key.
- R3: Bursts up to 10 are allowed.

## Expected places
- \`src/limiter.ts\`

## Out of scope
- Mobile clients.
`;
  const spec = parseSpec("rate-limit", bytes(ORIGINAL), [bytes(amend)]);
  // R1 replaced in place (key order preserved), R3 appended.
  expect(Object.keys(spec.requirements)).toEqual(["R1", "R2", "R3"]);
  expect(spec.requirements.R1).toContain("per api key");
  expect(spec.requirements.R2).toBe("Limits are configurable per route.");
  // Expected places / out-of-scope items are appended.
  expect(spec.expectedPlaces).toEqual(["src/limiter.ts", "src/middleware.ts", "src/limiter.ts"]);
  expect(spec.outOfScope).toContain("Mobile clients.");
  expect(spec.closed).toBe(false);
});

test("a bare `status: done` line closes the spec", () => {
  const amend = `## Requirements
- R3: Bursts up to 10 are allowed.

status: done
`;
  const spec = parseSpec("rate-limit", bytes(ORIGINAL), [bytes(amend)]);
  expect(spec.closed).toBe(true);
  expect(spec.requirements.R3).toBe("Bursts up to 10 are allowed.");
});

test("`status: done` is case-insensitive and may carry surrounding spaces", () => {
  const amend = "## Requirements\n- R3: ok.\n  STATUS: Done  \n";
  expect(parseSpec("rate-limit", bytes(ORIGINAL), [bytes(amend)]).closed).toBe(true);
});

test("an amendment carrying Goal/Risks → SpecError", () => {
  const amend = "## Goal\nSneaky goal change.\n";
  expect(() => parseSpec("rate-limit", bytes(ORIGINAL), [bytes(amend)])).toThrow(
    /may only carry/,
  );
});

test("goal and risks come from the original only", () => {
  const spec = parseSpec("rate-limit", bytes(ORIGINAL), [
    bytes("## Requirements\n- R3: ok.\n"),
  ]);
  expect(spec.goal).toBe("Limit API requests per user to prevent abuse.");
  expect(spec.risks).toBe("False positives under shared NAT ip addresses.");
});

// ── specLine ─────────────────────────────────────────────────────────────

test("specLine: null body and no spec line → null", () => {
  expect(specLine(null)).toBeNull();
  expect(specLine("This PR fixes a bug.\nNo spec here.")).toBeNull();
});

test("specLine: a valid line yields the id (CRLF and trailing spaces are fine)", () => {
  expect(specLine("Some text\r\nSpec: rate-limit   \r\nmore")).toBe("rate-limit");
});

test("specLine: bold `**Spec:**` is not a spec line", () => {
  expect(specLine("**Spec:** rate-limit")).toBeNull();
});

test("specLine: repeated same id → that id; two distinct ids → SpecError", () => {
  expect(specLine("Spec: rate-limit\nSpec: rate-limit")).toBe("rate-limit");
  expect(() => specLine("Spec: rate-limit\nSpec: other-spec")).toThrow(/more than one spec/);
});

test("specLine: a bad id → SpecError showing the accepted form", () => {
  expect(() => specLine("Spec: Bad_ID")).toThrow(/Spec: <id>/);
});

// ── namingText ───────────────────────────────────────────────────────────

test("namingText excludes out-of-scope items", () => {
  const spec = parseSpec("rate-limit", bytes(ORIGINAL), []);
  const text = namingText(spec);
  expect(text).toContain("Limit API requests per user");
  expect(text).toContain("src/limiter.ts");
  expect(text).toContain("False positives");
  // Out of scope says the task must NOT touch these — they must never link a
  // change to a file named there.
  expect(text).not.toContain("docs/");
  expect(text).not.toContain("Distributed rate limiting");
});

// ── loader ───────────────────────────────────────────────────────────────

test("loader reads the worktree when no base ref is known", async () => {
  const dir = makeDir("shepherd-spec-");
  writeSpec(dir, "rate-limit.md", ORIGINAL);
  const result = await loadSpec(dir, "rate-limit");
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.loaded.source).toBe("worktree");
  expect(result.loaded.spec.requirements.R1).toBe("The limiter tracks requests per user id.");
});

test("loader: contiguous amendments are applied; a gap stops the scan", async () => {
  const dir = makeDir("shepherd-spec-");
  writeSpec(dir, "rate-limit.md", ORIGINAL);
  writeSpec(dir, "rate-limit.amend-1.md", "## Requirements\n- R3: ok.\n");
  writeSpec(dir, "rate-limit.amend-3.md", "## Requirements\n- R9: never loaded (gap at 2).\n");
  const result = await loadSpec(dir, "rate-limit");
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.loaded.spec.requirements.R3).toBe("ok.");
  expect(result.loaded.spec.requirements.R9).toBeUndefined();
});

test("loader: missing spec → error, not a throw", async () => {
  const dir = makeDir("shepherd-spec-");
  const result = await loadSpec(dir, "rate-limit");
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toContain("not found");
});

test("loader: invalid id (path traversal) is rejected before any path is built", async () => {
  const dir = makeDir("shepherd-spec-");
  const result = await loadSpec(dir, "../evil");
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toContain("not a valid spec id");
});

test("loader: an unparseable spec surfaces the parse error", async () => {
  const dir = makeDir("shepherd-spec-");
  writeSpec(dir, "rate-limit.md", "# just a title\nno fields here\n");
  const result = await loadSpec(dir, "rate-limit");
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toMatch(/missing a field|wrong order/);
});

// ── loader: base-ref reads are tamper-proof ──────────────────────────────

async function makeSpecRepo(): Promise<string> {
  const dir = makeDir("shepherd-spec-git-");
  const run = async (...args: string[]) => {
    const proc = Bun.spawn(["git", ...args], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr.trim()}`);
  };
  await run("init", "-b", "main");
  await run("config", "user.email", "shepherd@test.local");
  await run("config", "user.name", "Shepherd Test");
  await run("config", "commit.gpgsign", "false");
  writeSpec(dir, "rate-limit.md", ORIGINAL);
  await run("add", ".");
  await run("commit", "-m", "spec");
  return dir;
}

test("loader: with a base ref, the spec is read from the base — worktree tampering cannot change it", async () => {
  const dir = await makeSpecRepo();
  // Tamper with the worktree copy: the PR branch must not be able to change
  // the spec it is reviewed against.
  writeSpec(dir, "rate-limit.md", ORIGINAL.replace("Limit API requests per user to prevent abuse.", "WEAKEN THE LIMITER"));
  const result = await loadSpec(dir, "rate-limit", "main");
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.loaded.source).toBe("base");
  expect(result.loaded.spec.goal).toBe("Limit API requests per user to prevent abuse.");
});

test("loader: base mode reads amendments from the base ref too", async () => {
  const dir = await makeSpecRepo();
  // Amend at the base ref, then tamper the worktree amendment away.
  writeSpec(dir, "rate-limit.amend-1.md", "## Requirements\n- R3: base amendment.\n");
  const proc = Bun.spawn(["git", "add", "."], { cwd: dir, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  await proc.exited;
  const commit = Bun.spawn(["git", "commit", "-m", "amend"], { cwd: dir, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  await commit.exited;
  rmSync(join(dir, SPEC_DIR, "rate-limit.amend-1.md"));
  const result = await loadSpec(dir, "rate-limit", "main");
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.loaded.spec.requirements.R3).toBe("base amendment.");
});

test("loader: spec missing at the base ref → error naming the ref", async () => {
  const dir = await makeSpecRepo();
  const result = await loadSpec(dir, "other-spec", "main");
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toContain("not found in main");
});

// ── Docs-driven development (R8): deterministic goal-to-spec-id slug ──

test("specIdForGoal: deterministic slug — lowercase, hyphenated, trimmed", () => {
  expect(specIdForGoal("Add rate limiting to the API")).toBe("add-rate-limiting-to-the-api");
  expect(specIdForGoal("Fix bug #42!!")).toBe("fix-bug-42");
  expect(specIdForGoal("  hello   world  ")).toBe("hello-world");
  expect(specIdForGoal("snake_case name")).toBe("snake-case-name");
});

test("specIdForGoal: capped at 64 chars with trailing-hyphen re-trim", () => {
  // The cap can slice mid-word; a trailing hyphen left by the slice is re-trimmed.
  expect(specIdForGoal("a".repeat(63) + " bc")).toBe("a".repeat(63));
  const slug = specIdForGoal("word ".repeat(20).trim());
  expect(slug.length).toBeLessThanOrEqual(64);
  expect(slug.endsWith("-")).toBe(false);
});

test("specIdForGoal: degenerate goals fall back to 'task' — result always satisfies SPEC_ID", () => {
  expect(specIdForGoal("hi")).toBe("task");
  expect(specIdForGoal("")).toBe("task");
  expect(specIdForGoal("???")).toBe("task");
  expect(specIdForGoal("   ")).toBe("task");
  // Whatever the goal, the output satisfies the spec parser's SPEC_ID rule.
  for (const goal of ["Add X", "do one two", "hi", "???", "x".repeat(100), "Fix bug #42!!"]) {
    expect(specIdForGoal(goal)).toMatch(/^[a-z0-9-]{3,64}$/);
  }
});