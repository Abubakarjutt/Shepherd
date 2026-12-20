/**
 * Session retro tests — thesis implication 6 (the learning loop): persisted
 * sessions produce a structured cross-session artifact. ALL mocks; sessions
 * are seeded through appendSessionEvent and the model is a MockProvider —
 * no API is called.
 *
 * Covers: complete retros written with metadata header, fail-closed on
 * missing sections (incomplete retros are NOT written), no-session / unknown
 * session, digest capping + thinking-block exclusion, the facts-only system
 * prompt reaching the model, provider-error mapping, rumination (prior retros
 * mined into the next prompt, own session excluded), the deterministic
 * meditate audit of recorded principles, the promoted-principles loader
 * (the learning loop's other side — meditate's rules inverted), the
 * deterministic skill-proposal applier (the proposal loop's closure), and the
 * deterministic pruner (meditate's closure — debt deleted, structural routed).
 */

import { test, expect, afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { RETRO_SECTIONS, buildDigest, retrosDir, runRetro, meditateRetros, pruneMeditateDebt, loadPromotedPrinciples, applySkillProposals } from "../src/loop/retro";
import { defaultConfig } from "../src/config";
import { appendSessionEvent } from "../src/chat/persistence";
import { ProviderError } from "../src/providers";
import { MockProvider, mockMessage } from "./mockProvider";
import type { ShepherdConfig } from "../src/types";

const config: ShepherdConfig = {
  ...defaultConfig(),
  sandbox: { mode: "local", network: "none" },
  fixLoop: { enabled: true, maxIterations: 2, loopWindow: 10, loopMaxRepeats: 5 },
  permissions: [],
};

const cwd = mkdtempSync(join(tmpdir(), "shepherd-retro-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

const at = "2026-12-20T00:00:00.000Z";
const userMsg = (text: string): Anthropic.Beta.BetaMessageParam => ({ role: "user", content: text });
const asstMsg = (text: string): Anthropic.Beta.BetaMessageParam => ({
  role: "assistant",
  content: [{ type: "text", text, citations: null }],
});

/** Seed a two-message session so loadSession/listSessions see it. */
function seedSession(sessionId: string, dir = cwd): void {
  appendSessionEvent(dir, sessionId, {
    type: "session.start",
    sessionId,
    runId: `run_${sessionId}`,
    provider: "mock",
    model: "claude-opus-5-5",
    cwd: dir,
    at,
  });
  appendSessionEvent(dir, sessionId, { type: "message", message: userMsg("fix the failing test"), at });
  appendSessionEvent(dir, sessionId, { type: "message", message: asstMsg("Fixed the null check; tests pass."), at });
}

function retroMessage(text: string): ReturnType<typeof mockMessage> {
  return mockMessage({ content: [{ type: "text", text, citations: null }] });
}

const fullRetro = `## What happened
Goal: fix the failing test. Added a null guard in parseConfig; tests pass now.

## What failed
The tests stage failed with exit code 1 before the fix.

## Root causes
A missing null guard let parseConfig crash on empty input.

## Skill proposals
none

## Environment fixes
Add a typecheck gate stage so config errors surface before tests run.

## Principles
none`;

test("complete retro is written with a metadata header", async () => {
  seedSession("sess_complete");
  const provider = new MockProvider();
  provider.enqueue(retroMessage(fullRetro));
  const result = await runRetro({ provider, cwd, config, sessionId: "sess_complete" });
  expect(result.status).toBe("complete");
  expect(result.sessionId).toBe("sess_complete");
  expect(result.messageCount).toBe(2);
  expect(result.filePath).toBeDefined();
  expect(result.filePath?.startsWith(retrosDir(cwd))).toBe(true);
  const written = readFileSync(result.filePath!, "utf8");
  expect(written).toContain("# Session retro — sess_complete");
  expect(written).toContain("provider: mock");
  expect(written).toContain("messages: 2");
  expect(written).toContain("## Skill proposals");
  expect(written).toContain("## Environment fixes");
  // The facts-only system prompt and the digest reach the model.
  const step = provider.stepCalls[0];
  expect(step?.system).toContain("Do not invent failures");
  expect(step?.system).toContain("six section headings");
  expect(JSON.stringify(step?.messages)).toContain("fix the failing test");
  expect(JSON.stringify(step?.messages)).toContain("Fixed the null check");
});

test("incomplete retro fails closed — not written, sections reported", async () => {
  seedSession("sess_partial");
  const partial = fullRetro
    .replace("## Skill proposals\nnone", "")
    .replace("## Environment fixes\nAdd a typecheck gate stage so config errors surface before tests run.", "")
    .replace("## Principles\nnone", "");
  const provider = new MockProvider();
  provider.enqueue(retroMessage(partial));
  const result = await runRetro({ provider, cwd, config, sessionId: "sess_partial" });
  expect(result.status).toBe("incomplete");
  expect(result.missingSections).toEqual(["Skill proposals", "Environment fixes", "Principles"]);
  expect(result.text).toBe(partial);
  // Fail closed: no artifact on disk for an incomplete retro (the dir may
  // exist from the complete-test above — check for this session's file only).
  const files = existsSync(retrosDir(cwd)) ? readdirSync(retrosDir(cwd)) : [];
  expect(files.some((f) => f.includes("sess_partial"))).toBe(false);
});

test("all six section headings are required", () => {
  expect(RETRO_SECTIONS).toEqual([
    "What happened",
    "What failed",
    "Root causes",
    "Skill proposals",
    "Environment fixes",
    "Principles",
  ]);
});

test("empty workspace has no session to retro", async () => {
  const emptyCwd = mkdtempSync(join(tmpdir(), "shepherd-retro-empty-"));
  try {
    const provider = new MockProvider();
    const result = await runRetro({ provider, cwd: emptyCwd, config });
    expect(result.status).toBe("no-session");
    expect(provider.stepCalls.length).toBe(0); // no model call without a session
  } finally {
    rmSync(emptyCwd, { recursive: true, force: true });
  }
});

test("explicit unknown session id fails with a reason", async () => {
  const provider = new MockProvider();
  const result = await runRetro({ provider, cwd, config, sessionId: "missing_session" });
  expect(result.status).toBe("no-session");
  expect(result.reason).toContain("not found");
  expect(provider.stepCalls.length).toBe(0);
});

test("digest is capped and excludes thinking blocks", () => {
  const huge = buildDigest([userMsg("x".repeat(60_000))]);
  expect(huge).toContain("digest truncated");
  expect(huge.length).toBeLessThan(41_000);

  const withThinking = buildDigest([
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "internal reasoning that must not leak", signature: "sig" },
        { type: "text", text: "visible output", citations: null },
      ],
    },
  ]);
  expect(withThinking).not.toContain("internal reasoning");
  expect(withThinking).toContain("visible output");

  const toolDigest = buildDigest([
    {
      role: "assistant",
      content: [
        { type: "tool_use", id: "t1", name: "bash", input: { command: "bun run test" } },
        { type: "tool_result", tool_use_id: "t1", content: "all tests pass", is_error: false },
      ],
    },
  ]);
  expect(toolDigest).toContain("tool_use bash");
  expect(toolDigest).toContain("tool_result ok: all tests pass");
});

