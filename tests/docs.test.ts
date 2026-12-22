/**
 * Docs-driven development enforcement — the docset model, fence-aware heading
 * validation, checkDocSet I/O classification, the write-blocking tool policy
 * over real workspaces, and the mandated docs-conformance stage over git
 * fixtures (docset structure + the spec-driven rule).
 */

import { test, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DOC_KINDS,
  DOCSET_REQUIRED_HEADINGS,
  DEFAULT_DOCS_DIR,
  docsetPath,
  isDocKind,
  normalizeHeading,
  requiredKinds,
  scaffoldDoc,
} from "../src/docs/docset";
import { createDocsGate } from "../src/docs/enforce";
import { checkDocSet, parseDocHeadings } from "../src/docs/validate";
import { docsetStatus, docsConformanceStage, specDrivenStatus } from "../src/gates/stages/docs";
import { parseSpec } from "../src/specs/parser";
import type { DocsConfig } from "../src/types";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function docsConfig(overrides: Partial<DocsConfig> = {}): DocsConfig {
  return { enabled: true, dir: DEFAULT_DOCS_DIR, require: [...DOC_KINDS], ...overrides };
}

/** A valid docset file for one kind: every required heading with content. */
function validDoc(kind: (typeof DOC_KINDS)[number]): string {
  const headings = DOCSET_REQUIRED_HEADINGS[kind].map((h) => `## ${h}\n\ncontent for ${h}.\n`);
  return `# ${kind} — test\n\n${headings.join("\n")}`;
}

/** Write a full valid docset into a temp workspace. */
function writeValidDocset(cwd: string, dir = DEFAULT_DOCS_DIR): void {
  for (const kind of DOC_KINDS) {
    const p = join(cwd, dir, `${kind}.md`);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, validDoc(kind));
  }
}

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

const SPEC_TEXT = `# Demo feature

## Goal
Add the demo feature without touching legacy code.

## Requirements
- R1: The demo lives in src/demo.ts and exports runDemo.

## Out of scope
- \`src/legacy/**\`

## Expected places
- \`src/demo.ts\`

## Acceptance checks
- A1: runDemo returns "demo".

## Risks
None.
`;

function demoSpec() {
  return parseSpec("demo-spec", bytes(SPEC_TEXT), []);
}

// ── Docset model (R1) ───────────────────────────────────────────────────

test("DOC_KINDS is the closed set PRD/DESIGN/PLAN; isDocKind admits exactly it", () => {
  expect(DOC_KINDS).toEqual(["PRD", "DESIGN", "PLAN"]);
  expect(isDocKind("PRD")).toBe(true);
  expect(isDocKind("DESIGN")).toBe(true);
  expect(isDocKind("PLAN")).toBe(true);
  expect(isDocKind("prd")).toBe(false);
  expect(isDocKind("README")).toBe(false);
  expect(isDocKind("")).toBe(false);
});

test("normalizeHeading: casing, spaces, and punctuation carry no meaning; unicode survives", () => {
  expect(normalizeHeading("Non-Goals")).toBe("nongoals");
  expect(normalizeHeading("non-goals")).toBe("nongoals");
  expect(normalizeHeading("Non Goals")).toBe("nongoals");
  expect(normalizeHeading("NON GOALS!")).toBe("nongoals");
  expect(normalizeHeading("Test Plan")).toBe("testplan");
  expect(normalizeHeading("Success Criteria")).toBe("successcriteria");
  // Unicode letters/digits survive — non-English headings still match.
  expect(normalizeHeading("Goal（目的）")).toBe("goal目的");
});

test("requiredKinds: empty/unknown-only require falls back to ALL kinds (checking more is never a silent pass)", () => {
  expect(requiredKinds(docsConfig({ require: [] }))).toEqual(DOC_KINDS);
  expect(requiredKinds(docsConfig({ require: ["NOPE"] as never }))).toEqual(DOC_KINDS);
  // Dedup + filter: a hand-built config with junk still checks the valid kinds.
  expect(requiredKinds(docsConfig({ require: ["PRD", "PRD", "NOPE"] as never }))).toEqual(["PRD"]);
  expect(requiredKinds(docsConfig({ require: ["DESIGN"] }))).toEqual(["DESIGN"]);
});

test("docsetPath resolves <dir>/<KIND>.md against the workspace root", () => {
  expect(docsetPath("/ws", ".shepherd/docs", "PRD")).toBe(join("/ws", ".shepherd/docs", "PRD.md"));
});

// ── Fence-aware heading parse (R2) ──────────────────────────────────────

