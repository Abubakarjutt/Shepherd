/**
 * A8: deterministic spec conformance — the glob matcher, the pure
 * conformance core, the stage wrapper against git fixtures, and the
 * pipeline wiring (spec-driven: runs whenever a spec is loaded, never
 * adaptively skipped, never counted in configuredGates).
 */

import { test, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultConfig } from "../src/config";
import { globMatch, isGlob } from "../src/gates/glob";
import { runConfiguredGates } from "../src/gates/pipeline";
import { checkSpecConformance, specConformanceStage } from "../src/gates/stages/specconformance";
import { parseSpec } from "../src/specs/parser";
import type { ShepherdConfig } from "../src/types";

const sandbox = { mode: "local" as const, network: "none" as const };

function configWith(gates: ShepherdConfig["gates"]): ShepherdConfig {
  return { ...defaultConfig(), gates, sandbox };
}

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

// The demo spec: expected places carry a literal path and a glob; out-of-scope
// carries a glob (backticks kept verbatim by the parser), a bare filename and
// a directory scope.
const SPEC_TEXT = `# Demo feature

## Goal
Add the demo feature without touching legacy code.

## Requirements
- R1: The demo lives in src/demo.ts and exports runDemo.

## Out of scope
- \`src/legacy/**\`
- secrets.env
- docs/

## Expected places
- \`src/demo.ts\`
- \`src/*.util.ts\`

## Acceptance checks
- A1: runDemo returns "demo".

## Risks
None.
`;

function demoSpec() {
  return parseSpec("demo-spec", bytes(SPEC_TEXT), []);
}

// ── Glob matcher ────────────────────────────────────────────────────────

test("globMatch: * stays within a path segment, ** crosses directories", () => {
  expect(globMatch("src/a.ts", "src/*.ts")).toBe(true);
  expect(globMatch("src/deep/a.ts", "src/*.ts")).toBe(false);
  expect(globMatch("src/deep/a.ts", "src/**/*.ts")).toBe(true);
  expect(globMatch("a/b/c/foo.ts", "**/foo.ts")).toBe(true);
  // The star-star-slash form matches zero leading directories too.
  expect(globMatch("foo.ts", "**/foo.ts")).toBe(true);
});

test("globMatch: a pattern without / also matches the basename", () => {
  expect(globMatch("src/x.ts", "*.ts")).toBe(true);
  expect(globMatch("src/a.ts", "a.ts")).toBe(true);
  expect(globMatch("src/a.ts", "b.ts")).toBe(false);
});

test("globMatch: ? matches exactly one non-slash char; matching is case-insensitive", () => {
  expect(globMatch("src/a.ts", "src/?.ts")).toBe(true);
  expect(globMatch("src/ab.ts", "src/?.ts")).toBe(false);
  expect(globMatch("SRC/A.ts", "src/*.ts")).toBe(true);
});

test("globMatch: patterns are anchored — no substring or extension-prefix matches", () => {
  expect(globMatch("src/ade.ts", "src/a.ts")).toBe(false);
  expect(globMatch("src/a.tsx", "src/a.ts")).toBe(false);
});

test("isGlob: glob chars or a trailing .ext whose prefix carries no other dot", () => {
  expect(isGlob("src/*.ts")).toBe(true);
  expect(isGlob("helper.ts")).toBe(true);
  // Faithful to PRGate _is_glob: "src/demo.ts" IS a glob — the prefix
  // "src/demo" has no dot; the slash does not count.
  expect(isGlob("src/demo.ts")).toBe(true);
  expect(isGlob("src.a.b")).toBe(false); // a dotted name, not a glob
  // Faithful: any path/glob character ("/", "*", "?") makes it a glob — so
  // "docs/" is one too (the directory-scope rule in outOfScopeHit handles it
  // before isGlob is ever consulted).
  expect(isGlob("docs/")).toBe(true);
  expect(isGlob("legacy auth")).toBe(false); // prose matches nothing structurally
});

// ── Pure conformance core ───────────────────────────────────────────────

test("conformance: every file linked by an expected place → pass", () => {
  const out = checkSpecConformance(demoSpec(), ["src/demo.ts", "src/thing.util.ts"]);
  expect(out.status).toBe("pass");
  expect(out.linked).toEqual(["src/demo.ts", "src/thing.util.ts"]);
  expect(out.unlinked).toEqual([]);
  expect(out.violations).toEqual([]);
});