test("provider error maps to failed without writing an artifact", async () => {
  seedSession("sess_err");
  const provider = new MockProvider();
  provider.enqueueError(new ProviderError("authentication", "bad key"));
  const result = await runRetro({ provider, cwd, config, sessionId: "sess_err" });
  expect(result.status).toBe("failed");
  expect(result.reason).toContain("provider-error");
  // No artifact written for a failed turn.
  const files = existsSync(retrosDir(cwd)) ? readdirSync(retrosDir(cwd)) : [];
  expect(files.some((f) => f.includes("sess_err"))).toBe(false);
});

// ── ruminate: prior retros mined into the next retro's prompt ────────────

test("ruminate: prior retros reach the prompt; own session excluded", async () => {
  const dir = retrosDir(cwd);
  mkdirSync(dir, { recursive: true });
  // A prior retro from another session — must be mined into the prompt.
  writeFileSync(
    join(dir, "2026-12-18T00-00-00-000Z-sess_prior.md"),
    "# Session retro — sess_prior\n\n## Principles\n- Run the full suite before declaring done (sessions: sess_alpha, sess_beta).\n",
    "utf8",
  );
  // A file for the session being retrospected — must NOT be treated as prior.
  writeFileSync(
    join(dir, "2026-12-19T00-00-00-000Z-sess_ruminator.md"),
    "# Session retro — sess_ruminator\n\n## Principles\n- OWN_SESSION_MARKER never reaches the prompt.\n",
    "utf8",
  );
  seedSession("sess_ruminator");
  const provider = new MockProvider();
  provider.enqueue(retroMessage(fullRetro));
  const result = await runRetro({ provider, cwd, config, sessionId: "sess_ruminator" });
  expect(result.status).toBe("complete");
  const prompt = JSON.stringify(provider.stepCalls[0]?.messages);
  expect(prompt).toContain("Prior retros — ruminate");
  expect(prompt).toContain("Run the full suite before declaring done");
  expect(prompt).not.toContain("OWN_SESSION_MARKER");
});