test("parseDocHeadings: level-2 headings with content flags", () => {
  const sections = parseDocHeadings("## Problem\n\nthe problem.\n## Goals\n\ngoal one.\n");
  expect(sections).toEqual([
    { normalized: "problem", hasContent: true },
    { normalized: "goals", hasContent: true },
  ]);
});

test("parseDocHeadings: headings inside fences are ignored (code samples never count)", () => {
  const sections = parseDocHeadings("```md\n## Fake\n```\n## Real\ncontent\n");
  expect(sections.map((s) => s.normalized)).toEqual(["real"]);
  // Tilde fences behave the same.
  const tilde = parseDocHeadings("~~~\n## Fake\n~~~\n## Real\ncontent\n");
  expect(tilde.map((s) => s.normalized)).toEqual(["real"]);
});

test("parseDocHeadings: an unclosed fence runs to EOF (CommonMark) — everything after is code", () => {
  const sections = parseDocHeadings("## Before\ncontent\n```\n## Fake\nmore code\n");
  expect(sections.map((s) => s.normalized)).toEqual(["before"]);
});

test("parseDocHeadings: a closing fence shorter than the opening does not close it", () => {
  // ```` opens (4); ``` (3) cannot close it — "## still code" stays inside.
  const sections = parseDocHeadings("````\n```\n## still code\n````\n## Real\ncontent\n");
  expect(sections.map((s) => s.normalized)).toEqual(["real"]);
});

test("parseDocHeadings: ### / ##NoSpace / 4-space indent are NOT headings", () => {
  const sections = parseDocHeadings("### sub\n##NoSpace\n    ## indented code\n## Real\ncontent\n");
  expect(sections.map((s) => s.normalized)).toEqual(["real"]);
});

test("parseDocHeadings: the last section's content runs to EOF (sentinel regression)", () => {
  // A heading-count-boundary implementation would report the final section empty.
  const sections = parseDocHeadings("## Last\ncontent at EOF, no trailing heading\n");
  expect(sections).toEqual([{ normalized: "last", hasContent: true }]);
});

test("parseDocHeadings: whitespace-only lines are not content", () => {
  const sections = parseDocHeadings("## Empty\n   \n\t\n## Next\nx\n");
  expect(sections).toEqual([
    { normalized: "empty", hasContent: false },
    { normalized: "next", hasContent: true },
  ]);
});

test("parseDocHeadings: up to 3 leading spaces still fence/heading; 4-space ``` is not a fence", () => {
  // "   ##" (3 spaces) is a heading; "   ```" (3 spaces) opens a fence.
  const a = parseDocHeadings("   ## Real\ncontent\n   ```\n## fenced\n   ```\n");
  expect(a.map((s) => s.normalized)).toEqual(["real"]);
  // A 4-space-indented ``` is NOT a fence opener — the heading after it counts.
  const b = parseDocHeadings("    ```\n## Real\ncontent\n");
  expect(b.map((s) => s.normalized)).toEqual(["real"]);
});

// ── checkDocSet I/O (R2) ────────────────────────────────────────────────

test("checkDocSet: a full valid docset passes with no problems", () => {
  const dir = tempDir("shepherd-docs-ok-");
  writeValidDocset(dir);
  const result = checkDocSet(dir, docsConfig());
  expect(result.ok).toBe(true);
  expect(result.problems).toEqual([]);
});

test("checkDocSet: missing files classify as missing", () => {
  const dir = tempDir("shepherd-docs-missing-");
  const result = checkDocSet(dir, docsConfig());
  expect(result.ok).toBe(false);
  expect(result.problems).toHaveLength(3);
  expect(result.problems.every((p) => p.type === "missing")).toBe(true);
  expect(result.problems.map((p) => p.kind)).toEqual(["PRD", "DESIGN", "PLAN"]);
  expect(result.problems[0]?.detail).toContain(".shepherd/docs/PRD.md");
});