test("conformance: a file the spec names in prose links (whole-token match)", () => {
  const spec = parseSpec(
    "demo-spec",
    bytes(
      SPEC_TEXT.replace(
        "- R1: The demo lives in src/demo.ts and exports runDemo.",
        "- R1: The demo lives in src/helper.ts and exports runDemo.",
      ),
    ),
    [],
  );
  // The prose-named file links; the two declared places are touched as well
  // so coverage passes — helper.ts alone would miss both places.
  const out = checkSpecConformance(spec, ["src/demo.ts", "src/thing.util.ts", "src/helper.ts"]);
  expect(out.status).toBe("pass");
  expect(out.missed).toEqual([]);
  expect(out.linked).toEqual(["src/demo.ts", "src/thing.util.ts", "src/helper.ts"]);
});

test("conformance: word boundaries — a filename inside another name does not link, in either direction", () => {
  const mk = (mention: string) =>
    parseSpec(
      "demo-spec",
      bytes(`# Boundaries

## Goal
Name the app.

## Requirements
- R1: Touch ${mention}

## Out of scope
- none

## Expected places
- nothing.md

## Acceptance checks
- A1: ok.

## Risks
None.
`),
      [],
    );
  // The spec names "app.ts"; the changed file is "myapp.ts" — not the token.
  const forward = checkSpecConformance(mk("app.ts"), ["myapp.ts"]);
  expect(forward.status).toBe("error");
  expect(forward.unlinked).toEqual(["myapp.ts"]);
  // The spec names "myapp.ts"; the changed file is "app.ts" — the mention
  // inside "myapp.ts" does not count as a whole-token match either.
  const reverse = checkSpecConformance(mk("myapp.ts"), ["app.ts"]);
  expect(reverse.status).toBe("error");
  expect(reverse.unlinked).toEqual(["app.ts"]);
});

test("conformance: out-of-scope glob, literal and directory items are definitive violations → fail", () => {
  const spec = demoSpec();
  const globHit = checkSpecConformance(spec, ["src/legacy/auth.ts"]);
  expect(globHit.status).toBe("fail");
  expect(globHit.violations).toEqual(["src/legacy/auth.ts"]);
  // Backticks around the item are stripped before matching (parser keeps them
  // verbatim in out-of-scope).
  const dirHit = checkSpecConformance(spec, ["docs/readme.md"]);
  expect(dirHit.status).toBe("fail");
  expect(dirHit.violations).toEqual(["docs/readme.md"]);
  // A bare-filename item hits the file at any depth (basename rule).
  const literalHit = checkSpecConformance(spec, ["config/secrets.env"]);
  expect(literalHit.status).toBe("fail");
  expect(literalHit.violations).toEqual(["config/secrets.env"]);
});

test("conformance: a violation outranks unlinked files (fail, not error)", () => {
  const out = checkSpecConformance(demoSpec(), ["src/legacy/auth.ts", "src/other.ts"]);
  expect(out.status).toBe("fail");
  expect(out.violations).toEqual(["src/legacy/auth.ts"]);
  expect(out.unlinked).toEqual(["src/other.ts"]);
});

test("conformance: changelog links as a companion of a linked change, never alone", () => {
  const together = checkSpecConformance(demoSpec(), ["src/demo.ts", "src/thing.util.ts", "CHANGELOG.md"]);
  expect(together.status).toBe("pass");
  expect(together.linked).toContain("CHANGELOG.md");
  const alone = checkSpecConformance(demoSpec(), ["CHANGELOG.md"]);
  expect(alone.status).toBe("error");
  expect(alone.unlinked).toEqual(["CHANGELOG.md"]);
});

test("conformance: unlinked files route to error (needs-human), never a silent pass", () => {
  const out = checkSpecConformance(demoSpec(), ["src/demo.ts", "src/random.ts"]);
  expect(out.status).toBe("error");
  expect(out.linked).toEqual(["src/demo.ts"]);
  expect(out.unlinked).toEqual(["src/random.ts"]);
});

test("conformance: no changed files passes vacuously", () => {
  const out = checkSpecConformance(demoSpec(), []);
  expect(out.status).toBe("pass");
  expect(out.linked).toEqual([]);
  expect(out.unlinked).toEqual([]);
  expect(out.violations).toEqual([]);
  expect(out.missed).toEqual([]); // coverage is skipped on an empty diff
});