// ── meditate: deterministic audit of recorded principles ─────────────────

/** Fresh workspace with seeded sessions and hand-written retro files. */
function meditateFixture(files: Record<string, string>): { cwd: string; cleanup: () => void } {
  const fresh = mkdtempSync(join(tmpdir(), "shepherd-meditate-"));
  seedSession("sess_alpha", fresh);
  seedSession("sess_beta", fresh);
  const dir = retrosDir(fresh);
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, name), body, "utf8");
  }
  return { cwd: fresh, cleanup: () => rmSync(fresh, { recursive: true, force: true }) };
}

test("meditate: clean retros produce no findings", () => {
  const { cwd: fresh, cleanup } = meditateFixture({
    "a-clean.md": [
      "# Session retro — sess_alpha",
      "",
      "## What happened",
      "Goal: fix the failing test.",
      "",
      "## What failed",
      "The tests stage failed with exit code 1.",
      "",
      "## Root causes",
      "A missing null guard.",
      "",
      "## Skill proposals",
      "none",
      "",
      "## Environment fixes",
      "Add a typecheck gate stage.",
      "",
      "## Principles",
      "- Run the full suite before declaring done (sessions: sess_alpha, sess_beta).",
      "none",
    ].join("\n"),
  });
  try {
    expect(meditateRetros(fresh)).toEqual([]);
  } finally {
    cleanup();
  }
});

test("meditate: a principle citing fewer than 2 known sessions is unevidenced", () => {
  const { cwd: fresh, cleanup } = meditateFixture({
    "a-thin.md": "# Session retro — sess_alpha\n\n## Principles\n- Run the full suite before declaring done (sessions: sess_alpha).\n- Verify side effects, not just pixels (sessions: sess_alpha, sess_fabricated).\n",
  });
  try {
    const findings = meditateRetros(fresh);
    expect(findings).toHaveLength(2);
    expect(findings[0]?.issue).toBe("unevidenced");
    expect(findings[0]?.detail).toContain("cites 1 known session id(s)");
    // Fabricated ids do not count toward the evidence floor.
    expect(findings[1]?.issue).toBe("unevidenced");
    expect(findings[1]?.detail).toContain("cites 1 known session id(s)");
  } finally {
    cleanup();
  }
});

test("meditate: the same principle recorded in two retros is duplicate debt", () => {
  const principle = "- Run the full suite before declaring done (sessions: sess_alpha, sess_beta).";
  const { cwd: fresh, cleanup } = meditateFixture({
    "a-first.md": `# Session retro — sess_alpha\n\n## Principles\n${principle}\n`,
    // Same lesson, different casing/whitespace — normalization catches it.
    "b-second.md": `# Session retro — sess_beta\n\n## Principles\n${principle.toLowerCase()}\n`,
  });
  try {
    const findings = meditateRetros(fresh);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.issue).toBe("duplicate");
    expect(findings[0]?.file).toBe("b-second.md");
    expect(findings[0]?.detail).toContain("a-first.md");
  } finally {
    cleanup();
  }
});