test("checkDocSet: a required heading with no content is malformed; an absent heading is malformed", () => {
  const dir = tempDir("shepherd-docs-malformed-");
  writeValidDocset(dir);
  // PRD: "## Goals" present but empty (next heading immediately after).
  writeFileSync(
    join(dir, ".shepherd/docs/PRD.md"),
    "# PRD\n\n## Problem\n\ncontent.\n\n## Goals\n\n## Non-Goals\n\ncontent.\n\n## Success Criteria\n\ncontent.\n",
  );
  // DESIGN: "## Risks" absent entirely.
  writeFileSync(
    join(dir, ".shepherd/docs/DESIGN.md"),
    "# DESIGN\n\n## Context\n\ncontent.\n\n## Architecture\n\ncontent.\n\n## Decisions\n\ncontent.\n",
  );
  const result = checkDocSet(dir, docsConfig());
  expect(result.ok).toBe(false);
  const byKind = Object.fromEntries(result.problems.map((p) => [p.kind, p]));
  expect(byKind.PRD?.type).toBe("malformed");
  expect(byKind.PRD?.detail).toContain('"Goals" has no content');
  expect(byKind.DESIGN?.type).toBe("malformed");
  expect(byKind.DESIGN?.detail).toContain('"Risks" is missing');
  expect(byKind.PLAN).toBeUndefined();
});

test("checkDocSet: unreadable bytes classify as unreadable (fail-closed — never a silent pass)", () => {
  const dir = tempDir("shepherd-docs-unreadable-");
  writeValidDocset(dir);
  // Invalid UTF-8: a fatal decode throws → unreadable.
  writeFileSync(join(dir, ".shepherd/docs/PRD.md"), Buffer.from([0xff, 0xfe, 0x00, 0x80]));
  const result = checkDocSet(dir, docsConfig());
  expect(result.ok).toBe(false);
  expect(result.problems).toHaveLength(1);
  expect(result.problems[0]?.type).toBe("unreadable");
  expect(result.problems[0]?.kind).toBe("PRD");
});

test("checkDocSet: require is a subset — only the required kinds are checked", () => {
  const dir = tempDir("shepherd-docs-subset-");
  // Only PRD exists; require ["PRD"] → pass even though DESIGN/PLAN are absent.
  mkdirSync(join(dir, ".shepherd/docs"), { recursive: true });
  writeFileSync(join(dir, ".shepherd/docs/PRD.md"), validDoc("PRD"));
  const result = checkDocSet(dir, docsConfig({ require: ["PRD"] }));
  expect(result.ok).toBe(true);
  expect(result.problems).toEqual([]);
});