test("conformance: a declared place the diff never touches lands in missed → error", () => {
  const out = checkSpecConformance(demoSpec(), ["src/demo.ts"]);
  expect(out.status).toBe("error");
  expect(out.linked).toEqual(["src/demo.ts"]);
  expect(out.unlinked).toEqual([]);
  expect(out.missed).toEqual(["src/*.util.ts"]);
});

test("conformance: coverage judges every changed file; violations still outrank missed places", () => {
  const out = checkSpecConformance(demoSpec(), ["src/legacy/auth.ts", "src/thing.util.ts"]);
  expect(out.status).toBe("fail");
  expect(out.violations).toEqual(["src/legacy/auth.ts"]);
  expect(out.missed).toEqual(["src/demo.ts"]);
});

test("conformance: directory places are covered by prefix, other places by glob match", () => {
  const mk = (places: string[]) =>
    parseSpec(
      "demo-spec",
      bytes(`# Coverage

## Goal
Touch the declared places.

## Requirements
- R1: Document the feature.

## Out of scope
- none

## Expected places
${places.map((p) => `- ${p}`).join("\n")}

## Acceptance checks
- A1: ok.

## Risks
None.
`),
      [],
    );
  const covered = checkSpecConformance(mk(["docs/", "docs/readme.md"]), ["docs/readme.md"]);
  expect(covered.status).toBe("pass");
  expect(covered.missed).toEqual([]);
  // A deeper file covers the directory place (prefix) but not the literal one.
  const deep = checkSpecConformance(mk(["docs/", "docs/readme.md"]), ["docs/deep/readme.md"]);
  expect(deep.missed).toEqual(["docs/readme.md"]);
  expect(deep.status).toBe("error");
});

test("conformance: a prose-shaped place is left to ai-review, never counted missed", () => {
  const spec = parseSpec(
    "demo-spec",
    bytes(`# Prose place

## Goal
Refactor the demo.

## Requirements
- R1: Keep the public interface.

## Out of scope
- none

## Expected places
- the legacy auth module
- src/demo.ts

## Acceptance checks
- A1: ok.

## Risks
None.
`),
    [],
  );
  const out = checkSpecConformance(spec, ["src/demo.ts"]);
  expect(out.missed).toEqual([]); // the prose place is skipped; src/demo.ts is covered
  expect(out.status).toBe("pass");
  expect(out.linked).toEqual(["src/demo.ts"]);
});

// ── Stage wrapper (git fixtures) ────────────────────────────────────────