test("meditate: a principle without a directive is non-actionable", () => {
  const { cwd: fresh, cleanup } = meditateFixture({
    "a-vague.md": "# Session retro — sess_alpha\n\n## Principles\n- Keep the tests green (sessions: sess_alpha, sess_beta).\n",
  });
  try {
    const findings = meditateRetros(fresh);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.issue).toBe("non-actionable");
    expect(findings[0]?.detail).toContain("no directive");
  } finally {
    cleanup();
  }
});

test("meditate: an encodable lesson is structural debt — encode it, skip the brain note", () => {
  const { cwd: fresh, cleanup } = meditateFixture({
    "a-structural.md": "# Session retro — sess_alpha\n\n## Principles\n- Prefer a lint rule for null guards (sessions: sess_alpha, sess_beta).\n",
  });
  try {
    const findings = meditateRetros(fresh);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.issue).toBe("structural");
    expect(findings[0]?.detail).toContain("lint");
  } finally {
    cleanup();
  }
});

test("meditate: a workspace with no retros dir has no debt", () => {
  const fresh = mkdtempSync(join(tmpdir(), "shepherd-meditate-empty-"));
  try {
    seedSession("sess_alpha", fresh);
    expect(existsSync(retrosDir(fresh))).toBe(false);
    expect(meditateRetros(fresh)).toEqual([]);
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
});

// ── promoted principles reach coding sessions (B1, learning loop other side) ──

test("promoted principles: a principle passing every rule is injected", () => {
  const { cwd: fresh, cleanup } = meditateFixture({
    "2026-12-20T00-00-00.000Z-sess_beta.md": [
      "# Session retro — sess_beta",
      "",
      "## Principles",
      "- Run the full suite before declaring done (sessions: sess_alpha, sess_beta).",
    ].join("\n"),
  });
  try {
    expect(loadPromotedPrinciples(fresh)).toBe(
      "- Run the full suite before declaring done (sessions: sess_alpha, sess_beta).",
    );
  } finally {
    cleanup();
  }
});

test("promoted principles: unevidenced, non-actionable, and structural lessons are never injected", () => {
  const { cwd: fresh, cleanup } = meditateFixture({
    "a-mixed.md": [
      "# Session retro — sess_alpha",
      "",
      "## Principles",
      "- Verify side effects, not just pixels (sessions: sess_alpha).", // 1 known session id — unevidenced
      "- Keep the tests green (sessions: sess_alpha, sess_beta).", // no directive — non-actionable
      "- Prefer a lint rule for null guards (sessions: sess_alpha, sess_beta).", // encodable — structural
    ].join("\n"),
  });
  try {
    expect(loadPromotedPrinciples(fresh)).toBe("");
  } finally {
    cleanup();
  }
});

test("promoted principles: a duplicate lesson is injected once — the newest recording wins", () => {
  const principle = "- Run the full suite before declaring done (sessions: sess_alpha, sess_beta).";
  const { cwd: fresh, cleanup } = meditateFixture({
    "2026-12-19T00-00-00.000Z-sess_alpha.md": `# Session retro — sess_alpha\n\n## Principles\n${principle}\n`,
    // Same lesson recorded again, lowercased — normalization catches it.
    "2026-12-20T00-00-00.000Z-sess_beta.md": `# Session retro — sess_beta\n\n## Principles\n${principle.toLowerCase()}\n`,
  });
  try {
    const out = loadPromotedPrinciples(fresh);
    // Newest-first iteration: the 2026-12-20 recording is the one injected.
    expect(out).toBe(`- ${principle.toLowerCase().replace(/^- /, "")}`);
    expect(out.split("\n")).toHaveLength(1);
  } finally {
    cleanup();
  }
});

test("promoted principles: the cap truncates with an omission note", () => {
  const { cwd: fresh, cleanup } = meditateFixture({
    "a-cap.md": [
      "# Session retro — sess_alpha",
      "",
      "## Principles",
      "- Run the full suite before declaring done (sessions: sess_alpha, sess_beta).",
      "- Verify side effects, not just pixels (sessions: sess_alpha, sess_beta).",
      "- Record the exit code before any fix attempt (sessions: sess_alpha, sess_beta).",
    ].join("\n"),
  });
  try {
    const firstLine = "- Run the full suite before declaring done (sessions: sess_alpha, sess_beta).";
    // Cap at exactly the first line: it fits, the other two are omitted with a note.
    const out = loadPromotedPrinciples(fresh, firstLine.length);
    expect(out).toContain(firstLine);
    expect(out).toContain("2 principles omitted");
    expect(out).toContain(`cap ${firstLine.length} chars`);
    expect(out).not.toContain("Verify side effects");
  } finally {
    cleanup();
  }
});

test("promoted principles: no retros directory yields nothing", () => {
  const fresh = mkdtempSync(join(tmpdir(), "shepherd-promoted-empty-"));
  try {
    seedSession("sess_alpha", fresh);
    expect(existsSync(retrosDir(fresh))).toBe(false);
    expect(loadPromotedPrinciples(fresh)).toBe("");
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
});

test("promoted principles: malformed retro state never throws — it yields nothing", () => {
  // .shepherd/retros is a regular file, not a directory: readdirSync throws ENOTDIR.
  const asFile = mkdtempSync(join(tmpdir(), "shepherd-promoted-file-"));
  try {
    mkdirSync(join(asFile, ".shepherd"), { recursive: true });
    writeFileSync(join(asFile, ".shepherd", "retros"), "not a directory");
    expect(loadPromotedPrinciples(asFile)).toBe("");
  } finally {
    rmSync(asFile, { recursive: true, force: true });
  }
  // Junk content in a real retros dir parses to no principles at all.
  const junk = mkdtempSync(join(tmpdir(), "shepherd-promoted-junk-"));
  try {
    seedSession("sess_alpha", junk);
    mkdirSync(retrosDir(junk), { recursive: true });
    writeFileSync(join(retrosDir(junk), "a-junk.md"), "\u0000\u0001\u0002 binary garbage", "utf8");
    expect(loadPromotedPrinciples(junk)).toBe("");
  } finally {
    rmSync(junk, { recursive: true, force: true });
  }
});

// ── apply-proposals: closure of the skill-proposal loop (B2) ────────────

const proposalRetro = (header: string, name: string, edit: string, evidence: string): string =>
  [
    `# Session retro — ${header}`,
    "",
    "## Skill proposals",
    `### ${name}`,
    `edit: ${edit}`,
    `evidence: ${evidence}`,
  ].join("\n");

test("apply-proposals: a structured proposal is appended to the workspace skill store", () => {
  const { cwd: fresh, cleanup } = meditateFixture({
    "2026-12-20T00-00-00.000Z-sess_alpha.md": proposalRetro(
      "sess_alpha",
      "Review Checklist",
      "Always run the pressure evals before declaring a builtin changed.",
      "session sess_alpha hit the review-shadowing trap twice",
    ),
  });
  try {
    const result = applySkillProposals(fresh);
    expect(result.rejected).toHaveLength(0);
    expect(result.applied).toHaveLength(1);
    const p = result.applied[0];
    expect(p?.name).toBe("review-checklist"); // sanitized from "Review Checklist"
    expect(p?.edit).toBe("Always run the pressure evals before declaring a builtin changed.");
    const skillFile = join(fresh, ".shepherd", "skills", "review-checklist.md");
    expect(existsSync(skillFile)).toBe(true);
    const content = readFileSync(skillFile, "utf8");
    // New file carries frontmatter so the catalog reads as guidance, not provenance.
    expect(content).toContain("name: review-checklist");
    expect(content).toContain("description: Always run the pressure evals before declaring a builtin changed.");
    // Provenance: which retro, which evidence.
    expect(content).toContain("from retro 2026-12-20T00-00-00.000Z-sess_alpha.md");
    expect(content).toContain("evidence: session sess_alpha hit the review-shadowing trap twice");
    expect(content).toContain("Always run the pressure evals before declaring a builtin changed.");
  } finally {
    cleanup();
  }
});

test("apply-proposals: a multi-line edit keeps its continuation lines", () => {
  const { cwd: fresh, cleanup } = meditateFixture({
    "a-multiline.md": [
      "# Session retro — sess_alpha",
      "",
      "## Skill proposals",
      "### wrap-test",
      "edit: First line of the edit.",
      "Second line continues the edit.",
      "evidence: sess_alpha failed twice.",
    ].join("\n"),
  });
  try {
    const result = applySkillProposals(fresh);
    expect(result.applied).toHaveLength(1);
    expect(result.applied[0]?.edit).toBe("First line of the edit.\nSecond line continues the edit.");
  } finally {
    cleanup();
  }
});

test("apply-proposals: no-evidence, empty-edit, and invalid-name proposals are rejected; nothing is written", () => {
  const { cwd: fresh, cleanup } = meditateFixture({
    "a-bad.md": [
      "# Session retro — sess_alpha",
      "",
      "## Skill proposals",
      "### no-evidence",
      "edit: Do the thing.",
      "### empty-edit",
      "edit:",
      "evidence: sess_alpha failed.",
      "### !!!",
      "edit: Do the thing.",
      "evidence: sess_alpha failed.",
    ].join("\n"),
  });
  try {
    const result = applySkillProposals(fresh);
    expect(result.applied).toHaveLength(0);
    expect(result.rejected).toHaveLength(3);
    const reasons = result.rejected.map((r) => r.reason);
    expect(reasons.some((r) => r.includes("no evidence"))).toBe(true);
    expect(reasons.some((r) => r.includes("empty edit"))).toBe(true);
    expect(reasons.some((r) => r.includes("invalid skill name"))).toBe(true);
    // Fail closed: rejected proposals never reach the skill store.
    expect(existsSync(join(fresh, ".shepherd", "skills"))).toBe(false);
  } finally {
    cleanup();
  }
});

test("apply-proposals: the same edit in two retros applies once — the newest recording wins", () => {
  const edit = "Always run the full suite before declaring done.";
  const { cwd: fresh, cleanup } = meditateFixture({
    "2026-12-19T00-00-00.000Z-sess_alpha.md": `# Session retro — sess_alpha\n\n## Skill proposals\n### suite-guard\nedit: ${edit}\nevidence: sess_alpha failed twice.\n`,
    "2026-12-20T00-00-00.000Z-sess_beta.md": `# Session retro — sess_beta\n\n## Skill proposals\n### suite-guard\nedit: ${edit}\nevidence: sess_beta failed twice.\n`,
  });
  try {
    const result = applySkillProposals(fresh);
    expect(result.applied).toHaveLength(1);
    // Newest-first iteration: the 2026-12-20 recording (and its evidence) is the one applied.
    expect(result.applied[0]?.file).toBe("2026-12-20T00-00-00.000Z-sess_beta.md");
    expect(readFileSync(join(fresh, ".shepherd", "skills", "suite-guard.md"), "utf8")).toContain("sess_beta failed twice");
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]?.reason).toContain("duplicate");
    expect(result.rejected[0]?.reason).toContain("2026-12-20T00-00-00.000Z-sess_beta.md");
  } finally {
    cleanup();
  }
});