test("checkDocSet: heading normalization lets 'non-goals' satisfy 'Non-Goals'", () => {
  const dir = tempDir("shepherd-docs-norm-");
  for (const kind of DOC_KINDS) {
    const text = validDoc(kind).replace("## Non-Goals", "## non-goals").replace("## Test Plan", "## test plan");
    const p = join(dir, ".shepherd/docs", `${kind}.md`);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  const result = checkDocSet(dir, docsConfig());
  expect(result.ok).toBe(true);
});

test("scaffoldDoc: every scaffold carries its kind's required headings with content", () => {
  for (const kind of DOC_KINDS) {
    const text = scaffoldDoc(kind);
    const sections = parseDocHeadings(text);
    for (const required of DOCSET_REQUIRED_HEADINGS[kind]) {
      const norm = normalizeHeading(required);
      const hit = sections.find((s) => s.normalized === norm);
      expect(hit, `${kind} scaffold missing heading "${required}"`).toBeDefined();
      expect(hit?.hasContent, `${kind} scaffold heading "${required}" has no content`).toBe(true);
    }
  }
});

// ── Tool policy (R3) ────────────────────────────────────────────────────

test("createDocsGate: docs unset or disabled → no policy at all", () => {
  expect(createDocsGate("/ws", undefined)).toBeUndefined();
  expect(createDocsGate("/ws", docsConfig({ enabled: false }))).toBeUndefined();
});

test("createDocsGate: source/test writes blocked while the docset is incomplete, with the problems fed back", () => {
  const dir = tempDir("shepherd-docs-policy-");
  const policy = createDocsGate(dir, docsConfig());
  expect(policy).toBeDefined();
  // Empty docset → every source/test write is blocked.
  const block = policy?.judge("write_file", "src/app.ts");
  expect(block).toContain("Blocked by the docs-driven development policy");
  expect(block).toContain("does not exist"); // the missing-file problems are listed
  expect(block?.length).toBeGreaterThan(0);
  expect(policy?.judge("edit_file", "src/app.ts")).toContain("Blocked");
  expect(policy?.judge("write_file", "tests/x.test.ts")).toContain("Blocked"); // tests classify too
});

test("createDocsGate: writes under the docs dir are never blocked (no deadlock — the agent can fix the docset)", () => {
  const dir = tempDir("shepherd-docs-nodeadlock-");
  const policy = createDocsGate(dir, docsConfig());
  // Docset writes allowed even while the docset is incomplete.
  expect(policy?.judge("write_file", ".shepherd/docs/PRD.md")).toBeNull();
  expect(policy?.judge("edit_file", ".shepherd/docs/PLAN.md")).toBeNull();
  // Absolute paths under the docs dir too.
  expect(policy?.judge("write_file", join(dir, ".shepherd/docs/PRD.md"))).toBeNull();
  // The docs dir itself: not strictly "under" it, but classifyFile places it
  // in the docs kind (a "docs" path segment, no code extension) → unjudged.
  expect(policy?.judge("write_file", ".shepherd/docs")).toBeNull();
});

test("createDocsGate: non-write tools are never judged; empty resource is unjudged", () => {
  const dir = tempDir("shepherd-docs-unjudged-");
  const policy = createDocsGate(dir, docsConfig());
  expect(policy?.judge("run_command", "src/app.ts")).toBeNull();
  expect(policy?.judge("read_file", "src/app.ts")).toBeNull();
  expect(policy?.judge("glob", "src/**")).toBeNull();
  expect(policy?.judge("write_file", "")).toBeNull(); // no path in the input
});

test("createDocsGate: the block lifts the moment the docset validates (stateless — no stale cache)", () => {
  const dir = tempDir("shepherd-docs-unblock-");
  const policy = createDocsGate(dir, docsConfig());
  expect(policy?.judge("write_file", "src/app.ts")).not.toBeNull(); // incomplete → blocked
  writeValidDocset(dir);
  expect(policy?.judge("write_file", "src/app.ts")).toBeNull(); // well-formed → unblocked
  expect(policy?.judge("edit_file", "src/app.ts")).toBeNull();
});

test("createDocsGate: absolute source paths outside the workspace are judged against the workspace", () => {
  const dir = tempDir("shepherd-docs-abs-");
  const policy = createDocsGate(dir, docsConfig());
  // An absolute path to a source file inside the workspace is blocked while incomplete.
  expect(policy?.judge("write_file", join(dir, "src/app.ts"))).toContain("Blocked");
});

// ── Pure status mappings ────────────────────────────────────────────────

test("docsetStatus: fail > error > pass", () => {
  expect(docsetStatus([])).toBe("pass");
  expect(docsetStatus([{ kind: "PRD", type: "missing", detail: "x" }])).toBe("fail");
  expect(docsetStatus([{ kind: "PRD", type: "malformed", detail: "x" }])).toBe("fail");
  expect(docsetStatus([{ kind: "PRD", type: "unreadable", detail: "x" }])).toBe("error");
  // Mixed: fail wins over error (a malformed file is judged first).
  expect(
    docsetStatus([
      { kind: "PRD", type: "unreadable", detail: "x" },
      { kind: "PLAN", type: "malformed", detail: "y" },
    ]),
  ).toBe("fail");
});

test("specDrivenStatus: code changes without a spec fail; with a spec or no code changes pass", () => {
  expect(specDrivenStatus(0, false)).toBe("pass");
  expect(specDrivenStatus(0, true)).toBe("pass");
  expect(specDrivenStatus(1, false)).toBe("fail");
  expect(specDrivenStatus(3, true)).toBe("pass");
});

// ── docs-conformance stage (R4) over git fixtures ───────────────────────

const repoDirs: string[] = [];
afterAll(() => {
  for (const d of repoDirs) rmSync(d, { recursive: true, force: true });
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr.trim()}`);
  return stdout;
}

/** A git repo with a base commit and one change commit; the docset is written
 *  (untracked) into the worktree — harness state, filtered from code counts. */
async function makeRepo(changeFiles: string[], docset: "valid" | "malformed" | "unreadable" | "none" = "valid"): Promise<{ dir: string; baseSha: string }> {
  const dir = tempDir("shepherd-docs-git-");
  repoDirs.push(dir);
  await git(dir, "init", "-b", "main");
  await git(dir, "config", "user.email", "shepherd@test.local");
  await git(dir, "config", "user.name", "Shepherd Test");
  await git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "app.ts"), "export const a = 1;\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "base");
  const baseSha = (await git(dir, "rev-parse", "HEAD")).trim();
  for (const f of changeFiles) {
    const p = join(dir, f);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, "changed\n");
  }
  await git(dir, "add", ".");
  // --allow-empty: fixtures with no change files still need a change commit.
  await git(dir, "commit", "--allow-empty", "-m", "change");
  if (docset === "valid") {
    writeValidDocset(dir);
  } else if (docset === "malformed") {
    mkdirSync(join(dir, ".shepherd/docs"), { recursive: true });
    writeFileSync(join(dir, ".shepherd/docs/PRD.md"), "# PRD\n"); // headings absent → malformed
    writeFileSync(join(dir, ".shepherd/docs/DESIGN.md"), validDoc("DESIGN"));
    writeFileSync(join(dir, ".shepherd/docs/PLAN.md"), validDoc("PLAN"));
  } else if (docset === "unreadable") {
    writeValidDocset(dir);
    writeFileSync(join(dir, ".shepherd/docs/PRD.md"), Buffer.from([0xff, 0xfe]));
  }
  // "none" → no docset at all.
  return { dir, baseSha };
}

test("stage: code changes with no loaded spec → fail naming SHEPHERD_SPEC / the Spec: line", async () => {
  const { dir, baseSha } = await makeRepo(["src/demo.ts"]);
  const ev = await docsConformanceStage({ cwd: dir, docs: docsConfig(), baseRef: baseSha, spec: null });
  expect(ev.stage).toBe("docs-conformance");
  expect(ev.status).toBe("fail");
  const reason = JSON.stringify(ev.details?.reason);
  expect(reason).toContain("SHEPHERD_SPEC");
  expect(reason).toContain("Spec:");
  expect(ev.details?.codeFileCount).toBe(1);
});

test("stage: code changes with a loaded spec → pass, the spec id recorded", async () => {
  const { dir, baseSha } = await makeRepo(["src/demo.ts"]);
  const ev = await docsConformanceStage({ cwd: dir, docs: docsConfig(), baseRef: baseSha, spec: demoSpec() });
  expect(ev.status).toBe("pass");
  expect(ev.details?.spec).toBe("demo-spec");
});

test("stage: no code-kind changes → the spec-driven rule passes vacuously (stated)", async () => {
  const { dir, baseSha } = await makeRepo(["README.md"]);
  const ev = await docsConformanceStage({ cwd: dir, docs: docsConfig(), baseRef: baseSha, spec: null });
  expect(ev.status).toBe("pass");
  expect(ev.details?.codeFileCount).toBe(0);
  expect(JSON.stringify(ev.details?.note)).toContain("vacuously");
});

test("stage: harness state (.shepherd/**) never counts as product code", async () => {
  // The only change is the docset itself (harness state) — filtered out.
  const { dir, baseSha } = await makeRepo([".shepherd/docs/PLAN.md"]);
  const ev = await docsConformanceStage({ cwd: dir, docs: docsConfig(), baseRef: baseSha, spec: null });
  expect(ev.status).toBe("pass");
  expect(ev.details?.codeFileCount).toBe(0);
});

test("stage: malformed docset → fail (structure judged first, even with a spec)", async () => {
  const { dir, baseSha } = await makeRepo(["src/demo.ts"], "malformed");
  const ev = await docsConformanceStage({ cwd: dir, docs: docsConfig(), baseRef: baseSha, spec: demoSpec() });
  expect(ev.status).toBe("fail");
  expect(JSON.stringify(ev.details?.reason)).toContain("docset incomplete or malformed");
});

test("stage: unreadable docset → error fail-closed (never a silent pass)", async () => {
  const { dir, baseSha } = await makeRepo(["src/demo.ts"], "unreadable");
  const ev = await docsConformanceStage({ cwd: dir, docs: docsConfig(), baseRef: baseSha, spec: demoSpec() });
  expect(ev.status).toBe("error");
  expect(JSON.stringify(ev.details?.reason)).toContain("could not be read");
});

test("stage: missing docset → fail", async () => {
  const { dir, baseSha } = await makeRepo([], "none");
  const ev = await docsConformanceStage({ cwd: dir, docs: docsConfig(), baseRef: baseSha, spec: null });
  expect(ev.status).toBe("fail");
  expect(ev.details?.problemCount).toBe(3);
});

test("stage: no base ref → error fail-closed (changed files cannot be computed)", async () => {
  const { dir } = await makeRepo([], "valid");
  const ev = await docsConformanceStage({ cwd: dir, docs: docsConfig(), spec: null });
  expect(ev.status).toBe("error");
  expect(JSON.stringify(ev.details?.reason)).toContain("base ref required");
});

test("stage: broken base ref → error fail-closed", async () => {
  const { dir } = await makeRepo(["src/demo.ts"], "valid");
  const ev = await docsConformanceStage({ cwd: dir, docs: docsConfig(), baseRef: "no-such-ref", spec: null });
  expect(ev.status).toBe("error");
  expect(JSON.stringify(ev.details?.reason)).toContain("change detection failed");
});