const repoDirs: string[] = [];
afterAll(() => {
  for (const d of repoDirs) rmSync(d, { recursive: true, force: true });
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr.trim()}`);
  return stdout;
}

/** Base commit: app.ts. Change commit: the given files (dirs created as needed). */
async function makeRepo(changeFiles: string[]): Promise<{ dir: string; baseSha: string }> {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-conf-git-"));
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
  await git(dir, "commit", "-m", "change");
  return { dir, baseSha };
}

test("stage: no base ref → error (changed files cannot be computed — fail-closed)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-conf-nobase-"));
  repoDirs.push(dir);
  const ev = await specConformanceStage({ cwd: dir, spec: demoSpec() });
  expect(ev.stage).toBe("spec-conformance");
  expect(ev.status).toBe("error");
  expect(JSON.stringify(ev.details?.reason)).toContain("base ref required");
});

test("stage: broken base ref → error fail-closed", async () => {
  const { dir } = await makeRepo(["src/demo.ts"]);
  const ev = await specConformanceStage({ cwd: dir, spec: demoSpec(), baseRef: "no-such-ref" });
  expect(ev.status).toBe("error");
  expect(JSON.stringify(ev.details?.reason)).toContain("change detection failed");
});

test("stage: linked change → pass with the link listed", async () => {
  const { dir, baseSha } = await makeRepo(["src/demo.ts", "src/thing.util.ts"]);
  const ev = await specConformanceStage({ cwd: dir, spec: demoSpec(), baseRef: baseSha });
  expect(ev.status).toBe("pass");
  expect(ev.details?.linked).toContain("src/demo.ts");
  expect(ev.details?.files).toBe(2);
});

test("stage: out-of-scope touch → fail with the violation listed", async () => {
  const { dir, baseSha } = await makeRepo(["src/legacy/auth.ts"]);
  const ev = await specConformanceStage({ cwd: dir, spec: demoSpec(), baseRef: baseSha });
  expect(ev.status).toBe("fail");
  expect(ev.details?.violations).toContain("src/legacy/auth.ts");
  expect(ev.details?.violationCount).toBe(1);
  expect(ev.outputExcerpt).toContain("out-of-scope");
});

test("stage: unlinked file → error listing it for a human", async () => {
  const { dir, baseSha } = await makeRepo(["src/random.ts"]);
  const ev = await specConformanceStage({ cwd: dir, spec: demoSpec(), baseRef: baseSha });
  expect(ev.status).toBe("error");
  expect(ev.details?.unlinked).toContain("src/random.ts");
  expect(JSON.stringify(ev.details?.reason)).toContain("no mechanical link");
  expect(ev.outputExcerpt).toContain("no mechanical link");
});

test("stage: a missed declared place → error naming it for a human", async () => {
  const { dir, baseSha } = await makeRepo(["src/demo.ts"]);
  const ev = await specConformanceStage({ cwd: dir, spec: demoSpec(), baseRef: baseSha });
  expect(ev.status).toBe("error");
  expect(ev.details?.missed).toContain("src/*.util.ts");
  expect(ev.details?.missedCount).toBe(1);
  expect(JSON.stringify(ev.details?.reason)).toContain("are not touched by the diff");
  expect(ev.outputExcerpt).toContain("src/*.util.ts");
});

test("stage: harness rollout artifacts are excluded from the changed set", async () => {
  const { dir, baseSha } = await makeRepo(["src/demo.ts", "src/thing.util.ts"]);
  // A gate run writes its rollout inside cwd (.shepherd/runs/<runId>.jsonl).
  // Untracked in repos that do not gitignore .shepherd/, it would otherwise
  // pollute the changed set and force needs-human on every run.
  mkdirSync(join(dir, ".shepherd", "runs"), { recursive: true });
  writeFileSync(join(dir, ".shepherd", "runs", "11111111-2222-3333-4444-555555555555.jsonl"), "{}\n");
  const ev = await specConformanceStage({ cwd: dir, spec: demoSpec(), baseRef: baseSha });
  expect(ev.status).toBe("pass");
  expect(ev.details?.files).toBe(2);
  expect(ev.details?.linked).toContain("src/demo.ts");
});

// ── Pipeline wiring ──────────────────────────────────────────────────────

test("pipeline: spec loaded → conformance evidence; no spec → skip evidence; never counted", async () => {
  const { dir, baseSha } = await makeRepo(["src/demo.ts", "src/thing.util.ts"]);
  const withSpec = await runConfiguredGates({
    config: configWith({}),
    sandbox,
    cwd: dir,
    log: () => {},
    baseRef: baseSha,
    spec: demoSpec(),
  });
  // Spec-driven: contributes no configuredGates count (zero gates here).
  expect(withSpec.configuredGates).toBe(0);
  const conf = withSpec.evidence.find((e) => e.stage === "spec-conformance");
  expect(conf?.status).toBe("pass");

  const noSpec = await runConfiguredGates({
    config: configWith({}),
    sandbox,
    cwd: dir,
    log: () => {},
    baseRef: baseSha,
  });
  const skip = noSpec.evidence.find((e) => e.stage === "spec-conformance");
  expect(skip?.status).toBe("skip");
  expect(JSON.stringify(skip?.details?.reason)).toContain("change spec not loaded");
});

test("pipeline: docs-only change — code gates adaptively skip, conformance still runs", async () => {
  // A docs-only change adaptively skips the code gates (A3), but
  // conformance is spec-driven and runs no commands — it must never be
  // adaptively skipped: an unlinked docs file still routes to needs-human.
  const { dir, baseSha } = await makeRepo(["README.md"]);
  const result = await runConfiguredGates({
    config: configWith({ coverage: { enabled: true, command: "echo 'Lines: 91.5%'", minOverall: 80 } }),
    sandbox,
    cwd: dir,
    log: () => {},
    baseRef: baseSha,
    spec: demoSpec(),
  });
  const cov = result.evidence.find((e) => e.stage === "coverage");
  expect(cov?.status).toBe("skip");
  expect(JSON.stringify(cov?.details?.reason)).toContain("adaptive");
  const conf = result.evidence.find((e) => e.stage === "spec-conformance");
  expect(conf?.status).toBe("error"); // README.md has no link to the spec
  expect(conf?.details?.reason !== undefined).toBe(true);
});