test("apply-proposals: the same edit for two different skills applies twice — dedupe is per skill", () => {
  const edit = "Record the exit code before any fix attempt.";
  const { cwd: fresh, cleanup } = meditateFixture({
    "a-two-skills.md": [
      "# Session retro — sess_alpha",
      "",
      "## Skill proposals",
      "### skill-one",
      `edit: ${edit}`,
      "evidence: sess_alpha failed.",
      "### skill-two",
      `edit: ${edit}`,
      "evidence: sess_alpha failed.",
    ].join("\n"),
  });
  try {
    const result = applySkillProposals(fresh);
    expect(result.applied.map((p) => p.name)).toEqual(["skill-one", "skill-two"]);
    expect(result.rejected).toHaveLength(0);
  } finally {
    cleanup();
  }
});

test("apply-proposals: an edit already recorded in the skill file is skipped across runs", () => {
  const edit = "Always run the full suite before declaring done.";
  const { cwd: fresh, cleanup } = meditateFixture({
    "2026-12-20T00-00-00.000Z-sess_beta.md": `# Session retro — sess_beta\n\n## Skill proposals\n### suite-guard\nedit: ${edit}\nevidence: sess_beta failed twice.\n`,
  });
  try {
    // A previous run already applied this edit to the skill file.
    mkdirSync(join(fresh, ".shepherd", "skills"), { recursive: true });
    writeFileSync(
      join(fresh, ".shepherd", "skills", "suite-guard.md"),
      `---\nname: suite-guard\ndescription: suite guard\n---\n\n## Proposed edit — applied 2026-12-19T00-00-00.000Z\n\nfrom retro old.md — evidence: sess_alpha failed twice.\n\n${edit}\n`,
    );
    const result = applySkillProposals(fresh);
    expect(result.applied).toHaveLength(0);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]?.reason).toContain("already recorded");
    // The file is untouched — no duplicate block appended.
    const content = readFileSync(join(fresh, ".shepherd", "skills", "suite-guard.md"), "utf8");
    expect(content.match(/## Proposed edit/g)).toHaveLength(1);
  } finally {
    cleanup();
  }
});

