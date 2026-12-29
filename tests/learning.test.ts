/**
 * harness-learning-loop (R10) — the findings journal, telemetry mapping and
 * backfill, the deterministic report, the known-issues injection, the
 * record_finding tool, and the `shepherd learn` CLI. ALL mocks; ZERO live API
 * calls — the loop is deterministic and the CLI tests spawn the real
 * entrypoint against fixture dirs with no model behind it. Writing tests get
 * a fresh tmpdir each (the shared-root pattern in chat.test.ts would leak
 * telemetry between tests).
 */

import { afterAll, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_CONFIG_ERROR } from "../src/gates/verdict";
import {
  KNOWN_ISSUES_MAX_CHARS,
  KNOWN_ISSUES_MAX_GROUPS,
  RETRIEVED_MAX_CHARS,
  RETRIEVED_MAX_GROUPS,
  auditJournal,
  collectTelemetry,
  findingId,
  foldJournal,
  journalFile,
  knownIssuesSection,
  learningsDir,
  readJournal,
  recordFinding,
  renderReport,
  reportFile,
  resolveFinding,
  retrieveFindings,
  retrievedLessonsSection,
  sortGroups,
  telemetryFinding,
  writeReport,
  type FindingGroup,
  type FindingKind,
  type JournalRead,
} from "../src/loop/learning";
import { createRecordFindingTool } from "../src/tools/recordFinding";
import {
  PROCEDURES_MAX_CHARS,
  PROCEDURES_MAX_GROUPS,
  procedureId,
  proceduresFile,
  proceduresSection,
  readProcedures,
  recordProcedure,
  retrieveProcedures,
} from "../src/loop/learning";
import { discoverProcedures } from "../src/loop/learning";
import { createRecordProcedureTool } from "../src/tools/recordProcedure";

const repoRoot = join(import.meta.dir, "..");
const tempDirs: string[] = [];

function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** Spawn the real CLI against a fixture dir — same pattern as tests/cli.test.ts. */
async function runCli(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", join(repoRoot, "src/index.ts"), ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env },
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const exitCode = await proc.exited;
  return { exitCode, stdout, stderr };
}