test("apply-proposals: freeform proposals are surfaced as debt, never guessed", () => {
  const { cwd: fresh, cleanup } = meditateFixture({
    "a-freeform.md": "# Session retro — sess_alpha\n\n## Skill proposals\nAdd a typecheck gate stage so config errors surface before tests run.\n",
  });
  try {
    const result = applySkillProposals(fresh);
    expect(result.applied).toHaveLength(0);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]?.proposal.name).toBe("(freeform)");
    expect(result.rejected[0]?.reason).toContain("freeform");
  } finally {
    cleanup();
  }
});

test("apply-proposals: 'none' and a missing retros dir yield nothing", () => {
  const { cwd: fresh, cleanup } = meditateFixture({
    "a-none.md": "# Session retro — sess_alpha\n\n## Skill proposals\nnone\n",
  });
  try {
    const result = applySkillProposals(fresh);
    expect(result.applied).toHaveLength(0);
    expect(result.rejected).toHaveLength(0);
  } finally {
    cleanup();
  }
  const empty = mkdtempSync(join(tmpdir(), "shepherd-apply-empty-"));
  try {
    const result = applySkillProposals(empty);
    expect(result.applied).toHaveLength(0);
    expect(result.rejected).toHaveLength(0);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

// ── prune: meditate's closure — act on the debt (B3) ────────────────────

test("prune: debt principles are deleted; clean principles of the same retro survive", () => {
  const { cwd: fresh, cleanup } = meditateFixture({
    "a-debt.md": [
      "# Session retro — sess_alpha",
      "",
      "## Principles",
      "- Run the full suite before declaring done (sessions: sess_alpha, sess_beta).",
      "- Trust the instincts (sessions: sess_alpha).",
      "- The suite was green (sessions: sess_alpha, sess_beta).",
    ].join("\n"),
  });
  try {
    const result = pruneMeditateDebt(fresh);
    expect(result.clean).toBe(false);
    expect(result.outcomes.map((o) => o.issue)).toEqual(["unevidenced", "non-actionable"]);
    expect(result.outcomes.every((o) => !o.routed)).toBe(true);
    const content = readFileSync(join(fresh, ".shepherd", "retros", "a-debt.md"), "utf8");
    // Surgical: the clean lesson stays in the brain note; the debt lines are gone.
    expect(content).toContain("Run the full suite before declaring done");
    expect(content).not.toContain("Trust the instincts");
    expect(content).not.toContain("The suite was green");
    expect(content).toContain("## Principles");
  } finally {
    cleanup();
  }
});

test("prune: a structural principle is routed to the retro's Environment fixes section", () => {
  const { cwd: fresh, cleanup } = meditateFixture({
    "a-route.md": [
      "# Session retro — sess_alpha",
      "",
      "## Environment fixes",
      "Add a typecheck gate stage.",
      "",
      "## Principles",
      "- Prefer a lint rule for null guards (sessions: sess_alpha, sess_beta).",
      "- Run the full suite before declaring done (sessions: sess_alpha, sess_beta).",
    ].join("\n"),
  });
  try {
    const result = pruneMeditateDebt(fresh);
    expect(result.clean).toBe(false);
    expect(result.outcomes).toHaveLength(1);
    expect(result.outcomes[0]?.issue).toBe("structural");
    expect(result.outcomes[0]?.routed).toBe(true);
    const content = readFileSync(join(fresh, ".shepherd", "retros", "a-route.md"), "utf8");
    // Routed out of the brain note into Environment fixes — moved, not copied.
    expect(content.match(/Prefer a lint rule/g)).toHaveLength(1);
    expect(content.indexOf("Prefer a lint rule")).toBeGreaterThan(content.indexOf("## Environment fixes"));
    // The clean principle stays in the brain note.
    expect(content).toContain("Run the full suite before declaring done");
  } finally {
    cleanup();
  }
});

test("prune: routing falls back before ## Principles when the retro has no Environment fixes section", () => {
  const { cwd: fresh, cleanup } = meditateFixture({
    "a-noenv.md": "# Session retro — sess_alpha\n\n## Principles\n- Prefer a lint rule for null guards (sessions: sess_alpha, sess_beta).\n",
  });
  try {
    const result = pruneMeditateDebt(fresh);
    expect(result.outcomes).toHaveLength(1);
    expect(result.outcomes[0]?.routed).toBe(true);
    const content = readFileSync(join(fresh, ".shepherd", "retros", "a-noenv.md"), "utf8");
    expect(content).toContain("## Environment fixes");
    // Section order survives: the routed section lands before the brain note.
    expect(content.indexOf("Prefer a lint rule")).toBeLessThan(content.indexOf("## Principles"));
  } finally {
    cleanup();
  }
});

test("prune: the duplicate copy is deleted; the first recording survives", () => {
  const principle = "- Run the full suite before declaring done (sessions: sess_alpha, sess_beta).";
  const { cwd: fresh, cleanup } = meditateFixture({
    "a-first.md": `# Session retro — sess_alpha\n\n## Principles\n${principle}\n`,
    "b-second.md": `# Session retro — sess_beta\n\n## Principles\n${principle}\n`,
  });
  try {
    const result = pruneMeditateDebt(fresh);
    expect(result.outcomes).toHaveLength(1);
    expect(result.outcomes[0]?.issue).toBe("duplicate");
    expect(result.outcomes[0]?.file).toBe("b-second.md");
    const first = readFileSync(join(fresh, ".shepherd", "retros", "a-first.md"), "utf8");
    const second = readFileSync(join(fresh, ".shepherd", "retros", "b-second.md"), "utf8");
    // The lesson survives in its first recording; the copy is debt.
    expect(first).toContain(principle);
    expect(second).not.toContain(principle);
  } finally {
    cleanup();
  }
});

test("prune is line-exact: a repeated bullet in one retro prunes only the flagged occurrence", () => {
  const principle = "- Run the full suite before declaring done (sessions: sess_alpha, sess_beta).";
  const { cwd: fresh, cleanup } = meditateFixture({
    "a-twice.md": `# Session retro — sess_alpha\n\n## Principles\n${principle}\n${principle}\n`,
  });
  try {
    const result = pruneMeditateDebt(fresh);
    expect(result.outcomes).toHaveLength(1);
    expect(result.outcomes[0]?.issue).toBe("duplicate");
    expect(result.outcomes[0]?.file).toBe("a-twice.md");
    const content = readFileSync(join(fresh, ".shepherd", "retros", "a-twice.md"), "utf8");
    // The first occurrence was fully checked and is clean; the repeat is the debt.
    expect(content.match(/Run the full suite/g)).toHaveLength(1);
  } finally {
    cleanup();
  }
});

test("prune: clean retros are untouched", () => {
  const file = "# Session retro — sess_alpha\n\n## Principles\n- Run the full suite before declaring done (sessions: sess_alpha, sess_beta).\n";
  const { cwd: fresh, cleanup } = meditateFixture({ "a-clean.md": file });
  try {
    const result = pruneMeditateDebt(fresh);
    expect(result.clean).toBe(true);
    expect(result.outcomes).toEqual([]);
    expect(readFileSync(join(fresh, ".shepherd", "retros", "a-clean.md"), "utf8")).toBe(file);
  } finally {
    cleanup();
  }
});

test("prune: a workspace with no retros dir has nothing to prune", () => {
  const fresh = mkdtempSync(join(tmpdir(), "shepherd-prune-empty-"));
  try {
    const result = pruneMeditateDebt(fresh);
    expect(result.clean).toBe(true);
    expect(result.outcomes).toEqual([]);
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
});