function evt(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

function writeSessionLog(dir: string, sessionId: string, lines: string[]): void {
  const sessDir = join(dir, ".shepherd", "sessions");
  mkdirSync(sessDir, { recursive: true });
  writeFileSync(join(sessDir, `${sessionId}.jsonl`), lines.join("\n") + "\n");
}

type RecBasis = {
  source: "telemetry" | "model" | "user";
  kind: FindingKind;
  component: string;
  summary: string;
  evidence: string;
  sessionId?: string;
  at: string;
};

/** A journal record line whose id is the content-derived id of the basis. */
function recEvent(basis: RecBasis): string {
  return JSON.stringify({ event: "record", id: findingId(basis), ...basis });
}

function writeJournal(dir: string, lines: string[]): void {
  mkdirSync(learningsDir(dir), { recursive: true });
  writeFileSync(journalFile(dir), lines.join("\n") + "\n");
}

// ── journal ─────────────────────────────────────────────────────────────

test("learning: findingId is content-derived and deterministic", () => {
  const basis = { source: "model" as const, kind: "bug" as const, component: "chat", summary: "s", evidence: "e", at: "2026-12-01T00:00:00.000Z" };
  const id = findingId(basis);
  expect(id).toMatch(/^LF-[0-9a-f]{12}$/);
  expect(findingId(basis)).toBe(id);
  expect(findingId({ ...basis, at: "2026-12-02T00:00:00.000Z" })).not.toBe(id);
  expect(findingId({ ...basis, sessionId: "sess-1" })).not.toBe(id);
  expect(findingId({ ...basis, summary: "other" })).not.toBe(id);
});

test("learning: recordFinding is idempotent on identical content", () => {
  const dir = freshDir("shepherd-learn-idem-");
  const basis = { source: "model" as const, kind: "bug" as const, component: "chat", summary: "same finding", evidence: "seen twice", at: "2026-12-01T00:00:00.000Z" };
  const first = recordFinding(dir, basis);
  expect(first.duplicate).toBe(false);
  const second = recordFinding(dir, basis);
  expect(second.duplicate).toBe(true);
  expect(second.record.id).toBe(first.record.id);
  expect(readJournal(dir).records.length).toBe(1);
  // A different timestamp is different content — a new occurrence, new id.
  const later = recordFinding(dir, { ...basis, at: "2026-12-02T00:00:00.000Z" });
  expect(later.duplicate).toBe(false);
  expect(later.record.id).not.toBe(first.record.id);
  expect(readJournal(dir).records.length).toBe(2);
});

test("learning: readJournal skips and counts malformed lines, never throws", () => {
  const dir = freshDir("shepherd-learn-tolerant-");
  const basis = { source: "model" as const, kind: "bug" as const, component: "gate", summary: "s", evidence: "e", at: "2026-12-01T00:00:00.000Z" };
  const id = findingId(basis);
  writeJournal(dir, [
    recEvent(basis),
    JSON.stringify({ event: "resolve", id, at: "2026-12-02T00:00:00.000Z", outcome: "resolved", note: "fixed" }),
    "not json at all",
    "{ truncated",
    "[1,2,3]",
    JSON.stringify({ event: "unknown-kind" }),
    JSON.stringify({ ...basis, event: "record", id: "LF-ZZZZZZZZZZZZ" }),
    JSON.stringify({ ...basis, event: "record", at: "" }),
    JSON.stringify({ event: "resolve", id, at: "2026-12-03T00:00:00.000Z", outcome: "shrug", note: "n" }),
  ]);
  const read = readJournal(dir);
  expect(read.records.length).toBe(1);
  expect(read.resolves.length).toBe(1);
  expect(read.malformed).toBe(7);
  // A missing journal reads empty — never throws.
  const dir2 = freshDir("shepherd-learn-missing-");
  expect(readJournal(dir2)).toEqual({ records: [], resolves: [], malformed: 0 });
  // An unreadable journal (a directory sits at the path) reads empty — never throws.
  const dir3 = freshDir("shepherd-learn-eisdir-");
  mkdirSync(journalFile(dir3), { recursive: true });
  expect(readJournal(dir3)).toEqual({ records: [], resolves: [], malformed: 0 });
});

test("learning: resolveFinding enforces unknown-id and already-resolved", () => {
  const dir = freshDir("shepherd-learn-resolve-");
  const a = { source: "model" as const, kind: "bug" as const, component: "chat", summary: "finding a", evidence: "e1", at: "2026-12-01T00:00:00.000Z" };
  const b = { source: "model" as const, kind: "bug" as const, component: "chat", summary: "finding b", evidence: "e2", at: "2026-12-01T00:00:00.000Z" };
  const idA = findingId(a);
  const idB = findingId(b);
  recordFinding(dir, a);
  recordFinding(dir, b);
  expect(resolveFinding(dir, "LF-000000000000", "note")).toEqual({ ok: false, error: "unknown-id" });
  const ok = resolveFinding(dir, idA, "fixed the thing");
  expect(ok.ok).toBe(true);
  if (ok.ok) {
    expect(ok.resolve.id).toBe(idA);
    expect(ok.resolve.note).toBe("fixed the thing");
    expect(ok.resolve.outcome).toBe("resolved");
  }
  expect(resolveFinding(dir, idA, "second note")).toEqual({ ok: false, error: "already-resolved" });
  const wf = resolveFinding(dir, idB, "by design", "wontfix");
  expect(wf.ok).toBe(true);
  if (wf.ok) expect(wf.resolve.outcome).toBe("wontfix");
  const read = readJournal(dir);
  expect(read.records.length).toBe(2);
  expect(read.resolves.length).toBe(2);
  expect(read.malformed).toBe(0);
});

// ── fold ─────────────────────────────────────────────────────────────────

test("learning: foldJournal groups by normalized identity, splits kind and component", () => {
  const read: JournalRead = {
    records: [
      { id: "LF-aaaaaaaaaaaa", at: "2026-12-01T00:00:00.000Z", source: "model", kind: "bug", component: "gate", summary: "Gate  Mislabels   skipped tests", evidence: "e1" },
      { id: "LF-aaaaaaaaaaaab", at: "2026-12-02T00:00:00.000Z", source: "telemetry", kind: "bug", component: "gate", summary: "gate mislabels skipped tests", evidence: "e2" },
      { id: "LF-aaaaaaaaaaaac", at: "2026-12-03T00:00:00.000Z", source: "model", kind: "bug", component: "chat", summary: "gate mislabels skipped tests", evidence: "e3" },
      { id: "LF-aaaaaaaaaaaad", at: "2026-12-04T00:00:00.000Z", source: "model", kind: "gap", component: "gate", summary: "gate mislabels skipped tests", evidence: "e4" },
    ],
    resolves: [],
    malformed: 0,
  };
  const groups = foldJournal(read);
  expect(groups.length).toBe(3);
  expect(groups.map((g) => g.occurrences.length)).toEqual([2, 1, 1]);
  // Same normalized summary splits by component and kind; sort is count, then last seen desc.
  expect(groups.map((g) => g.identity)).toEqual([
    "bug|gate|gate mislabels skipped tests",
    "gap|gate|gate mislabels skipped tests",
    "bug|chat|gate mislabels skipped tests",
  ]);
  const first = groups[0];
  expect(first?.firstSeen).toBe("2026-12-01T00:00:00.000Z");
  expect(first?.lastSeen).toBe("2026-12-02T00:00:00.000Z");
  expect(first?.summary).toBe("Gate  Mislabels   skipped tests");
});

test("learning: foldJournal derives states and the recurrence signal", () => {
  const read: JournalRead = {
    records: [
      { id: "LF-111111111111", at: "2026-12-01T00:00:00.000Z", source: "model", kind: "bug", component: "chat", summary: "closed group", evidence: "e" },
      { id: "LF-222222222222", at: "2026-12-01T00:00:00.000Z", source: "model", kind: "bug", component: "chat", summary: "recur group", evidence: "first" },
      { id: "LF-333333333333", at: "2999-01-01T00:00:00.000Z", source: "telemetry", kind: "bug", component: "chat", summary: "recur group", evidence: "again" },
      { id: "LF-444444444444", at: "2026-12-02T00:00:00.000Z", source: "user", kind: "gap", component: "docs", summary: "wontfix group", evidence: "e" },
      { id: "LF-555555555555", at: "2026-12-03T00:00:00.000Z", source: "model", kind: "shortcoming", component: "gate", summary: "open group", evidence: "e" },
      { id: "LF-666666666666", at: "2026-12-04T00:00:00.000Z", source: "model", kind: "bug", component: "chat", summary: "mixed group", evidence: "a" },
      { id: "LF-777777777777", at: "2026-12-05T00:00:00.000Z", source: "user", kind: "bug", component: "chat", summary: "mixed group", evidence: "b" },
    ],
    resolves: [
      { id: "LF-111111111111", at: "2026-12-10T00:00:00.000Z", outcome: "resolved", note: "fixed" },
      { id: "LF-222222222222", at: "2026-12-05T00:00:00.000Z", outcome: "resolved", note: "fixed" },
      { id: "LF-444444444444", at: "2026-12-10T00:00:00.000Z", outcome: "wontfix", note: "by design" },
      { id: "LF-666666666666", at: "2026-12-10T00:00:00.000Z", outcome: "resolved", note: "fixed" },
      { id: "LF-777777777777", at: "2026-12-11T00:00:00.000Z", outcome: "wontfix", note: "out of scope" },
    ],
    malformed: 0,
  };
  const groups = foldJournal(read);
  const bySummary = (summary: string): FindingGroup | undefined => groups.find((g) => g.summary === summary);
  expect(bySummary("closed group")?.state).toBe("resolved");
  expect(bySummary("closed group")?.recurring).toBe(false);
  // Resolved-then-recur: an unresolved occurrence post-dates the resolve.
  expect(bySummary("recur group")?.state).toBe("open");
  expect(bySummary("recur group")?.recurring).toBe(true);
  expect(bySummary("wontfix group")?.state).toBe("wontfix");
  expect(bySummary("open group")?.state).toBe("open");
  expect(bySummary("open group")?.recurring).toBe(false);
  // Mixed resolved + won't-fix closes as resolved, not wontfix.
  expect(bySummary("mixed group")?.state).toBe("resolved");
});

test("learning: sortGroups orders by occurrence count, then last seen, then identity", () => {
  const mk = (identity: string, occs: number, last: string): FindingGroup => ({
    identity,
    kind: "bug",
    component: "c",
    summary: "s",
    occurrences: Array.from({ length: occs }, (_, i) => ({
      id: `LF-00000000000${String(i)}`,
      at: "2026-01-01T00:00:00.000Z",
      source: "model" as const,
      kind: "bug" as const,
      component: "c",
      summary: "s",
      evidence: "e",
    })),
    resolutions: [],
    unresolved: [],
    firstSeen: "2026-01-01T00:00:00.000Z",
    lastSeen: last,
    state: "open" as const,
    recurring: false,
  });
  const sorted = sortGroups([
    mk("bug|c|s2", 1, "2026-12-02T00:00:00.000Z"),
    mk("bug|c|s1", 2, "2026-12-01T00:00:00.000Z"),
    mk("bug|c|s3", 1, "2026-12-03T00:00:00.000Z"),
    mk("bug|c|s0", 1, "2026-12-03T00:00:00.000Z"),
  ]);
  expect(sorted.map((g) => g.identity)).toEqual(["bug|c|s1", "bug|c|s0", "bug|c|s3", "bug|c|s2"]);
});

// ── telemetry ────────────────────────────────────────────────────────────

test("learning: telemetryFinding maps settled statuses through the R2 table", () => {
  // Statuses that say nothing about the harness → no finding.
  expect(telemetryFinding({ status: "completed", sessionId: "s", at: "2026-12-01T00:00:00.000Z" })).toBeNull();
  expect(telemetryFinding({ status: "completed", reason: "   ", sessionId: "s", at: "2026-12-01T00:00:00.000Z" })).toBeNull();
  expect(telemetryFinding({ status: "refused", reason: "no", sessionId: "s", at: "2026-12-01T00:00:00.000Z" })).toBeNull();
  expect(telemetryFinding({ status: "interrupted", sessionId: "s", at: "2026-12-01T00:00:00.000Z" })).toBeNull();
  expect(telemetryFinding({ status: "plan-approved", sessionId: "s", at: "2026-12-01T00:00:00.000Z" })).toBeNull();
  // completed with a settle reason → shortcoming.
  const settled = telemetryFinding({ status: "completed", reason: "budget reached", sessionId: "sess-9", at: "2026-12-01T00:00:00.000Z" });
  expect(settled?.kind).toBe("shortcoming");
  expect(settled?.component).toBe("engine");
  expect(settled?.summary).toBe("turn ended: completed with a settle reason");
  expect(settled?.evidence).toContain("session sess-9");
  expect(settled?.evidence).toContain("status completed");
  expect(settled?.evidence).toContain("reason budget reached");
  expect(settled?.evidence).toContain("at 2026-12-01T00:00:00.000Z");
  // guard-stop → shortcoming; provider-error / retries-exhausted → bug.
  const guard = telemetryFinding({ status: "guard-stop", reason: "gate failed", sessionId: "sess-9", at: "2026-12-02T00:00:00.000Z" });
  expect(guard?.kind).toBe("shortcoming");
  expect(guard?.summary).toBe("turn ended: guard-stop");
  const perr = telemetryFinding({ status: "provider-error", reason: "boom", sessionId: "sess-9", at: "2026-12-03T00:00:00.000Z" });
  expect(perr?.kind).toBe("bug");
  expect(perr?.summary).toBe("turn ended: provider-error");
  const retry = telemetryFinding({ status: "retries-exhausted", sessionId: "sess-9", at: "2026-12-04T00:00:00.000Z" });
  expect(retry?.kind).toBe("bug");
  expect(retry?.summary).toBe("turn ended: retries-exhausted");
  expect(retry?.evidence).toContain("reason none");
  // Summaries are status-stable across reason variation — recurrence groups per status.
  const perr2 = telemetryFinding({ status: "provider-error", reason: "different boom", sessionId: "sess-9", at: "2026-12-05T00:00:00.000Z" });
  expect(perr2?.summary).toBe(perr?.summary);
});

test("learning: collectTelemetry backfills, dedupes against re-runs and the live hook", () => {
  const dir = freshDir("shepherd-learn-collect-");
  writeSessionLog(dir, "sess-a", [
    evt({ type: "user.message", text: "hi" }),
    evt({ type: "turn.end", status: "provider-error", reason: "provider error (api): boom", at: "2026-12-01T00:00:00.000Z" }),
    evt({ type: "turn.end", status: "completed", reason: "settled", at: "2026-12-02T00:00:00.000Z" }),
    evt({ type: "turn.end", status: "interrupted", at: "2026-12-03T00:00:00.000Z" }),
    evt({ type: "turn.end", status: "not-a-status", at: "2026-12-04T00:00:00.000Z" }),
    evt({ type: "garbage" }),
  ]);
  writeSessionLog(dir, "sess-b", ["not json", "{ type: \"turn.end\" }"]);
  const first = collectTelemetry(dir);
  expect(first).toEqual({ scanned: 2, malformed: 3, recorded: 2, duplicates: 0 });
  const read = readJournal(dir);
  expect(read.records.length).toBe(2);
  const recA = read.records.find((r) => r.summary === "turn ended: provider-error");
  expect(recA?.source).toBe("telemetry");
  expect(recA?.kind).toBe("bug");
  expect(recA?.sessionId).toBe("sess-a");
  expect(recA?.evidence).toBe("session sess-a; status provider-error; reason provider error (api): boom; at 2026-12-01T00:00:00.000Z");
  const recB = read.records.find((r) => r.summary === "turn ended: completed with a settle reason");
  expect(recB?.kind).toBe("shortcoming");
  expect(recB?.sessionId).toBe("sess-a");
  // Re-run: everything already recorded → duplicates, no new writes.
  const second = collectTelemetry(dir);
  expect(second.recorded).toBe(0);
  expect(second.duplicates).toBe(2);
  // The live hook records the same content at the same timestamp → same id → collect dedupes.
  const dir2 = freshDir("shepherd-learn-hookdedupe-");
  const hook = { status: "guard-stop" as const, reason: "gate failed", sessionId: "sess-hook", at: "2026-12-05T00:00:00.000Z" };
  const finding = telemetryFinding(hook);
  expect(finding).not.toBeNull();
  recordFinding(dir2, {
    source: "telemetry",
    kind: finding?.kind ?? "bug",
    component: finding?.component ?? "engine",
    summary: finding?.summary ?? "",
    evidence: finding?.evidence ?? "",
    sessionId: hook.sessionId,
    at: hook.at,
  });
  writeSessionLog(dir2, "sess-hook", [evt({ type: "turn.end", status: "guard-stop", reason: "gate failed", at: hook.at })]);
  const third = collectTelemetry(dir2);
  expect(third.recorded).toBe(0);
  expect(third.duplicates).toBe(1);
  // No sessions dir → all zeros.
  const dir3 = freshDir("shepherd-learn-emptycollect-");
  expect(collectTelemetry(dir3)).toEqual({ scanned: 0, malformed: 0, recorded: 0, duplicates: 0 });
  // A regular file where the sessions dir belongs → unreadable, all zeros, never throws.
  const dir4 = freshDir("shepherd-learn-badsessions-");
  mkdirSync(join(dir4, ".shepherd"), { recursive: true });
  writeFileSync(join(dir4, ".shepherd", "sessions"), "not a dir");
  expect(collectTelemetry(dir4)).toEqual({ scanned: 0, malformed: 0, recorded: 0, duplicates: 0 });
});

// ── report ───────────────────────────────────────────────────────────────

test("learning: renderReport empty state is deterministic and writes nothing", () => {
  const dir = freshDir("shepherd-learn-emptyreport-");
  const md = renderReport(dir);
  expect(md).toContain("# Harness learnings report");
  expect(md).toContain("No findings recorded yet — the journal is empty.");
  expect(renderReport(dir)).toBe(md);
  expect(existsSync(reportFile(dir))).toBe(false);
});

test("learning: renderReport folds the journal — open groups, recurrence, resolves, summary", () => {
  const dir = freshDir("shepherd-learn-foldedreport-");
  const e1: RecBasis = { source: "model", kind: "bug", component: "chat", summary: "bash tool times out", evidence: "first sighting", at: "2026-12-01T00:00:00.000Z" };
  const e2: RecBasis = { source: "telemetry", kind: "bug", component: "chat", summary: "bash tool times out", evidence: "boom again", sessionId: "sess-x", at: "2026-12-03T00:00:00.000Z" };
  const e3: RecBasis = { source: "user", kind: "bug", component: "chat", summary: "bash tool times out", evidence: "third sighting", at: "2026-12-02T00:00:00.000Z" };
  const y: RecBasis = { source: "user", kind: "shortcoming", component: "docs", summary: "README stale", evidence: "docs lag code", at: "2026-12-04T00:00:00.000Z" };
  const z1: RecBasis = { source: "model", kind: "gap", component: "gate", summary: "no proof stage", evidence: "gate passed untested code", at: "2026-12-04T00:00:00.000Z" };
  const z2: RecBasis = { source: "model", kind: "gap", component: "gate", summary: "no proof stage", evidence: "proof stage skipped again", at: "2999-01-01T00:00:00.000Z" };
  writeJournal(dir, [
    recEvent(e1),
    recEvent(e2),
    recEvent(e3),
    recEvent(y),
    JSON.stringify({ event: "resolve", id: findingId(y), at: "2026-12-06T00:00:00.000Z", outcome: "resolved", note: "rewrote section" }),
    recEvent(z1),
    JSON.stringify({ event: "resolve", id: findingId(z1), at: "2026-12-05T00:00:00.000Z", outcome: "resolved", note: "added stage" }),
    recEvent(z2),
    "{ broken",
  ]);
  const md = renderReport(dir);
  expect(md).toContain("# Harness learnings report");
  expect(md).toContain("Folded from .shepherd/learnings/findings.jsonl — 6 records, 2 resolves, 1 malformed lines skipped.");
  expect(md).toContain("## Open findings");
  // X group: 3 occurrences → first; Z group: 2 → second.
  expect(md).toContain("### 1. bug · chat — bash tool times out");
  expect(md).toContain("- 3 occurrences · first 2026-12-01T00:00:00.000Z · last 2026-12-03T00:00:00.000Z");
  expect(md).toContain(`  - ${findingId(e1)} (model, 2026-12-01T00:00:00.000Z): first sighting`);
  expect(md).toContain(`  - ${findingId(e2)} (telemetry, session sess-x, 2026-12-03T00:00:00.000Z): boom again`);
  expect(md).toContain(`  - ${findingId(e3)} (user, 2026-12-02T00:00:00.000Z): third sighting`);
  expect(md).toContain("### 2. gap · gate — no proof stage");
  expect(md).toContain("- 2 occurrences · first 2026-12-04T00:00:00.000Z · last 2999-01-01T00:00:00.000Z");
  // Recurrence: the unresolved occurrence post-dates the resolve — the fix did not stick.
  expect(md).toContain("## Recurrence watch");
  expect(md).toContain(`- gap · gate — no proof stage — resolved 2026-12-05T00:00:00.000Z, recurred 2999-01-01T00:00:00.000Z (${findingId(z2)})`);
  expect(md).toContain("## Resolved / won't fix (recent 20)");
  expect(md).toContain(`- ${findingId(y)} · resolved · 2026-12-06T00:00:00.000Z — rewrote section`);
  expect(md).toContain(`- ${findingId(z1)} · resolved · 2026-12-05T00:00:00.000Z — added stage`);
  expect(md).toContain("## Telemetry summary");
  expect(md).toContain("- by source: telemetry 1 · model 3 · user 2");
  expect(md).toContain("- by kind: bug 3 · shortcoming 1 · gap 2");
  expect(md).toContain("## Improvement");
  expect(md).toContain("spec-first flow");
  // Deterministic: same journal → same report, and rendering writes nothing.
  expect(renderReport(dir)).toBe(md);
  expect(existsSync(reportFile(dir))).toBe(false);
});

test("learning: writeReport writes REPORT.md", () => {
  const dir = freshDir("shepherd-learn-write-");
  const empty = writeReport(dir);
  expect(empty).toContain("No findings recorded yet");
  expect(existsSync(reportFile(dir))).toBe(true);
  expect(readFileSync(reportFile(dir), "utf8")).toBe(empty);
  recordFinding(dir, { source: "model", kind: "bug", component: "chat", summary: "populated report", evidence: "e", at: "2026-12-01T00:00:00.000Z" });
  const populated = writeReport(dir);
  expect(populated).toContain("## Open findings");
  expect(populated).toContain("populated report");
  expect(readFileSync(reportFile(dir), "utf8")).toBe(populated);
});

// ── injection ────────────────────────────────────────────────────────────

test("learning: knownIssuesSection caps groups and chars, injects nothing when empty", () => {
  // Empty journal → null.
  const dir1 = freshDir("shepherd-learn-known-empty-");
  expect(knownIssuesSection(dir1)).toBeNull();
  // Resolves only → no open groups → null.
  const basis = { source: "model" as const, kind: "bug" as const, component: "chat", summary: "closed", evidence: "e", at: "2026-12-01T00:00:00.000Z" };
  recordFinding(dir1, basis);
  resolveFinding(dir1, findingId(basis), "fixed");
  expect(knownIssuesSection(dir1)).toBeNull();
  // 8 open groups → the top KNOWN_ISSUES_MAX_GROUPS, within the char budget.
  const dir2 = freshDir("shepherd-learn-known-cap-");
  for (let i = 0; i < 8; i++) {
    recordFinding(dir2, { source: "model", kind: "bug", component: `c${i}`, summary: `issue ${i}`, evidence: "e", at: "2026-12-01T00:00:00.000Z" });
  }
  const section = knownIssuesSection(dir2);
  expect(section).not.toBeNull();
  const groupLines = section?.split("\n").filter((l) => l.startsWith("- [")) ?? [];
  expect(groupLines.length).toBe(KNOWN_ISSUES_MAX_GROUPS);
  expect(section).toContain("# Known harness issues");
  expect(section).toContain("record_finding");
  expect(section?.length ?? 0).toBeLessThanOrEqual(KNOWN_ISSUES_MAX_CHARS);
  // Char budget binds before the group cap with long summaries.
  const dir3 = freshDir("shepherd-learn-known-chars-");
  for (let i = 0; i < 5; i++) {
    recordFinding(dir3, { source: "model", kind: "bug", component: "chat", summary: `${"y".repeat(277)} ${i}`, evidence: "e", at: "2026-12-01T00:00:00.000Z" });
  }
  const section3 = knownIssuesSection(dir3);
  expect(section3).not.toBeNull();
  const longLines = section3?.split("\n").filter((l) => l.startsWith("- [")) ?? [];
  expect(longLines.length).toBeLessThan(KNOWN_ISSUES_MAX_GROUPS);
  expect(section3).toContain("… more open findings");
  expect(section3?.length ?? 0).toBeLessThanOrEqual(KNOWN_ISSUES_MAX_CHARS);
  // A malformed-only journal → null, never throws.
  const dir4 = freshDir("shepherd-learn-known-malformed-");
  writeJournal(dir4, ["{ broken", "not json"]);
  expect(knownIssuesSection(dir4)).toBeNull();
});

// ── record_finding tool ──────────────────────────────────────────────────

test("learning: record_finding tool records a trimmed model-sourced finding", async () => {
  const dir = freshDir("shepherd-learn-tool-");
  const tool = createRecordFindingTool(dir, "sess-tool");
  // The strict schema flag is load-bearing: the API rejects off-schema fields only when strict.
  expect(tool.definition.strict).toBe(true);
  const good = await tool.execute({ kind: "shortcoming", component: " chat ", summary: " guard misfires ", evidence: " expected pass, saw fail " });
  expect(good.isError).toBeUndefined();
  expect(good.content).toContain("recorded finding LF-");
  const read = readJournal(dir);
  expect(read.records.length).toBe(1);
  expect(read.records[0]?.source).toBe("model");
  expect(read.records[0]?.sessionId).toBe("sess-tool");
  expect(read.records[0]?.kind).toBe("shortcoming");
  expect(read.records[0]?.component).toBe("chat");
  expect(read.records[0]?.summary).toBe("guard misfires");
  expect(read.records[0]?.evidence).toBe("expected pass, saw fail");
});

test("learning: record_finding tool rejects invalid input with isError results", async () => {
  const dir = freshDir("shepherd-learn-tool-invalid-");
  const tool = createRecordFindingTool(dir, "sess-tool");
  const badKind = await tool.execute({ kind: "nonsense", component: "chat", summary: "s", evidence: "e" });
  expect(badKind.isError).toBe(true);
  expect(badKind.content).toContain("kind must be one of");
  const missing = await tool.execute({ kind: "bug", component: "chat", summary: "s" });
  expect(missing.isError).toBe(true);
  expect(missing.content).toContain("missing required field");
  const extra = await tool.execute({ kind: "bug", component: "chat", summary: "s", evidence: "e", bogus: 1 });
  expect(extra.isError).toBe(true);
  expect(extra.content).toContain("unknown field");
  const notJson = await tool.execute("hello");
  expect(notJson.isError).toBe(true);
  expect(notJson.content).toContain("INVALID_JSON");
  const nullInput = await tool.execute(null);
  expect(nullInput.isError).toBe(true);
  const longComponent = await tool.execute({ kind: "bug", component: "c".repeat(81), summary: "s", evidence: "e" });
  expect(longComponent.isError).toBe(true);
  expect(longComponent.content).toContain("component must be a non-empty string");
  const longSummary = await tool.execute({ kind: "bug", component: "chat", summary: "s".repeat(301), evidence: "e" });
  expect(longSummary.isError).toBe(true);
  expect(longSummary.content).toContain("summary must be a non-empty string");
  const longEvidence = await tool.execute({ kind: "bug", component: "chat", summary: "s", evidence: "e".repeat(2001) });
  expect(longEvidence.isError).toBe(true);
  expect(longEvidence.content).toContain("evidence must be a non-empty string");
  const blankComponent = await tool.execute({ kind: "bug", component: "   ", summary: "s", evidence: "e" });
  expect(blankComponent.isError).toBe(true);
  // Exactly at the caps is accepted — and only that record landed.
  const atCap = await tool.execute({ kind: "gap", component: "c".repeat(80), summary: "s".repeat(300), evidence: "e".repeat(2000) });
  expect(atCap.isError).toBeUndefined();
  const read = readJournal(dir);
  expect(read.records.length).toBe(1);
  expect(read.records[0]?.kind).toBe("gap");
  expect(read.records[0]?.component.length).toBe(80);
});

test("learning: record_finding tool duplicate reports the existing id", async () => {
  const dir = freshDir("shepherd-learn-tool-dup-");
  const tool = createRecordFindingTool(dir, "sess-dup");
  const input = { kind: "bug", component: "chat", summary: "same finding", evidence: "seen twice" };
  // The tool stamps now(); identical content only dedupes at an equal
  // timestamp, so freeze the clock for both executes (bun runs files
  // sequentially — the try/finally keeps the freeze inside this test).
  setSystemTime(new Date("2026-12-01T00:00:00.000Z"));
  try {
    const first = await tool.execute(input);
    expect(first.isError).toBeUndefined();
    expect(first.content).toContain("recorded finding LF-");
    const id = first.content.match(/LF-[0-9a-f]{12}/)?.[0];
    expect(id).toBeDefined();
    const second = await tool.execute(input);
    expect(second.isError).toBeUndefined();
    expect(second.content).toContain(`already recorded as ${id}`);
    expect(readJournal(dir).records.length).toBe(1);
  } finally {
    setSystemTime();
  }
});

test("learning: record_finding description states the real dedupe scope", () => {
  const tool = createRecordFindingTool(freshDir("shepherd-learn-desc-"), "sess-desc");
  expect(tool.definition.description).toContain("appends a new occurrence");
  expect(tool.definition.description).not.toContain("idempotent");
});

// ── CLI ──────────────────────────────────────────────────────────────────

test("learning CLI: default prints the report and writes REPORT.md", async () => {
  const dir = freshDir("shepherd-learn-cli-report-");
  const empty = await runCli(["learn", "--cwd", dir]);
  expect(empty.exitCode).toBe(0);
  expect(empty.stdout).toContain("No findings recorded yet");
  expect(existsSync(reportFile(dir))).toBe(true);
  const rec = await runCli(["learn", "record", "--cwd", dir, "--kind", "bug", "--component", "chat", "--summary", "cli finding", "--evidence", "spawned cli saw it"]);
  expect(rec.exitCode).toBe(0);
  expect(rec.stdout).toContain("recorded LF-");
  const report = await runCli(["learn", "--cwd", dir]);
  expect(report.exitCode).toBe(0);
  expect(report.stdout).toContain("## Open findings");
  expect(report.stdout).toContain("cli finding");
  expect(readFileSync(reportFile(dir), "utf8")).toContain("## Open findings");
});

test("learning CLI: record validates flags, kind and caps", async () => {
  const dir = freshDir("shepherd-learn-cli-record-");
  const missing = await runCli(["learn", "record", "--cwd", dir, "--kind", "bug", "--component", "chat", "--summary", "s"]);
  expect(missing.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(missing.stderr).toContain("usage: shepherd learn record");
  const badKind = await runCli(["learn", "record", "--cwd", dir, "--kind", "nope", "--component", "chat", "--summary", "s", "--evidence", "e"]);
  expect(badKind.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(badKind.stderr).toContain("invalid kind");
  const longComponent = await runCli(["learn", "record", "--cwd", dir, "--kind", "bug", "--component", "c".repeat(81), "--summary", "s", "--evidence", "e"]);
  expect(longComponent.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(longComponent.stderr).toContain("invalid component");
  const longSummary = await runCli(["learn", "record", "--cwd", dir, "--kind", "bug", "--component", "chat", "--summary", "x".repeat(301), "--evidence", "e"]);
  expect(longSummary.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(longSummary.stderr).toContain("invalid summary");
  const valid = await runCli(["learn", "record", "--cwd", dir, "--kind", "gap", "--component", "docs", "--summary", "valid record", "--evidence", "e"]);
  expect(valid.exitCode).toBe(0);
  expect(valid.stdout).toContain("recorded LF-");
  const read = readJournal(dir);
  expect(read.records.length).toBe(1);
  expect(read.records[0]?.source).toBe("user");
  expect(read.records[0]?.kind).toBe("gap");
});

test("learning CLI: collect backfills session telemetry and is idempotent", async () => {
  const dir = freshDir("shepherd-learn-cli-collect-");
  writeSessionLog(dir, "sess-cli", [
    evt({ type: "turn.end", status: "provider-error", reason: "boom", at: "2026-12-01T00:00:00.000Z" }),
    evt({ type: "turn.end", status: "interrupted", at: "2026-12-02T00:00:00.000Z" }),
  ]);
  const first = await runCli(["learn", "collect", "--cwd", dir]);
  expect(first.exitCode).toBe(0);
  expect(first.stdout).toContain("1 new findings");
  expect(first.stdout).toContain("1 sessions scanned");
  const second = await runCli(["learn", "collect", "--cwd", dir]);
  expect(second.exitCode).toBe(0);
  expect(second.stdout).toContain("0 new findings");
  expect(second.stdout).toContain("1 already recorded");
  const read = readJournal(dir);
  expect(read.records.length).toBe(1);
  expect(read.records[0]?.kind).toBe("bug");
  expect(read.records[0]?.sessionId).toBe("sess-cli");
});

test("learning CLI: list folds open groups; resolve closes them; --all includes resolved", async () => {
  const dir = freshDir("shepherd-learn-cli-list-");
  const empty = await runCli(["learn", "list", "--cwd", dir]);
  expect(empty.exitCode).toBe(0);
  expect(empty.stdout).toContain("no open findings");
  await runCli(["learn", "record", "--cwd", dir, "--kind", "bug", "--component", "chat", "--summary", "grouped finding", "--evidence", "first"]);
  await runCli(["learn", "record", "--cwd", dir, "--kind", "bug", "--component", "chat", "--summary", "grouped finding", "--evidence", "second"]);
  const list = await runCli(["learn", "list", "--cwd", dir]);
  expect(list.exitCode).toBe(0);
  expect(list.stdout).toContain("open · bug · chat — grouped finding (2×");
  const ids = readJournal(dir).records.map((r) => r.id);
  expect(ids.length).toBe(2);
  for (const id of ids) {
    const res = await runCli(["learn", "resolve", "--cwd", dir, id, "--note", "fixed"]);
    expect(res.exitCode).toBe(0);
  }
  const after = await runCli(["learn", "list", "--cwd", dir]);
  expect(after.stdout).toContain("no open findings");
  const all = await runCli(["learn", "list", "--cwd", dir, "--all"]);
  expect(all.stdout).toContain("resolved · bug · chat — grouped finding (2×");
});

test("learning CLI: resolve enforces the lifecycle", async () => {
  const dir = freshDir("shepherd-learn-cli-resolve-");
  const unknown = await runCli(["learn", "resolve", "--cwd", dir, "LF-000000000000", "--note", "n"]);
  expect(unknown.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(unknown.stderr).toContain("unknown finding id");
  const missingNote = await runCli(["learn", "resolve", "--cwd", dir, "LF-000000000000"]);
  expect(missingNote.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(missingNote.stderr).toContain("usage: shepherd learn resolve");
  const rec = await runCli(["learn", "record", "--cwd", dir, "--kind", "bug", "--component", "chat", "--summary", "resolve target", "--evidence", "e"]);
  const id = rec.stdout.match(/LF-[0-9a-f]{12}/)?.[0];
  expect(id).toBeDefined();
  const resolved = await runCli(["learn", "resolve", "--cwd", dir, id!, "--note", "fixed it"]);
  expect(resolved.exitCode).toBe(0);
  expect(resolved.stdout).toContain(`resolved ${id} (resolved) — fixed it`);
  const again = await runCli(["learn", "resolve", "--cwd", dir, id!, "--note", "again"]);
  expect(again.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(again.stderr).toContain("already resolved");
  const rec2 = await runCli(["learn", "record", "--cwd", dir, "--kind", "gap", "--component", "docs", "--summary", "wontfix target", "--evidence", "e"]);
  const id2 = rec2.stdout.match(/LF-[0-9a-f]{12}/)?.[0];
  expect(id2).toBeDefined();
  const wf = await runCli(["learn", "resolve", "--cwd", dir, id2!, "--note", "by design", "--wontfix"]);
  expect(wf.exitCode).toBe(0);
  expect(wf.stdout).toContain("(wontfix)");
});

test("learning CLI: unknown subcommand is a usage error; help names learn", async () => {
  const dir = freshDir("shepherd-learn-cli-usage-");
  const bogus = await runCli(["learn", "bogus", "--cwd", dir]);
  expect(bogus.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(bogus.stderr).toContain("usage: shepherd learn");
  const help = await runCli(["help"]);
  expect(help.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(help.stderr).toContain("shepherd learn");
  expect(help.stderr).toContain("(record_finding), and manual records");
});

// ── retrieval ───────────────────────────────────────────────────────────

test("learning: retrieveFindings ranks overlap, scores evidence and notes, never throws", () => {
  const dir = freshDir("shepherd-learn-retrieve-rank-");
  const glob = { source: "model" as const, kind: "bug" as const, component: "glob", summary: "glob dot-prefix patterns skipped directories", evidence: "dogfood run missed hidden dirs", at: "2026-12-20T00:00:00.000Z" };
  const gate = { source: "model" as const, kind: "shortcoming" as const, component: "gate", summary: "gate mislabels skipped tests", evidence: "seen in run X", at: "2026-12-19T00:00:00.000Z" };
  recordFinding(dir, glob);
  recordFinding(dir, gate);
  // glob scores 4 (glob, patterns, skipped, directories), gate scores 1 (skipped).
  const hits = retrieveFindings(dir, "glob patterns skipped directories");
  expect(hits).toHaveLength(2);
  expect(hits[0]?.group.component).toBe("glob");
  expect(hits[0]?.score).toBe(4);
  expect(hits[1]?.group.component).toBe("gate");
  expect(hits[1]?.score).toBe(1);
  // Stopwords carry no signal: an all-stopword query retrieves nothing.
  expect(retrieveFindings(dir, "the and for with")).toEqual([]);
  // Empty query, missing journal, malformed-only journal → [] without throwing.
  expect(retrieveFindings(dir, "")).toEqual([]);
  const emptyDir = freshDir("shepherd-learn-retrieve-empty-");
  expect(retrieveFindings(emptyDir, "glob patterns")).toEqual([]);
  const brokenDir = freshDir("shepherd-learn-retrieve-broken-");
  writeJournal(brokenDir, ["{ broken", "not json"]);
  expect(retrieveFindings(brokenDir, "anything here")).toEqual([]);
  // Evidence and resolve notes are scored alongside component and summary.
  const notesDir = freshDir("shepherd-learn-retrieve-notes-");
  const basis = { source: "model" as const, kind: "bug" as const, component: "chat", summary: "turn timeout miscounts waiting", evidence: "idle turns counted as work", at: "2026-12-01T00:00:00.000Z" };
  recordFinding(notesDir, basis);
  resolveFinding(notesDir, findingId(basis), "waits now excluded from the timeout budget");
  // waiting = summary-only; excluded + budget = note-only → score 3.
  expect(retrieveFindings(notesDir, "waiting excluded budget")[0]?.score).toBe(3);
  // idle + turns = evidence-only → score 2.
  expect(retrieveFindings(notesDir, "idle turns")[0]?.score).toBe(2);
});

test("learning: retrieveFindings caps at RETRIEVED_MAX_GROUPS, ties break by lastSeen then identity", () => {
  const dir = freshDir("shepherd-learn-retrieve-cap-");
  for (let i = 0; i < 5; i++) {
    recordFinding(dir, { source: "model" as const, kind: "bug" as const, component: `comp${i}`, summary: `retrieval issue ${i}`, evidence: "e", at: "2026-12-01T00:00:00.000Z" });
  }
  recordFinding(dir, { source: "model" as const, kind: "bug" as const, component: "recent", summary: "retrieval issue newer", evidence: "e", at: "2026-12-05T00:00:00.000Z" });
  // All six share the token "retrieval" (score 1): newest lastSeen ranks first,
  // equal lastSeen breaks by identity ascending, and the cap holds at 3.
  const hits = retrieveFindings(dir, "retrieval");
  expect(hits).toHaveLength(RETRIEVED_MAX_GROUPS);
  expect(hits.every((h) => h.score === 1)).toBe(true);
  expect(hits.map((h) => h.group.component)).toEqual(["recent", "comp0", "comp1"]);
});

test("learning: retrievedLessonsSection renders tags and notes, skips known-issues identities", () => {
  const basis = { source: "model" as const, kind: "bug" as const, component: "gate", summary: "gate mislabels skipped tests", evidence: "seen in run X", at: "2026-12-01T00:00:00.000Z" };
  // Resolved finding matching the query → header, state tag, resolve note.
  const dir1 = freshDir("shepherd-learn-section-resolved-");
  recordFinding(dir1, basis);
  resolveFinding(dir1, findingId(basis), "fixed by the label patch");
  const section = retrievedLessonsSection(dir1, "gate mislabels skipped tests");
  expect(section).not.toBeNull();
  expect(section).toContain("# Lessons from past runs (retrieved for this task)");
  expect(section).toContain("[resolved · bug · gate]");
  expect(section).toContain("gate mislabels skipped tests");
  expect(section).toContain("fixed by the label patch");
  expect((section ?? "").length).toBeLessThanOrEqual(RETRIEVED_MAX_CHARS);
  // The same finding while OPEN is carried by the static injection → skipped → null.
  const dir2 = freshDir("shepherd-learn-section-open-");
  recordFinding(dir2, basis);
  expect(retrievedLessonsSection(dir2, "gate mislabels skipped tests")).toBeNull();
  // An open group OUTSIDE the top KNOWN_ISSUES_MAX_GROUPS is not covered → rendered.
  const dir3 = freshDir("shepherd-learn-section-rank-");
  for (let i = 0; i < KNOWN_ISSUES_MAX_GROUPS; i++) {
    recordFinding(dir3, { source: "model" as const, kind: "bug" as const, component: `filler${i}`, summary: `filler issue ${i}`, evidence: "e", at: "2026-12-02T00:00:00.000Z" });
  }
  recordFinding(dir3, basis); // older lastSeen → sixth open group, outside the top five
  const section3 = retrievedLessonsSection(dir3, "gate mislabels skipped tests");
  expect(section3).not.toBeNull();
  expect(section3).toContain("[open · bug · gate]");
  // Char budget binds: long notes truncate with the tail line, total stays within budget.
  const dir4 = freshDir("shepherd-learn-section-chars-");
  for (let i = 0; i < 3; i++) {
    const b = { source: "model" as const, kind: "bug" as const, component: "chat", summary: `retrieval issue ${i}`, evidence: "e", at: "2026-12-01T00:00:00.000Z" };
    recordFinding(dir4, b);
    resolveFinding(dir4, findingId(b), "x".repeat(200));
  }
  const section4 = retrievedLessonsSection(dir4, "retrieval");
  expect(section4).not.toBeNull();
  const lines4 = section4?.split("\n").filter((l) => l.startsWith("- [")) ?? [];
  expect(lines4.length).toBeLessThan(RETRIEVED_MAX_GROUPS);
  expect(section4).toContain("… more relevant findings");
  expect((section4 ?? "").length).toBeLessThanOrEqual(RETRIEVED_MAX_CHARS);
  // Empty query, missing journal, malformed-only journal → null, never throws.
  expect(retrievedLessonsSection(dir1, "")).toBeNull();
  const emptyDir = freshDir("shepherd-learn-section-empty-");
  expect(retrievedLessonsSection(emptyDir, "gate tests")).toBeNull();
  const brokenDir = freshDir("shepherd-learn-section-broken-");
  writeJournal(brokenDir, ["{ broken"]);
  expect(retrievedLessonsSection(brokenDir, "gate tests")).toBeNull();
});

test("learning CLI: search ranks matches, reports misses, validates the query", async () => {
  const dir = freshDir("shepherd-learn-cli-search-");
  const basis = { source: "model" as const, kind: "bug" as const, component: "glob", summary: "glob dot-prefix patterns skipped directories", evidence: "dogfood run", at: "2026-12-20T00:00:00.000Z" };
  recordFinding(dir, basis);
  resolveFinding(dir, findingId(basis), "fixed by glob-dot-prefix");
  const hit = await runCli(["learn", "search", "glob patterns skipped", "--cwd", dir]);
  expect(hit.exitCode).toBe(0);
  expect(hit.stdout).toContain("glob dot-prefix patterns skipped directories");
  expect(hit.stdout).toContain("resolved · bug · glob");
  expect(hit.stdout).toContain("fixed by glob-dot-prefix");
  const miss = await runCli(["learn", "search", "quantum chromodynamics", "--cwd", dir]);
  expect(miss.exitCode).toBe(0);
  expect(miss.stdout).toContain("no findings match");
  const noQuery = await runCli(["learn", "search", "--cwd", dir]);
  expect(noQuery.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(noQuery.stderr).toContain("usage: shepherd learn search");
});

// ── procedural-memory (R7) ──────────────────────────────────────────────
// The procedures journal: content-derived ids, append + same-timestamp
// duplicate, tolerant read, token-overlap retrieval, the per-turn section,
// the record_procedure tool, and the `shepherd learn procedure` CLI. Fresh
// tmpdirs throughout; the CLI tests spawn the real entrypoint. No model calls.

/** Write a procedures.jsonl fixture (one JSON record per line). */
function writeProcedures(dir: string, lines: string[]): void {
  mkdirSync(learningsDir(dir), { recursive: true });
  writeFileSync(proceduresFile(dir), `${lines.join("\n")}\n`);
}

test("procedural: procedureId is content-derived and deterministic", () => {
  const input = { source: "model" as const, task: "fix the gate", approach: "re-gate after merge", at: "2026-12-01T00:00:00.000Z" };
  const id = procedureId(input);
  expect(id).toMatch(/^PR-[0-9a-f]{12}$/);
  expect(procedureId(input)).toBe(id);
  // A different timestamp, task, approach, source or session yields a different id.
  expect(procedureId({ ...input, at: "2026-12-02T00:00:00.000Z" })).not.toBe(id);
  expect(procedureId({ ...input, task: "fix the tests" })).not.toBe(id);
  expect(procedureId({ ...input, approach: "re-gate after push" })).not.toBe(id);
  expect(procedureId({ ...input, source: "user" })).not.toBe(id);
  expect(procedureId({ ...input, sessionId: "sess-a" })).not.toBe(id);
});

test("procedural: recordProcedure appends and reports same-timestamp duplicates", () => {
  // Fresh dir with NO .shepherd — the record must create the journal directory.
  const dir = freshDir("shepherd-proc-record-");
  const input = { source: "user" as const, task: "fix the gate", approach: "re-gate after merge", at: "2026-12-01T00:00:00.000Z" };
  const first = recordProcedure(dir, input);
  expect(first.duplicate).toBe(false);
  expect(first.record.id).toMatch(/^PR-[0-9a-f]{12}$/);
  expect(readProcedures(dir).procedures).toHaveLength(1);
  // Identical content at the same timestamp reports the existing record.
  const again = recordProcedure(dir, input);
  expect(again.duplicate).toBe(true);
  expect(again.record.id).toBe(first.record.id);
  expect(readProcedures(dir).procedures).toHaveLength(1);
  // A different timestamp appends a new record.
  const later = recordProcedure(dir, { ...input, at: "2026-12-02T00:00:00.000Z" });
  expect(later.duplicate).toBe(false);
  expect(readProcedures(dir).procedures).toHaveLength(2);
});

test("procedural: recordProcedure carries session provenance into the id", () => {
  const dir = freshDir("shepherd-proc-session-");
  const input = { source: "model" as const, task: "ship the docs", approach: "commit then push", sessionId: "sess-proc", at: "2026-12-01T00:00:00.000Z" };
  const rec = recordProcedure(dir, input);
  expect(rec.record.sessionId).toBe("sess-proc");
  // The id covers the session, so the same content without one differs.
  expect(rec.record.id).toBe(procedureId(input));
  const noSession = recordProcedure(dir, { ...input, sessionId: undefined });
  expect(noSession.record.id).not.toBe(rec.record.id);
  expect(readProcedures(dir).procedures).toHaveLength(2);
});

test("procedural: readProcedures returns valid records and counts malformed lines", () => {
  const dir = freshDir("shepherd-proc-read-");
  const valid1 = { source: "model" as const, task: "fix the gate", approach: "re-gate after merge", at: "2026-12-01T00:00:00.000Z" };
  const valid2 = { source: "user" as const, task: "ship the docs", approach: "commit then push", sessionId: "sess-x", at: "2026-12-02T00:00:00.000Z" };
  const lines = [
    JSON.stringify({ id: procedureId(valid1), ...valid1 }),
    "",
    "{ broken",
    JSON.stringify([1, 2]),
    "null",
    JSON.stringify({ id: "PR-XYZ", at: "2026-12-01T00:00:00.000Z", source: "model", task: "t", approach: "a" }),
    JSON.stringify({ id: "PR-aaaaaaaaaaaa", at: "2026-12-01T00:00:00.000Z", source: "robot", task: "t", approach: "a" }),
    JSON.stringify({ id: "PR-bbbbbbbbbbbb", at: "2026-12-01T00:00:00.000Z", source: "model", task: "", approach: "a" }),
    JSON.stringify({ id: "PR-cccccccccccc", at: "2026-12-01T00:00:00.000Z", source: "model", task: "t", approach: "" }),
    JSON.stringify({ id: procedureId(valid2), ...valid2 }),
  ];
  writeProcedures(dir, lines);
  const read = readProcedures(dir);
  expect(read.procedures).toHaveLength(2);
  expect(read.malformed).toBe(7);
  expect(read.procedures[0]?.id).toBe(procedureId(valid1));
  expect(read.procedures[1]?.sessionId).toBe("sess-x");
});

test("procedural: readProcedures treats an unreadable journal as empty, never throws", () => {
  const dir = freshDir("shepherd-proc-unreadable-");
  mkdirSync(learningsDir(dir), { recursive: true });
  // A directory where the journal file should be — readFileSync throws EISDIR.
  mkdirSync(proceduresFile(dir));
  const read = readProcedures(dir);
  expect(read.procedures).toEqual([]);
  expect(read.malformed).toBe(0);
  // A missing journal directory is also empty.
  const missing = freshDir("shepherd-proc-missing-");
  expect(readProcedures(missing).procedures).toEqual([]);
});

test("procedural: retrieveProcedures ranks token overlap against the task text", () => {
  const dir = freshDir("shepherd-proc-retrieve-");
  const match = { source: "model" as const, task: "gate tests skipped", approach: "re-gate after merge", at: "2026-12-01T00:00:00.000Z" };
  const miss = { source: "model" as const, task: "quantum chromodynamics lattice gauge", approach: "lattice QCD solver", at: "2026-12-02T00:00:00.000Z" };
  writeProcedures(dir, [JSON.stringify({ id: procedureId(match), ...match }), JSON.stringify({ id: procedureId(miss), ...miss })]);
  const hits = retrieveProcedures(dir, "gate tests skipped");
  expect(hits).toHaveLength(1);
  expect(hits[0]?.score).toBe(3);
  expect(hits[0]?.procedure.task).toBe("gate tests skipped");
  // Stopword-only, empty, missing and malformed-only journals retrieve nothing.
  expect(retrieveProcedures(dir, "the and for")).toEqual([]);
  expect(retrieveProcedures(dir, "")).toEqual([]);
  const missing = freshDir("shepherd-proc-retrieve-missing-");
  expect(retrieveProcedures(missing, "gate tests")).toEqual([]);
  const malformedOnly = freshDir("shepherd-proc-retrieve-malformed-");
  writeProcedures(malformedOnly, ["{ broken"]);
  expect(retrieveProcedures(malformedOnly, "gate tests")).toEqual([]);
});

test("procedural: retrieveProcedures caps at PROCEDURES_MAX_GROUPS and ranks newest first", () => {
  const dir = freshDir("shepherd-proc-cap-");
  const lines: string[] = [];
  for (let i = 0; i < 5; i++) {
    const rec = { source: "model" as const, task: `retrieval issue ${i}`, approach: "collect the journal and search it", at: "2026-12-01T00:00:00.000Z" };
    lines.push(JSON.stringify({ id: procedureId(rec), ...rec }));
  }
  const newest = { source: "model" as const, task: "retrieval issue newest", approach: "collect the journal and search it", at: "2026-12-05T00:00:00.000Z" };
  lines.push(JSON.stringify({ id: procedureId(newest), ...newest }));
  writeProcedures(dir, lines);
  const hits = retrieveProcedures(dir, "retrieval");
  expect(hits).toHaveLength(PROCEDURES_MAX_GROUPS);
  expect(hits.every((h) => h.score === 1)).toBe(true);
  expect(hits[0]?.procedure.at).toBe("2026-12-05T00:00:00.000Z");
});

test("procedural: proceduresSection renders matches within the char budget", () => {
  const dir = freshDir("shepherd-proc-section-");
  const rec = { source: "model" as const, task: "the gate mislabels skipped tests", approach: "re-gate after merging main", at: "2026-12-01T00:00:00.000Z" };
  writeProcedures(dir, [JSON.stringify({ id: procedureId(rec), ...rec })]);
  const section = proceduresSection(dir, "the gate mislabels skipped tests");
  expect(section).not.toBeNull();
  expect(section).toContain("# Procedures from past runs (retrieved for this task)");
  expect(section).toContain("[the gate mislabels skipped tests]");
  expect(section).toContain("re-gate after merging main");
  expect(section!.length).toBeLessThanOrEqual(PROCEDURES_MAX_CHARS);
  // One short match does not trip the truncation tail.
  expect(section).not.toContain("more relevant procedures");
});

test("procedural: proceduresSection truncates with the tail line when the budget binds", () => {
  const dir = freshDir("shepherd-proc-truncate-");
  const lines: string[] = [];
  for (let i = 0; i < 3; i++) {
    const rec = { source: "model" as const, task: `retrieval issue ${i}`, approach: "x".repeat(300), at: "2026-12-01T00:00:00.000Z" };
    lines.push(JSON.stringify({ id: procedureId(rec), ...rec }));
  }
  writeProcedures(dir, lines);
  const section = proceduresSection(dir, "retrieval");
  expect(section).not.toBeNull();
  // The first long line fits, the rest break — the tail line carries the rest.
  const bodyLines = section!.split("\n").filter((l) => l.startsWith("- ["));
  expect(bodyLines).toHaveLength(1);
  expect(bodyLines[0]!.length).toBe(322);
  expect(section).toContain("more relevant procedures");
  expect(section!.length).toBeLessThanOrEqual(PROCEDURES_MAX_CHARS);
});

test("procedural: proceduresSection injects nothing when there is nothing to retrieve", () => {
  const dir = freshDir("shepherd-proc-none-");
  const rec = { source: "model" as const, task: "the gate mislabels skipped tests", approach: "re-gate after merging main", at: "2026-12-01T00:00:00.000Z" };
  writeProcedures(dir, [JSON.stringify({ id: procedureId(rec), ...rec })]);
  // Empty query, no overlap, missing journal, malformed-only journal → null.
  expect(proceduresSection(dir, "")).toBeNull();
  expect(proceduresSection(dir, "quantum chromodynamics lattice gauge")).toBeNull();
  const missing = freshDir("shepherd-proc-none-missing-");
  expect(proceduresSection(missing, "the gate mislabels")).toBeNull();
  const malformedOnly = freshDir("shepherd-proc-none-malformed-");
  writeProcedures(malformedOnly, ["{ broken"]);
  expect(proceduresSection(malformedOnly, "gate tests")).toBeNull();
});

test("procedural: record_procedure tool records a trimmed model-sourced procedure", async () => {
  const dir = freshDir("shepherd-proc-tool-");
  const tool = createRecordProcedureTool(dir, "sess-tool");
  // The strict schema flag is load-bearing: the API rejects off-schema fields only when strict.
  expect(tool.definition.strict).toBe(true);
  const res = await tool.execute({ task: " fix the gate ", approach: " re-gate after merge " });
  expect(res.isError).toBeUndefined();
  expect(res.content).toContain("recorded procedure PR-");
  const read = readProcedures(dir);
  expect(read.procedures).toHaveLength(1);
  expect(read.procedures[0]?.source).toBe("model");
  expect(read.procedures[0]?.sessionId).toBe("sess-tool");
  expect(read.procedures[0]?.task).toBe("fix the gate");
  expect(read.procedures[0]?.approach).toBe("re-gate after merge");
});

test("procedural: record_procedure tool rejects invalid input with isError results", async () => {
  const dir = freshDir("shepherd-proc-tool-invalid-");
  const tool = createRecordProcedureTool(dir, "sess-tool");
  // Missing required field.
  const missing = await tool.execute({ task: "t" });
  expect(missing.isError).toBe(true);
  expect(missing.content).toContain("missing required field");
  // Unknown field — the schema is strict (additionalProperties false).
  const extra = await tool.execute({ task: "t", approach: "a", bogus: 1 });
  expect(extra.isError).toBe(true);
  expect(extra.content).toContain("unknown field");
  // Non-object input.
  const notJson = await tool.execute("hello");
  expect(notJson.isError).toBe(true);
  expect(notJson.content).toContain("INVALID_JSON");
  const nullInput = await tool.execute(null);
  expect(nullInput.isError).toBe(true);
  // Length caps.
  const longTask = await tool.execute({ task: "t".repeat(201), approach: "a" });
  expect(longTask.isError).toBe(true);
  expect(longTask.content).toContain("task must be a non-empty string");
  const longApproach = await tool.execute({ task: "t", approach: "a".repeat(1001) });
  expect(longApproach.isError).toBe(true);
  expect(longApproach.content).toContain("approach must be a non-empty string");
  // Blank strings.
  const blankTask = await tool.execute({ task: "   ", approach: "a" });
  expect(blankTask.isError).toBe(true);
  const blankApproach = await tool.execute({ task: "t", approach: "   " });
  expect(blankApproach.isError).toBe(true);
  // Exactly at the caps is accepted — and only that record landed.
  const atCap = await tool.execute({ task: "t".repeat(200), approach: "a".repeat(1000) });
  expect(atCap.isError).toBeUndefined();
  expect(readProcedures(dir).procedures).toHaveLength(1);
});

test("procedural: record_procedure tool duplicate reports the existing id", async () => {
  const dir = freshDir("shepherd-proc-tool-dup-");
  const tool = createRecordProcedureTool(dir, "sess-tool");
  const input = { task: "ship the docs", approach: "commit then push" };
  // The tool stamps now(); identical content only dedupes at an equal
  // timestamp, so freeze the clock for both executes (bun runs files
  // sequentially — the try/finally keeps the freeze inside this test).
  setSystemTime(new Date("2026-12-01T00:00:00.000Z"));
  try {
    const first = await tool.execute(input);
    expect(first.isError).toBeUndefined();
    expect(first.content).toContain("recorded procedure PR-");
    const id = first.content.match(/PR-[0-9a-f]{12}/)?.[0];
    expect(id).toBeDefined();
    const second = await tool.execute(input);
    expect(second.isError).toBeUndefined();
    expect(second.content).toContain(`already recorded as ${id}`);
    expect(readProcedures(dir).procedures).toHaveLength(1);
  } finally {
    setSystemTime();
  }
});

test("procedural CLI: record validates flags and records a user-sourced procedure", async () => {
  const dir = freshDir("shepherd-proc-cli-");
  const ok = await runCli(["learn", "procedure", "record", "--cwd", dir, "--task", "fix the gate", "--approach", "re-gate after merge"]);
  expect(ok.exitCode).toBe(0);
  expect(ok.stdout).toContain("recorded PR-");
  const read = readProcedures(dir);
  expect(read.procedures).toHaveLength(1);
  expect(read.procedures[0]?.source).toBe("user");
  const noApproach = await runCli(["learn", "procedure", "record", "--cwd", dir, "--task", "fix the gate"]);
  expect(noApproach.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(noApproach.stderr).toContain("usage: shepherd learn procedure record");
  const noTask = await runCli(["learn", "procedure", "record", "--cwd", dir, "--approach", "re-gate after merge"]);
  expect(noTask.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(noTask.stderr).toContain("usage: shepherd learn procedure record");
});

test("procedural CLI: missing action, list, search and unknown action", async () => {
  const dir = freshDir("shepherd-proc-cli-lifecycle-");
  const noAction = await runCli(["learn", "procedure", "--cwd", dir]);
  expect(noAction.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(noAction.stderr).toContain("usage: shepherd learn procedure <record|list|search>");
  const bogus = await runCli(["learn", "procedure", "bogus", "--cwd", dir]);
  expect(bogus.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(bogus.stderr).toContain("unknown procedure action");
  const empty = await runCli(["learn", "procedure", "list", "--cwd", dir]);
  expect(empty.exitCode).toBe(0);
  expect(empty.stdout).toContain("no procedures recorded yet");
  // Record via the library, then list and search it through the CLI.
  recordProcedure(dir, { source: "user", task: "ship the docs", approach: "commit then push", sessionId: "sess-cli", at: "2026-12-01T00:00:00.000Z" });
  const list = await runCli(["learn", "procedure", "list", "--cwd", dir]);
  expect(list.exitCode).toBe(0);
  expect(list.stdout).toContain("ship the docs");
  expect(list.stdout).toContain("(user, session sess-cli)");
  const search = await runCli(["learn", "procedure", "search", "docs commit", "--cwd", dir]);
  expect(search.exitCode).toBe(0);
  expect(search.stdout).toContain("ship the docs");
  const miss = await runCli(["learn", "procedure", "search", "quantum chromodynamics", "--cwd", dir]);
  expect(miss.exitCode).toBe(0);
  expect(miss.stdout).toContain("no procedures match");
  const noQuery = await runCli(["learn", "procedure", "search", "--cwd", dir]);
  expect(noQuery.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(noQuery.stderr).toContain("usage: shepherd learn procedure search");
});

test("procedural CLI: help documents the procedure journal verbatim", async () => {
  const help = await runCli(["help"]);
  expect(help.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(help.stderr).toContain("procedure <record|list|search>");
  expect(help.stderr).toContain("procedural-memory journal");
  // The help text is prose the gate mutates — assert the exact phrase so the
  // or→and swap on the help line is killed.
  expect(help.stderr).toContain("or search them by task text");
});

// ── journal-trust: auditJournal, `learn audit`, the report trust section ──

test("audit: telemetry record supported by an exact turn.end marker", () => {
  const dir = freshDir("shepherd-jt-telemetry-");
  writeSessionLog(dir, "sess-audit", [
    evt({ type: "message", message: { role: "user", content: "hello" }, at: "2026-12-01T00:00:00.000Z" }),
    evt({ type: "turn.end", status: "guard-stop", reason: "gate failed", at: "2026-12-01T00:05:00.000Z" }),
  ]);
  recordFinding(dir, {
    source: "telemetry",
    kind: "bug",
    component: "engine",
    summary: "turn ended: guard-stop",
    evidence: "session sess-audit; status guard-stop; reason gate failed; at 2026-12-01T00:05:00.000Z",
    sessionId: "sess-audit",
    at: "2026-12-01T00:05:00.000Z",
  });
  const audit = auditJournal(dir);
  expect(audit.total).toBe(1);
  expect(audit.checked).toBe(1);
  expect(audit.supported).toBe(1);
  expect(audit.unverifiable).toBe(0);
  expect(audit.contradicted).toBe(0);
  expect(audit.exempt).toBe(0);
  expect(audit.flags).toHaveLength(0);
});

test("audit: settled-completed telemetry derives its status from the settle summary", () => {
  const dir = freshDir("shepherd-jt-settle-");
  writeSessionLog(dir, "sess-settle", [evt({ type: "turn.end", status: "completed", reason: "budget reached", at: "2026-12-02T00:00:00.000Z" })]);
  recordFinding(dir, {
    source: "telemetry",
    kind: "shortcoming",
    component: "engine",
    summary: "turn ended: completed with a settle reason",
    evidence: "session sess-settle; status completed; reason budget reached; at 2026-12-02T00:00:00.000Z",
    sessionId: "sess-settle",
    at: "2026-12-02T00:00:00.000Z",
  });
  const audit = auditJournal(dir);
  expect(audit.supported).toBe(1);
  expect(audit.contradicted).toBe(0);
  expect(audit.flags).toHaveLength(0);
});

test("audit: model record supported by ANY matching record_finding tool_use block, fields compared trimmed", () => {
  const dir = freshDir("shepherd-jt-model-");
  writeSessionLog(dir, "sess-model", [
    evt({
      type: "message",
      message: { role: "assistant", content: [{ type: "tool_use", name: "record_finding", input: { kind: "bug", component: "other", summary: "different", evidence: "thing" } }] },
      at: "2026-12-03T00:00:00.000Z",
    }),
    evt({
      type: "message",
      message: { role: "assistant", content: [{ type: "tool_use", name: "record_finding", input: { kind: "shortcoming", component: " docs ", summary: " stale docs ", evidence: " saw it " } }] },
      at: "2026-12-03T00:01:00.000Z",
    }),
  ]);
  recordFinding(dir, { source: "model", kind: "shortcoming", component: "docs", summary: "stale docs", evidence: "saw it", sessionId: "sess-model", at: "2026-12-03T00:01:00.000Z" });
  const audit = auditJournal(dir);
  expect(audit.supported).toBe(1);
  expect(audit.contradicted).toBe(0);
  expect(audit.flags).toHaveLength(0);
});

test("audit: missing log or malformed session id is unverifiable, never contradicted", () => {
  const dir = freshDir("shepherd-jt-missing-");
  recordFinding(dir, { source: "model", kind: "bug", component: "x", summary: "s", evidence: "e", sessionId: "sess-gone", at: "2026-12-04T00:00:00.000Z" });
  recordFinding(dir, { source: "model", kind: "bug", component: "y", summary: "s2", evidence: "e2", sessionId: "../evil", at: "2026-12-04T00:01:00.000Z" });
  const audit = auditJournal(dir);
  expect(audit.total).toBe(2);
  expect(audit.checked).toBe(2);
  expect(audit.unverifiable).toBe(2);
  expect(audit.contradicted).toBe(0);
  expect(audit.supported).toBe(0);
  expect(audit.exempt).toBe(0);
  for (const flag of audit.flags) expect(flag.reason).toBe("session-missing");
  // The flag text is prose the gate mutates — assert the exact details so prose mutants are killed.
  expect(audit.flags[0]?.detail).toBe("session log sess-gone is missing or unreadable");
  expect(audit.flags[1]?.detail).toBe("session identifier is malformed — cannot name a log file");
});

test("audit: unparseable telemetry summary flags summary-mismatch; absent or mismatched marker flags no-turn-marker", () => {
  const dir = freshDir("shepherd-jt-tflags-");
  writeSessionLog(dir, "sess-t1", [
    evt({ type: "turn.end", status: "completed", at: "2026-12-05T00:00:00.000Z" }),
    evt({ type: "turn.end", status: "provider-error", at: "2026-12-05T00:04:00.000Z" }),
  ]);
  recordFinding(dir, { source: "telemetry", kind: "bug", component: "engine", summary: "hand-edited nonsense", evidence: "e", sessionId: "sess-t1", at: "2026-12-05T00:00:00.000Z" });
  recordFinding(dir, { source: "telemetry", kind: "bug", component: "engine", summary: "turn ended: guard-stop", evidence: "session sess-t1; status guard-stop; reason boom; at 2026-12-05T00:00:00.000Z", sessionId: "sess-t1", at: "2026-12-05T00:00:00.000Z" });
  recordFinding(dir, { source: "telemetry", kind: "bug", component: "engine", summary: "turn ended: not-a-status", evidence: "e", sessionId: "sess-t1", at: "2026-12-05T00:01:00.000Z" });
  recordFinding(dir, { source: "telemetry", kind: "bug", component: "engine", summary: "turn ended: provider-error", evidence: "session sess-t1; status provider-error; reason boom; at 2026-12-05T00:03:00.000Z", sessionId: "sess-t1", at: "2026-12-05T00:03:00.000Z" });
  const audit = auditJournal(dir);
  expect(audit.contradicted).toBe(4);
  expect(audit.supported).toBe(0);
  expect(audit.flags).toHaveLength(4);
  expect(audit.flags[0]?.reason).toBe("summary-mismatch");
  expect(audit.flags[0]?.detail).toBe("telemetry summary is not a turn status: hand-edited nonsense");
  expect(audit.flags[1]?.reason).toBe("no-turn-marker");
  expect(audit.flags[1]?.detail).toBe("no turn.end marker at 2026-12-05T00:00:00.000Z with status guard-stop");
  expect(audit.flags[2]?.reason).toBe("summary-mismatch");
  expect(audit.flags[2]?.detail).toBe("telemetry summary is not a turn status: turn ended: not-a-status");
  expect(audit.flags[3]?.reason).toBe("no-turn-marker");
  expect(audit.flags[3]?.detail).toBe("no turn.end marker at 2026-12-05T00:03:00.000Z with status provider-error");
});

test("audit: model record without a matching tool_use block is contradicted", () => {
  const dir = freshDir("shepherd-jt-notool-");
  writeSessionLog(dir, "sess-nt", [
    evt({
      type: "message",
      message: { role: "assistant", content: [{ type: "tool_use", name: "record_finding", input: { kind: "bug", component: "z", summary: "never recorded", evidence: "fabricated" } }] },
      at: "2026-12-06T00:00:00.000Z",
    }),
  ]);
  recordFinding(dir, { source: "model", kind: "gap", component: "z", summary: "never recorded", evidence: "fabricated", sessionId: "sess-nt", at: "2026-12-06T00:01:00.000Z" });
  const audit = auditJournal(dir);
  expect(audit.contradicted).toBe(1);
  expect(audit.supported).toBe(0);
  expect(audit.flags[0]?.reason).toBe("no-tool-call");
  // The flag text is prose the gate mutates — assert the exact detail so prose mutants are killed.
  expect(audit.flags[0]?.detail).toBe("no record_finding tool_use in the session matches this record");
});

test("audit: user and session-less records are exempt; malformed session lines are skipped", () => {
  const dir = freshDir("shepherd-jt-exempt-");
  // A user record carrying a session claim is STILL exempt — the user source never requires support.
  recordFinding(dir, { source: "user", kind: "gap", component: "manual", summary: "manual record", evidence: "seen by the person", sessionId: "sess-u", at: "2026-12-07T00:00:00.000Z" });
  writeSessionLog(dir, "sess-u", [evt({ type: "message", message: { role: "assistant", content: [] }, at: "2026-12-07T00:00:00.000Z" })]);
  recordFinding(dir, { source: "model", kind: "bug", component: "no-session", summary: "no session claim", evidence: "e", at: "2026-12-07T00:01:00.000Z" });
  writeSessionLog(dir, "sess-mal", [
    "not json at all",
    "{broken",
    "[1,2,3]",
    "null",
    evt({ type: "turn.end", status: "guard-stop", at: "2026-12-07T00:02:00.000Z" }),
  ]);
  recordFinding(dir, { source: "telemetry", kind: "bug", component: "engine", summary: "turn ended: guard-stop", evidence: "session sess-mal; status guard-stop; reason gate failed; at 2026-12-07T00:02:00.000Z", sessionId: "sess-mal", at: "2026-12-07T00:02:00.000Z" });
  const audit = auditJournal(dir);
  expect(audit.total).toBe(3);
  expect(audit.exempt).toBe(2);
  expect(audit.checked).toBe(1);
  expect(audit.supported).toBe(1);
  expect(audit.contradicted).toBe(0);
  expect(audit.unverifiable).toBe(0);
  expect(audit.flags).toHaveLength(0);
});

test("audit: empty journal audits nothing", () => {
  const dir = freshDir("shepherd-jt-empty-");
  const audit = auditJournal(dir);
  expect(audit.total).toBe(0);
  expect(audit.checked).toBe(0);
  expect(audit.supported).toBe(0);
  expect(audit.unverifiable).toBe(0);
  expect(audit.contradicted).toBe(0);
  expect(audit.exempt).toBe(0);
  expect(audit.flags).toHaveLength(0);
});

test("learn audit: prints the trust summary and flags, exit 0; usage line names audit", async () => {
  const dir = freshDir("shepherd-jt-cli-");
  const empty = await runCli(["learn", "audit", "--cwd", dir]);
  expect(empty.exitCode).toBe(0);
  expect(empty.stdout).toContain("journal trust: no findings recorded");
  writeSessionLog(dir, "sess-cli", [evt({ type: "turn.end", status: "guard-stop", reason: "gate failed", at: "2026-12-08T00:00:00.000Z" })]);
  recordFinding(dir, { source: "telemetry", kind: "bug", component: "engine", summary: "turn ended: guard-stop", evidence: "session sess-cli; status guard-stop; reason gate failed; at 2026-12-08T00:00:00.000Z", sessionId: "sess-cli", at: "2026-12-08T00:00:00.000Z" });
  recordFinding(dir, { source: "model", kind: "bug", component: "fabricated", summary: "never recorded", evidence: "e", sessionId: "sess-gone", at: "2026-12-08T00:01:00.000Z" });
  const out = await runCli(["learn", "audit", "--cwd", dir]);
  expect(out.exitCode).toBe(0);
  expect(out.stdout).toContain("journal trust: 2 records — 1 supported · 1 unverifiable · 0 contradicted · 0 exempt");
  expect(out.stdout).toContain("· model · session-missing — session log sess-gone is missing or unreadable");
  const usage = await runCli(["learn", "bogus", "--cwd", dir]);
  expect(usage.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(usage.stderr).toContain("[collect|audit|discover|list|search|record|resolve|procedure]");
});

test("learn audit: clean line when every session-attributed finding verifies", async () => {
  const dir = freshDir("shepherd-jt-clean-");
  writeSessionLog(dir, "sess-clean", [evt({ type: "turn.end", status: "guard-stop", reason: "gate failed", at: "2026-12-09T00:00:00.000Z" })]);
  recordFinding(dir, { source: "telemetry", kind: "bug", component: "engine", summary: "turn ended: guard-stop", evidence: "session sess-clean; status guard-stop; reason gate failed; at 2026-12-09T00:00:00.000Z", sessionId: "sess-clean", at: "2026-12-09T00:00:00.000Z" });
  const out = await runCli(["learn", "audit", "--cwd", dir]);
  expect(out.exitCode).toBe(0);
  expect(out.stdout).toContain("all session-attributed findings verify against their session logs");
});

test("learn audit: exempt-only journal reports nothing to verify", async () => {
  const dir = freshDir("shepherd-jt-excli-");
  recordFinding(dir, { source: "user", kind: "gap", component: "manual", summary: "m", evidence: "e", at: "2026-12-13T00:00:00.000Z" });
  const out = await runCli(["learn", "audit", "--cwd", dir]);
  expect(out.exitCode).toBe(0);
  expect(out.stdout).toContain("journal trust: 1 records — 0 supported · 0 unverifiable · 0 contradicted · 1 exempt");
  expect(out.stdout).toContain("no session-attributed findings to verify");
});

test("renderReport: Journal trust sits between Telemetry summary and Improvement, deterministic", () => {
  const dir = freshDir("shepherd-jt-report-");
  writeSessionLog(dir, "sess-rep", [evt({ type: "turn.end", status: "guard-stop", reason: "gate failed", at: "2026-12-10T00:00:00.000Z" })]);
  recordFinding(dir, { source: "telemetry", kind: "bug", component: "engine", summary: "turn ended: guard-stop", evidence: "session sess-rep; status guard-stop; reason gate failed; at 2026-12-10T00:00:00.000Z", sessionId: "sess-rep", at: "2026-12-10T00:00:00.000Z" });
  const md = renderReport(dir);
  expect(md).toContain("## Journal trust");
  expect(md.indexOf("## Journal trust")).toBeGreaterThan(md.indexOf("## Telemetry summary"));
  expect(md.indexOf("## Improvement")).toBeGreaterThan(md.indexOf("## Journal trust"));
  expect(md).toContain("- 1 records — 1 supported · 0 unverifiable · 0 contradicted · 0 exempt");
  expect(md).toContain("- all session-attributed findings verify against their session logs");
  expect(renderReport(dir)).toBe(md);
});

test("renderReport: Journal trust lists flags for unverifiable findings", () => {
  const dir = freshDir("shepherd-jt-rflags-");
  recordFinding(dir, { source: "model", kind: "bug", component: "x", summary: "s", evidence: "e", sessionId: "sess-absent", at: "2026-12-11T00:00:00.000Z" });
  const md = renderReport(dir);
  expect(md).toContain("## Journal trust");
  expect(md).toContain("- 1 records — 0 supported · 1 unverifiable · 0 contradicted · 0 exempt");
  const id = findingId({ source: "model", kind: "bug", component: "x", summary: "s", evidence: "e", sessionId: "sess-absent", at: "2026-12-11T00:00:00.000Z" });
  // The flag line format is prose the gate mutates — assert the exact line so format mutants are killed.
  expect(md).toContain(`- ${id} · model · session-missing — session log sess-absent is missing or unreadable`);
});

test("renderReport: trust section reports exempt-only journals as nothing to verify", () => {
  const dir = freshDir("shepherd-jt-rex-");
  recordFinding(dir, { source: "user", kind: "gap", component: "manual", summary: "m", evidence: "e", at: "2026-12-14T00:00:00.000Z" });
  const md = renderReport(dir);
  expect(md).toContain("## Journal trust");
  expect(md).toContain("- no session-attributed findings to verify");
});

test("renderReport: empty journal keeps the empty-state report with no trust section", () => {
  const dir = freshDir("shepherd-jt-reempty-");
  const md = renderReport(dir);
  expect(md).toContain("No findings recorded yet");
  expect(md).not.toContain("## Journal trust");
});

test("writeReport: the written report carries the trust section", () => {
  const dir = freshDir("shepherd-jt-wr-");
  writeSessionLog(dir, "sess-wr", [evt({ type: "turn.end", status: "guard-stop", reason: "gate failed", at: "2026-12-12T00:00:00.000Z" })]);
  recordFinding(dir, { source: "telemetry", kind: "bug", component: "engine", summary: "turn ended: guard-stop", evidence: "session sess-wr; status guard-stop; reason gate failed; at 2026-12-12T00:00:00.000Z", sessionId: "sess-wr", at: "2026-12-12T00:00:00.000Z" });
  const md = writeReport(dir);
  expect(md).toContain("## Journal trust");
  expect(readFileSync(reportFile(dir), "utf8")).toBe(md);
});

test("learn help documents the audit subcommand verbatim", async () => {
  const help = await runCli(["help"]);
  expect(help.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(help.stderr).toContain("[collect|audit|discover|list|search|record|resolve|procedure]");
  expect(help.stderr).toContain("audit: cross-check every finding");
  // Verbatim coverage of every changed help-prose line, so a mutation of
  // any single line in the block fails the suite.
  expect(help.stderr).toContain("against the session logs it claims — flag entries");
  expect(help.stderr).toContain("whose support is absent (contradicted) or whose");
  expect(help.stderr).toContain("log is missing (unverifiable); informational,");
  expect(help.stderr).toContain("exit 0. list: open groups (--all includes");
  // The pre-existing asserted phrases must survive the help-line edit.
  expect(help.stderr).toContain("(record_finding), and manual records");
  expect(help.stderr).toContain("procedure <record|list|search>");
});

function toolMessage(names: string[]): string {
  return evt({
    type: "message",
    message: { role: "assistant", content: names.map((name) => ({ type: "tool_use", name })) },
    at: "2026-12-20T00:00:00.000Z",
  });
}

function sessionStart(sessionId: string, at: string): string {
  return evt({ type: "session.start", sessionId, runId: "run-disc", provider: "test", model: "test", cwd: "/tmp", at });
}

function intentEvent(text: string): string {
  return evt({ type: "session.intent", entry: { kind: "user", text }, at: "2026-12-20T00:00:01.000Z" });
}

test("discoverProcedures: a window qualifies only when two or more distinct sessions observe it", () => {
  const dir = freshDir("shepherd-disc-min-");
  writeSessionLog(dir, "s-a", [sessionStart("s-a", "2026-12-01T00:00:00.000Z"), toolMessage(["read", "edit", "bash"])]);
  writeSessionLog(dir, "s-b", [sessionStart("s-b", "2026-12-02T00:00:00.000Z"), toolMessage(["read", "edit", "bash"])]);
  writeSessionLog(dir, "s-c", [sessionStart("s-c", "2026-12-03T00:00:00.000Z"), toolMessage(["glob", "grep", "run"])]);
  const result = discoverProcedures(dir);
  expect(result.totalCandidates).toBe(1);
  expect(result.candidates).toEqual([
    { approach: "read → edit → bash", task: "recurring tool sequence", sessions: ["s-a", "s-b"], occurrences: 2 },
  ]);
});

test("discoverProcedures: windows are disjoint contiguous triples joined verbatim", () => {
  const dir = freshDir("shepherd-disc-ngram-");
  writeSessionLog(dir, "s-x", [sessionStart("s-x", "2026-12-01T00:00:00.000Z"), toolMessage(["alpha", "beta", "gamma", "delta"])]);
  writeSessionLog(dir, "s-y", [sessionStart("s-y", "2026-12-02T00:00:00.000Z"), toolMessage(["alpha", "beta", "gamma", "delta"])]);
  writeSessionLog(dir, "s-z", [sessionStart("s-z", "2026-12-03T00:00:00.000Z"), toolMessage(["solo", "pair"])]);
  const result = discoverProcedures(dir);
  expect(result.totalCandidates).toBe(1);
  expect(result.candidates.map((c) => c.approach)).toEqual(["alpha → beta → gamma"]);
  expect(result.candidates[0]?.occurrences).toBe(2);
});

test("discoverProcedures: ranks by sessions desc, occurrences desc, then key asc", () => {
  const dir = freshDir("shepherd-disc-rank-");
  writeSessionLog(dir, "s1", [sessionStart("s1", "2026-12-01T00:00:00.000Z"), toolMessage(["p", "q", "r", "p", "q", "r"])]);
  writeSessionLog(dir, "s2", [sessionStart("s2", "2026-12-02T00:00:00.000Z"), toolMessage(["p", "q", "r"])]);
  writeSessionLog(dir, "s3", [sessionStart("s3", "2026-12-03T00:00:00.000Z"), toolMessage(["t", "u", "v"])]);
  writeSessionLog(dir, "s4", [sessionStart("s4", "2026-12-04T00:00:00.000Z"), toolMessage(["t", "u", "v"])]);
  writeSessionLog(dir, "s5", [sessionStart("s5", "2026-12-05T00:00:00.000Z"), toolMessage(["a", "b", "c"])]);
  writeSessionLog(dir, "s6", [sessionStart("s6", "2026-12-06T00:00:00.000Z"), toolMessage(["a", "b", "c"])]);
  writeSessionLog(dir, "s7", [sessionStart("s7", "2026-12-07T00:00:00.000Z"), toolMessage(["z", "w", "v"])]);
  writeSessionLog(dir, "s8", [sessionStart("s8", "2026-12-08T00:00:00.000Z"), toolMessage(["z", "w", "v"])]);
  writeSessionLog(dir, "s9", [sessionStart("s9", "2026-12-09T00:00:00.000Z"), toolMessage(["z", "w", "v"])]);
  const result = discoverProcedures(dir);
  expect(result.candidates.map((c) => c.approach)).toEqual(["z → w → v", "p → q → r", "a → b → c", "t → u → v"]);
  expect(result.candidates[1]?.sessions).toEqual(["s1", "s2"]);
  expect(result.candidates[0]?.occurrences).toBe(3);
});

test("discoverProcedures: caps at five candidates and reports the true total", () => {
  const dir = freshDir("shepherd-disc-cap-");
  const tools: string[] = [];
  for (let i = 1; i <= 18; i += 1) tools.push(`t${String(i).padStart(2, "0")}`);
  writeSessionLog(dir, "s-cap-a", [sessionStart("s-cap-a", "2026-12-01T00:00:00.000Z"), toolMessage(tools)]);
  writeSessionLog(dir, "s-cap-b", [sessionStart("s-cap-b", "2026-12-02T00:00:00.000Z"), toolMessage(tools)]);
  const result = discoverProcedures(dir);
  expect(result.totalCandidates).toBe(6);
  expect(result.candidates.length).toBe(5);
  expect(result.candidates.map((c) => c.approach)).toEqual([
    "t01 → t02 → t03",
    "t04 → t05 → t06",
    "t07 → t08 → t09",
    "t10 → t11 → t12",
    "t13 → t14 → t15",
  ]);
});

test("discoverProcedures: task comes from the most recently started observing session, trimmed", () => {
  const dir = freshDir("shepherd-disc-task-");
  writeSessionLog(dir, "s-old", [sessionStart("s-old", "2026-12-01T00:00:00.000Z"), intentEvent("old task text"), toolMessage(["aa", "bb", "cc"])]);
  writeSessionLog(dir, "s-new", [sessionStart("s-new", "2026-12-20T00:00:00.000Z"), intentEvent("   newer task text   "), toolMessage(["aa", "bb", "cc"])]);
  const result = discoverProcedures(dir);
  expect(result.candidates[0]?.task).toBe("newer task text");
});

test("discoverProcedures: task slices the intent to 200 characters and falls back when empty", () => {
  const dir = freshDir("shepherd-disc-slice-");
  const long = "x".repeat(250);
  writeSessionLog(dir, "s-early", [sessionStart("s-early", "2026-12-01T00:00:00.000Z"), toolMessage(["aa", "bb", "cc"])]);
  writeSessionLog(dir, "s-late", [sessionStart("s-late", "2026-12-02T00:00:00.000Z"), intentEvent(long), toolMessage(["aa", "bb", "cc"])]);
  writeSessionLog(dir, "s-noint", [sessionStart("s-noint", "2026-12-03T00:00:00.000Z"), toolMessage(["dd", "ee", "ff"])]);
  writeSessionLog(dir, "s-noint2", [sessionStart("s-noint2", "2026-12-04T00:00:00.000Z"), toolMessage(["dd", "ee", "ff"])]);
  const result = discoverProcedures(dir);
  expect(result.candidates.map((c) => c.approach)).toEqual(["aa → bb → cc", "dd → ee → ff"]);
  expect(result.candidates[0]?.task).toBe(long.slice(0, 200));
  expect(result.candidates[1]?.task).toBe("recurring tool sequence");
});

test("discoverProcedures: task tie-break — same startedAt resolves by sessionId asc", () => {
  const dir = freshDir("shepherd-disc-tie-");
  writeSessionLog(dir, "bb", [sessionStart("bb", "2026-12-05T00:00:00.000Z"), intentEvent("bb intent"), toolMessage(["aa", "bb", "cc"])]);
  writeSessionLog(dir, "aa", [sessionStart("aa", "2026-12-05T00:00:00.000Z"), intentEvent("aa intent"), toolMessage(["aa", "bb", "cc"])]);
  const result = discoverProcedures(dir);
  expect(result.candidates[0]?.task).toBe("aa intent");
});

test("discoverProcedures: extracts only tool_use blocks with non-empty string names", () => {
  const dir = freshDir("shepherd-disc-junk-");
  writeSessionLog(dir, "s-junk", [
    sessionStart("s-junk", "2026-12-01T00:00:00.000Z"),
    evt({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", name: "read" },
          { type: "text", text: "ignore me" },
          { type: "tool_use", name: 42 },
          { type: "tool_use", name: "" },
          "plain-string-block",
          { type: "tool_use", name: "edit" },
          { type: "tool_use", name: "bash" },
        ],
      },
      at: "2026-12-20T00:00:00.000Z",
    }),
    evt({ type: "message", message: { role: "assistant", content: "plain string content" }, at: "2026-12-20T00:00:00.000Z" }),
    evt({ type: "turn.end", status: "guard-stop", at: "2026-12-20T00:00:00.000Z" }),
    toolMessage(["read", "edit", "bash"]),
  ]);
  writeSessionLog(dir, "s-clean", [sessionStart("s-clean", "2026-12-02T00:00:00.000Z"), toolMessage(["read", "edit", "bash"])]);
  const result = discoverProcedures(dir);
  expect(result.candidates.map((c) => c.approach)).toEqual(["read → edit → bash"]);
  expect(result.candidates[0]?.sessions).toEqual(["s-clean", "s-junk"]);
});

test("discoverProcedures: malformed lines, unreadable files and a missing directory degrade, never throw", () => {
  const dir = freshDir("shepherd-disc-mal-");
  writeSessionLog(dir, "s-mal", [
    sessionStart("s-mal", "2026-12-01T00:00:00.000Z"),
    "not json at all {{{",
    toolMessage(["read", "edit", "bash"]),
    "",
    "null",
    "[1,2,3]",
    toolMessage(["read", "edit", "bash"]),
  ]);
  mkdirSync(join(dir, ".shepherd", "sessions", "s-dir.jsonl"), { recursive: true });
  writeSessionLog(dir, "s-ok", [sessionStart("s-ok", "2026-12-02T00:00:00.000Z"), toolMessage(["read", "edit", "bash"])]);
  const result = discoverProcedures(dir);
  expect(result.candidates.map((c) => c.approach)).toEqual(["read → edit → bash"]);
  expect(result.candidates[0]?.occurrences).toBe(3);
  expect(result.candidates[0]?.sessions).toEqual(["s-mal", "s-ok"]);
  const empty = freshDir("shepherd-disc-empty-");
  expect(discoverProcedures(empty)).toEqual({ candidates: [], totalCandidates: 0 });
});

test("learn discover: prints the no-candidates line and exits 0 on an empty corpus", async () => {
  const dir = freshDir("shepherd-disc-cli-empty-");
  const out = await runCli(["learn", "discover", "--cwd", dir]);
  expect(out.exitCode).toBe(0);
  expect(out.stdout).toContain("procedure discovery: no recurring tool sequences found");
});

test("learn discover: prints the summary and recorded lines, and records telemetry-sourced procedures", async () => {
  const dir = freshDir("shepherd-disc-cli-rec-");
  writeSessionLog(dir, "s-c1", [sessionStart("s-c1", "2026-12-01T00:00:00.000Z"), intentEvent("fix the flaky test"), toolMessage(["read", "edit", "bash"])]);
  writeSessionLog(dir, "s-c2", [sessionStart("s-c2", "2026-12-02T00:00:00.000Z"), intentEvent("fix the flaky test"), toolMessage(["read", "edit", "bash"])]);
  const out = await runCli(["learn", "discover", "--cwd", dir]);
  expect(out.exitCode).toBe(0);
  expect(out.stdout).toContain("procedure discovery: 1 recorded · 0 already covered · 0 beyond cap");
  expect(out.stdout).toMatch(/recorded PR-[0-9a-f]{12} — read → edit → bash \(2 sessions\)/);
  const procedures = readProcedures(dir);
  expect(procedures.procedures.length).toBe(1);
  expect(procedures.procedures[0]?.source).toBe("telemetry");
  expect(procedures.procedures[0]?.task).toBe("fix the flaky test");
  expect(procedures.procedures[0]?.approach).toBe("read → edit → bash");
  expect(procedures.procedures[0]?.sessionId).toBeUndefined();
});

test("learn discover: an approach already in the journal is reported covered, not recorded again", async () => {
  const dir = freshDir("shepherd-disc-cli-cov-");
  recordProcedure(dir, { source: "user", task: "prior manual record", approach: "read → edit → bash" });
  writeSessionLog(dir, "s-d1", [sessionStart("s-d1", "2026-12-01T00:00:00.000Z"), toolMessage(["read", "edit", "bash"])]);
  writeSessionLog(dir, "s-d2", [sessionStart("s-d2", "2026-12-02T00:00:00.000Z"), toolMessage(["read", "edit", "bash"])]);
  const out = await runCli(["learn", "discover", "--cwd", dir]);
  expect(out.exitCode).toBe(0);
  expect(out.stdout).toContain("procedure discovery: 0 recorded · 1 already covered · 0 beyond cap");
  expect(out.stdout).toContain("already covered — read → edit → bash");
  expect(readProcedures(dir).procedures.length).toBe(1);
});

test("learn discover: the summary counts candidates beyond the cap", async () => {
  const dir = freshDir("shepherd-disc-cli-cap-");
  const tools: string[] = [];
  for (let i = 1; i <= 18; i += 1) tools.push(`t${String(i).padStart(2, "0")}`);
  writeSessionLog(dir, "s-ca", [sessionStart("s-ca", "2026-12-01T00:00:00.000Z"), toolMessage(tools)]);
  writeSessionLog(dir, "s-cb", [sessionStart("s-cb", "2026-12-02T00:00:00.000Z"), toolMessage(tools)]);
  const out = await runCli(["learn", "discover", "--cwd", dir]);
  expect(out.exitCode).toBe(0);
  expect(out.stdout).toContain("procedure discovery: 5 recorded · 0 already covered · 1 beyond cap");
  expect(readProcedures(dir).procedures.length).toBe(5);
});

test("learn help documents the discover subcommand verbatim", async () => {
  const help = await runCli(["help"]);
  expect(help.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(help.stderr).toContain("[collect|audit|discover|list|search|record|resolve|procedure]");
  // Verbatim coverage of every changed help-prose line, so a mutation of
  // any single line in the block fails the suite.
  expect(help.stderr).toContain("exit 0. discover: mine the session logs for tool");
  expect(help.stderr).toContain("sequences recurring in two or more sessions and");
  expect(help.stderr).toContain("record the top five as telemetry-sourced");
  expect(help.stderr).toContain("procedures; informational,");
});