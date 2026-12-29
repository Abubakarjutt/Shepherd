/**
 * harness-learning-loop — the harness records its own shortcomings.
 *
 * The session-retro loop (.shepherd/retros/, `shepherd retro`) learns
 * session-level lessons and promotes evidence-backed principles into the chat
 * prompt. This is the harness-level side: an append-only findings journal at
 * .shepherd/learnings/findings.jsonl recording the harness's OWN defects —
 * turn-defect telemetry (live hook + `learn collect` backfill; failed turns
 * plus completed turns carrying a settle reason), model-recorded shortcomings
 * (record_finding), and manual records — with a resolve
 * lifecycle and a deterministic report whose recurrence signal shows which
 * fixes did not stick.
 *
 * Properties:
 *  - content-derived ids ("LF-" + a sha256 prefix): the id covers the whole
 *    record including its timestamp, so identical content dedupes only when
 *    recorded at the same timestamp — the live session hook and `collect`
 *    backfill share one timestamp and collapse into one record, while
 *    separate model/user recordings stamp now() and always append (those
 *    occurrences are what recurrence counts).
 *  - tolerant reads: malformed lines are skipped and counted, never thrown —
 *    a corrupted journal degrades the report, it doesn't kill the turn.
 *  - append-only: resolving is a new event; recurrence is a new record.
 *
 * No model calls anywhere in this module — the loop is deterministic.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TurnStatus } from "./step";
import { sessionsDir } from "../chat/persistence";

export type FindingSource = "telemetry" | "model" | "user";
export type FindingKind = "bug" | "shortcoming" | "gap";
export type ResolveOutcome = "resolved" | "wontfix";

export interface FindingRecord {
  id: string;
  at: string;
  source: FindingSource;
  kind: FindingKind;
  component: string;
  summary: string;
  evidence: string;
  sessionId?: string;
}

export interface ResolveRecord {
  id: string;
  at: string;
  outcome: ResolveOutcome;
  note: string;
}

const SOURCES = new Set<string>(["telemetry", "model", "user"]);
const KINDS = new Set<string>(["bug", "shortcoming", "gap"]);
const OUTCOMES = new Set<string>(["resolved", "wontfix"]);
const ID_RE = /^LF-[0-9a-f]{12}$/;

export const learningsDir = (cwd: string): string => path.join(cwd, ".shepherd", "learnings");

export const journalFile = (cwd: string): string => path.join(learningsDir(cwd), "findings.jsonl");

export const reportFile = (cwd: string): string => path.join(learningsDir(cwd), "REPORT.md");

/** Content-derived id: identical content at the same timestamp records to the same id; a different timestamp is a new occurrence. */
export function findingId(input: {
  source: FindingSource;
  kind: FindingKind;
  component: string;
  summary: string;
  evidence: string;
  sessionId?: string;
  at: string;
}): string {
  const basis = [input.source, input.kind, input.component, input.summary, input.evidence, input.sessionId ?? "", input.at].join("|");
  return `LF-${createHash("sha256").update(basis).digest("hex").slice(0, 12)}`;
}

function parseRecord(obj: Record<string, unknown>): FindingRecord | null {
  if (obj["event"] !== "record") return null;
  const id = obj["id"];
  const at = obj["at"];
  const source = obj["source"];
  const kind = obj["kind"];
  const component = obj["component"];
  const summary = obj["summary"];
  const evidence = obj["evidence"];
  if (typeof id !== "string" || !ID_RE.test(id)) return null;
  if (typeof at !== "string" || at === "") return null;
  if (typeof source !== "string" || !SOURCES.has(source)) return null;
  if (typeof kind !== "string" || !KINDS.has(kind)) return null;
  if (typeof component !== "string" || typeof summary !== "string" || typeof evidence !== "string") return null;
  const record: FindingRecord = { id, at, source: source as FindingSource, kind: kind as FindingKind, component, summary, evidence };
  const sessionId = obj["sessionId"];
  if (typeof sessionId === "string" && sessionId !== "") record.sessionId = sessionId;
  return record;
}

function parseResolve(obj: Record<string, unknown>): ResolveRecord | null {
  if (obj["event"] !== "resolve") return null;
  const id = obj["id"];
  const at = obj["at"];
  const outcome = obj["outcome"];
  const note = obj["note"];
  if (typeof id !== "string" || !ID_RE.test(id)) return null;
  if (typeof at !== "string" || at === "") return null;
  if (typeof outcome !== "string" || !OUTCOMES.has(outcome)) return null;
  if (typeof note !== "string" || note === "") return null;
  return { id, at, outcome: outcome as ResolveOutcome, note };
}

export interface JournalRead {
  records: FindingRecord[];
  resolves: ResolveRecord[];
  malformed: number;
}

/** Tolerant journal read: malformed lines are skipped and counted, never thrown. */
export function readJournal(cwd: string): JournalRead {
  const file = journalFile(cwd);
  const read: JournalRead = { records: [], resolves: [], malformed: 0 };
  if (!fs.existsSync(file)) return read;
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return read;
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      read.malformed += 1;
      continue;
    }
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
      read.malformed += 1;
      continue;
    }
    const rec = obj as Record<string, unknown>;
    const record = parseRecord(rec);
    if (record !== null) {
      read.records.push(record);
      continue;
    }
    const resolve = parseResolve(rec);
    if (resolve !== null) {
      read.resolves.push(resolve);
      continue;
    }
    read.malformed += 1;
  }
  return read;
}

function appendLine(cwd: string, line: Record<string, unknown>): void {
  fs.mkdirSync(learningsDir(cwd), { recursive: true });
  fs.appendFileSync(journalFile(cwd), `${JSON.stringify(line)}\n`);
}

export interface RecordInput {
  source: FindingSource;
  kind: FindingKind;
  component: string;
  summary: string;
  evidence: string;
  sessionId?: string;
  at?: string;
}

export interface RecordResult {
  record: FindingRecord;
  duplicate: boolean;
}

/** Record a finding — appends; identical content at the same timestamp reports the existing record as a duplicate instead. */
export function recordFinding(cwd: string, input: RecordInput): RecordResult {
  const at = input.at ?? new Date().toISOString();
  const id = findingId({
    source: input.source,
    kind: input.kind,
    component: input.component,
    summary: input.summary,
    evidence: input.evidence,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    at,
  });
  const record: FindingRecord = { id, at, source: input.source, kind: input.kind, component: input.component, summary: input.summary, evidence: input.evidence };
  if (input.sessionId !== undefined) record.sessionId = input.sessionId;
  const existing = readJournal(cwd);
  if (existing.records.some((r) => r.id === id)) return { record, duplicate: true };
  appendLine(cwd, { event: "record", ...record });
  return { record, duplicate: false };
}

export type ResolveResult =
  | { ok: true; resolve: ResolveRecord }
  | { ok: false; error: "unknown-id" | "already-resolved" };

/** Append a resolve event. Unknown ids and already-resolved ids are errors — recurrence is a new record, not a re-resolve. */
export function resolveFinding(cwd: string, id: string, note: string, outcome: ResolveOutcome = "resolved"): ResolveResult {
  const read = readJournal(cwd);
  if (!read.records.some((r) => r.id === id)) return { ok: false, error: "unknown-id" };
  if (read.resolves.some((r) => r.id === id)) return { ok: false, error: "already-resolved" };
  const resolve: ResolveRecord = { id, at: new Date().toISOString(), outcome, note };
  appendLine(cwd, { event: "resolve", ...resolve });
  return { ok: true, resolve };
}

export interface FindingGroup {
  identity: string;
  kind: FindingKind;
  component: string;
  summary: string;
  occurrences: FindingRecord[];
  resolutions: ResolveRecord[];
  unresolved: FindingRecord[];
  firstSeen: string;
  lastSeen: string;
  state: "open" | "resolved" | "wontfix";
  recurring: boolean;
}

function normalizeSummary(summary: string): string {
  return summary.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Group identity: kind|component|whitespace-normalized lowercase summary. */
export function identityOf(kind: FindingKind, component: string, summary: string): string {
  return `${kind}|${component}|${normalizeSummary(summary)}`;
}

/** Fold the journal into identity groups (sorted: occurrence count, then last seen, then identity). */
export function foldJournal(read: JournalRead): FindingGroup[] {
  const resolveById = new Map<string, ResolveRecord>();
  for (const r of read.resolves) {
    // The last resolve per id wins — the CLI rejects re-resolves, but a
    // hand-edited journal can carry more than one.
    resolveById.set(r.id, r);
  }
  const groups = new Map<string, FindingGroup>();
  for (const rec of read.records) {
    const key = identityOf(rec.kind, rec.component, rec.summary);
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        identity: key,
        kind: rec.kind,
        component: rec.component,
        summary: rec.summary,
        occurrences: [],
        resolutions: [],
        unresolved: [],
        firstSeen: rec.at,
        lastSeen: rec.at,
        state: "open",
        recurring: false,
      };
      groups.set(key, group);
    }
    group.occurrences.push(rec);
    if (rec.at < group.firstSeen) group.firstSeen = rec.at;
    if (rec.at > group.lastSeen) group.lastSeen = rec.at;
  }
  for (const group of groups.values()) {
    for (const occ of group.occurrences) {
      const resolve = resolveById.get(occ.id);
      if (resolve === undefined) group.unresolved.push(occ);
      else group.resolutions.push(resolve);
    }
    if (group.unresolved.length === 0) {
      group.state = group.resolutions.every((r) => r.outcome === "wontfix") ? "wontfix" : "resolved";
    } else {
      group.state = "open";
    }
    // Recurrence: an unresolved occurrence dated after a resolve — the fix
    // did not stick (R1).
    group.recurring = group.unresolved.some((occ) => group.resolutions.some((r) => occ.at > r.at));
  }
  return sortGroups([...groups.values()]);
}

/** Open groups first by occurrence count, then last seen (newest first), then identity. */
export function sortGroups(groups: FindingGroup[]): FindingGroup[] {
  return [...groups].sort((a, b) => {
    if (b.occurrences.length !== a.occurrences.length) return b.occurrences.length - a.occurrences.length;
    if (a.lastSeen !== b.lastSeen) return a.lastSeen > b.lastSeen ? -1 : 1;
    return a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0;
  });
}

/** One-line list rendering for `shepherd learn list`. */
export function formatGroupLine(group: FindingGroup): string {
  const ids = group.occurrences.map((o) => o.id).join(",");
  const count = String(group.occurrences.length);
  return `${group.state} · ${group.kind} · ${group.component} — ${group.summary} (${count}×, first ${group.firstSeen}, last ${group.lastSeen}, ids ${ids})`;
}

export interface TelemetryInput {
  status: TurnStatus;
  reason?: string;
  sessionId: string;
  at: string;
}

export interface TelemetryFinding {
  kind: FindingKind;
  component: string;
  summary: string;
  evidence: string;
}

/** Which settled statuses say something about the HARNESS. completed only counts with a settle reason; interrupted/refused/plan-approved are user-driven or flow state. */
const DEFECT_KIND: Record<TurnStatus, FindingKind | null> = {
  completed: null,
  refused: null,
  "guard-stop": "shortcoming",
  "provider-error": "bug",
  "retries-exhausted": "bug",
  interrupted: null,
  "plan-approved": null,
};

const STATUS_SET = new Set<string>(Object.keys(DEFECT_KIND));

/**
 * R2 mapping — one shared table used by BOTH the live session hook and
 * `collect` backfill, so the same turn maps to the same content-derived id
 * (dedupe). Summaries are status-stable so recurrence groups per status; the
 * varying detail (reason, timestamp) lives in the evidence.
 */
export function telemetryFinding(input: TelemetryInput): TelemetryFinding | null {
  const status = input.status;
  const reason = input.reason ?? "";
  let kind: FindingKind | null = DEFECT_KIND[status] ?? null;
  let summary: string;
  if (status === "completed") {
    if (reason.trim() === "") return null;
    kind = "shortcoming";
    summary = "turn ended: completed with a settle reason";
  } else {
    if (kind === null) return null;
    summary = `turn ended: ${status}`;
  }
  return {
    kind,
    component: "engine",
    summary,
    evidence: `session ${input.sessionId}; status ${status}; reason ${reason === "" ? "none" : reason}; at ${input.at}`,
  };
}

export interface CollectResult {
  scanned: number;
  malformed: number;
  recorded: number;
  duplicates: number;
}

/**
 * R3: backfill telemetry from session logs. Harvests every turn.end marker
 * through the R2 mapping with the marker's OWN timestamp — the live hook
 * records the same content at the same timestamp, so content-derived ids
 * dedupe against it and against re-runs. Tolerant: unreadable files and
 * malformed lines are skipped and counted, never thrown.
 */
export function collectTelemetry(cwd: string): CollectResult {
  const result: CollectResult = { scanned: 0, malformed: 0, recorded: 0, duplicates: 0 };
  const dir = sessionsDir(cwd);
  if (!fs.existsSync(dir)) return result;
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
  } catch {
    return result;
  }
  const seen = new Set<string>(readJournal(cwd).records.map((r) => r.id));
  for (const file of files) {
    result.scanned += 1;
    let text: string;
    try {
      text = fs.readFileSync(path.join(dir, file), "utf8");
    } catch {
      continue;
    }
    const sessionId = file.slice(0, -".jsonl".length);
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      let obj: unknown;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        result.malformed += 1;
        continue;
      }
      if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
        result.malformed += 1;
        continue;
      }
      const rec = obj as Record<string, unknown>;
      if (rec["type"] !== "turn.end") continue;
      const status = rec["status"];
      const at = rec["at"];
      if (typeof status !== "string" || !STATUS_SET.has(status) || typeof at !== "string") {
        result.malformed += 1;
        continue;
      }
      const reason = typeof rec["reason"] === "string" ? rec["reason"] : undefined;
      const finding = telemetryFinding({ status: status as TurnStatus, ...(reason !== undefined ? { reason } : {}), sessionId, at });
      if (finding === null) continue;
      const id = findingId({ source: "telemetry", kind: finding.kind, component: finding.component, summary: finding.summary, evidence: finding.evidence, sessionId, at });
      if (seen.has(id)) {
        result.duplicates += 1;
        continue;
      }
      seen.add(id);
      const record: FindingRecord = { id, at, source: "telemetry", kind: finding.kind, component: finding.component, summary: finding.summary, evidence: finding.evidence, sessionId };
      appendLine(cwd, { event: "record", ...record });
      result.recorded += 1;
    }
  }
  return result;
}

export type AuditFlagReason = "session-missing" | "summary-mismatch" | "no-turn-marker" | "no-tool-call";

export interface AuditFlag {
  id: string;
  source: FindingSource;
  reason: AuditFlagReason;
  detail: string;
}

export interface AuditResult {
  total: number;
  checked: number;
  supported: number;
  unverifiable: number;
  contradicted: number;
  exempt: number;
  flags: AuditFlag[];
}

/** Session identifiers that can name a log file — anything else (path traversal, empty, odd characters) cannot be verified against a log. */
const AUDIT_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Derive the turn status a telemetry summary claims; null when the summary is not in telemetry form. */
function telemetryStatusFromSummary(summary: string): string | null {
  if (summary === "turn ended: completed with a settle reason") return "completed";
  const prefix = "turn ended: ";
  if (summary.startsWith(prefix)) {
    const status = summary.slice(prefix.length);
    if (STATUS_SET.has(status)) return status;
  }
  return null;
}

/** Read a claimed session log tolerantly: parsed event objects; null when the log is missing or unreadable. Malformed lines are skipped — the audit never throws. */
function readSessionEvents(cwd: string, sessionId: string): Array<Record<string, unknown>> | null {
  const file = path.join(sessionsDir(cwd), `${sessionId}.jsonl`);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const events: Array<Record<string, unknown>> = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    try {
      const obj: unknown = JSON.parse(trimmed);
      if (typeof obj === "object" && obj !== null && !Array.isArray(obj)) events.push(obj as Record<string, unknown>);
    } catch {
      // malformed session line — skipped
    }
  }
  return events;
}

/** True when a message event carries a record_finding tool_use block matching this record — kind exact, fields compared trimmed (the tool trims before recording). ANY block counts, not just the last. */
function modelCallMatches(events: Array<Record<string, unknown>>, rec: FindingRecord): boolean {
  for (const event of events) {
    if (event["type"] !== "message") continue;
    const message = event["message"];
    if (typeof message !== "object" || message === null) continue;
    const content = (message as Record<string, unknown>)["content"];
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (typeof block !== "object" || block === null) continue;
      const b = block as Record<string, unknown>;
      if (b["type"] !== "tool_use" || b["name"] !== "record_finding") continue;
      const input = b["input"];
      if (typeof input !== "object" || input === null) continue;
      const inp = input as Record<string, unknown>;
      if (inp["kind"] !== rec.kind) continue;
      if (typeof inp["component"] !== "string" || typeof inp["summary"] !== "string" || typeof inp["evidence"] !== "string") continue;
      if ((inp["component"] as string).trim() === rec.component && (inp["summary"] as string).trim() === rec.summary && (inp["evidence"] as string).trim() === rec.evidence) return true;
    }
  }
  return false;
}

/**
 * journal-trust (R1): cross-check every finding against the session log it
 * claims as provenance. Telemetry records are supported by an exact turn.end
 * marker (status derived from the summary); model records by a matching
 * record_finding tool_use block inside the claimed session; user records and
 * session-less records are exempt. A session id that cannot name a log file,
 * or a missing/unreadable log, is unverifiable — kept distinct from
 * contradicted (support absent). Never throws.
 */
export function auditJournal(cwd: string): AuditResult {
  const read = readJournal(cwd);
  const result: AuditResult = { total: 0, checked: 0, supported: 0, unverifiable: 0, contradicted: 0, exempt: 0, flags: [] };
  for (const rec of read.records) {
    result.total += 1;
    const sessionId = rec.sessionId;
    if (rec.source === "user" || sessionId === undefined) {
      result.exempt += 1;
      continue;
    }
    result.checked += 1;
    if (!AUDIT_SESSION_ID_RE.test(sessionId)) {
      result.unverifiable += 1;
      result.flags.push({ id: rec.id, source: rec.source, reason: "session-missing", detail: "session identifier is malformed — cannot name a log file" });
      continue;
    }
    const events = readSessionEvents(cwd, sessionId);
    if (events === null) {
      result.unverifiable += 1;
      result.flags.push({ id: rec.id, source: rec.source, reason: "session-missing", detail: `session log ${sessionId} is missing or unreadable` });
      continue;
    }
    if (rec.source === "telemetry") {
      const status = telemetryStatusFromSummary(rec.summary);
      if (status === null) {
        result.contradicted += 1;
        result.flags.push({ id: rec.id, source: rec.source, reason: "summary-mismatch", detail: `telemetry summary is not a turn status: ${rec.summary}` });
        continue;
      }
      let supported = false;
      for (const event of events) {
        if (event["type"] === "turn.end" && event["at"] === rec.at && event["status"] === status) {
          supported = true;
          break;
        }
      }
      if (supported) {
        result.supported += 1;
      } else {
        result.contradicted += 1;
        result.flags.push({ id: rec.id, source: rec.source, reason: "no-turn-marker", detail: `no turn.end marker at ${rec.at} with status ${status}` });
      }
      continue;
    }
    if (modelCallMatches(events, rec)) {
      result.supported += 1;
    } else {
      result.contradicted += 1;
      result.flags.push({ id: rec.id, source: rec.source, reason: "no-tool-call", detail: "no record_finding tool_use in the session matches this record" });
    }
  }
  return result;
}

/** R6: the deterministic report — folded from the journal, no generation timestamp (same journal -> same report). */
export function renderReport(cwd: string): string {
  const read = readJournal(cwd);
  const groups = foldJournal(read);
  const open = groups.filter((g) => g.state === "open");
  const lines: string[] = [];
  lines.push("# Harness learnings report");
  lines.push("");
  if (read.records.length === 0 && read.resolves.length === 0) {
    lines.push("No findings recorded yet — the journal is empty.");
    lines.push("");
    lines.push(
      "Findings land here from three sources: turn telemetry (`shepherd learn collect` and the live session hook), the model (`record_finding`), and manual records (`shepherd learn record`).",
    );
    return lines.join("\n");
  }
  lines.push(`Folded from .shepherd/learnings/findings.jsonl — ${String(read.records.length)} records, ${String(read.resolves.length)} resolves, ${String(read.malformed)} malformed lines skipped.`);
  lines.push("");
  lines.push("## Open findings");
  lines.push("");
  if (open.length === 0) {
    lines.push("No open findings — every recorded issue is resolved or won't-fix.");
  } else {
    open.forEach((group, i) => {
      const count = String(group.occurrences.length);
      lines.push(`### ${String(i + 1)}. ${group.kind} · ${group.component} — ${group.summary}`);
      lines.push(`- ${count} occurrence${count === "1" ? "" : "s"} · first ${group.firstSeen} · last ${group.lastSeen}`);
      for (const occ of group.occurrences) {
        const session = occ.sessionId === undefined ? "" : `, session ${occ.sessionId}`;
        lines.push(`  - ${occ.id} (${occ.source}${session}, ${occ.at}): ${occ.evidence}`);
      }
      lines.push("");
    });
  }
  lines.push("## Recurrence watch");
  lines.push("");
  const recurring = open.filter((g) => g.recurring);
  if (recurring.length === 0) {
    lines.push("No recurrence — no fix has failed to stick.");
  } else {
    lines.push("The fix did not stick — an unresolved occurrence post-dates a resolve:");
    lines.push("");
    for (const g of recurring) {
      const resolveTimes = g.resolutions.map((r) => r.at).sort();
      const lastResolve = resolveTimes[resolveTimes.length - 1] ?? "";
      const recurred = g.unresolved.filter((o) => o.at > lastResolve);
      const when = recurred.map((o) => o.at).join(", ");
      const ids = recurred.map((o) => o.id).join(", ");
      lines.push(`- ${g.kind} · ${g.component} — ${g.summary} — resolved ${lastResolve}, recurred ${when} (${ids})`);
    }
  }
  lines.push("");
  lines.push("## Resolved / won't fix (recent 20)");
  lines.push("");
  const recent = [...read.resolves].sort((a, b) => (a.at > b.at ? -1 : a.at < b.at ? 1 : 0)).slice(0, 20);
  if (recent.length === 0) {
    lines.push("None yet.");
  } else {
    for (const r of recent) {
      lines.push(`- ${r.id} · ${r.outcome} · ${r.at} — ${r.note}`);
    }
  }
  lines.push("");
  lines.push("## Telemetry summary");
  lines.push("");
  const bySource = new Map<string, number>();
  const byKind = new Map<string, number>();
  for (const rec of read.records) {
    bySource.set(rec.source, (bySource.get(rec.source) ?? 0) + 1);
    byKind.set(rec.kind, (byKind.get(rec.kind) ?? 0) + 1);
  }
  lines.push(`- by source: telemetry ${String(bySource.get("telemetry") ?? 0)} · model ${String(bySource.get("model") ?? 0)} · user ${String(bySource.get("user") ?? 0)}`);
  lines.push(`- by kind: bug ${String(byKind.get("bug") ?? 0)} · shortcoming ${String(byKind.get("shortcoming") ?? 0)} · gap ${String(byKind.get("gap") ?? 0)}`);
  lines.push("");
  const audit = auditJournal(cwd);
  lines.push("## Journal trust");
  lines.push("");
  lines.push(
    `- ${String(audit.total)} records — ${String(audit.supported)} supported · ${String(audit.unverifiable)} unverifiable · ${String(audit.contradicted)} contradicted · ${String(audit.exempt)} exempt`,
  );
  if (audit.flags.length === 0) {
    lines.push(
      audit.checked === 0
        ? "- no session-attributed findings to verify"
        : "- all session-attributed findings verify against their session logs",
    );
  } else {
    for (const flag of audit.flags) {
      lines.push(`- ${flag.id} · ${flag.source} · ${flag.reason} — ${flag.detail}`);
    }
  }
  lines.push("");
  lines.push("## Improvement");
  lines.push("");
  lines.push(
    'Each open finding is harness-improvement work: write a spec at .shepherd/specs/<id>.md and land it through the spec-first flow (spec PR → gate → merge → feature PR → gate → merge), then record the resolution with `shepherd learn resolve <id> --note "<what fixed it>"`. A recurrence after a resolve means the fix did not stick — re-open the spec.',
  );
  return lines.join("\n");
}

/** Write the report to .shepherd/learnings/REPORT.md and return the markdown. */
export function writeReport(cwd: string): string {
  const markdown = renderReport(cwd);
  fs.mkdirSync(learningsDir(cwd), { recursive: true });
  fs.writeFileSync(reportFile(cwd), markdown);
  return markdown;
}

export const KNOWN_ISSUES_MAX_GROUPS = 5;
export const KNOWN_ISSUES_MAX_CHARS = 1500;

/**
 * R8: the capped known-issues section for the chat system prompt — top open
 * groups with the instruction to record evidence instead of silently working
 * around known defects. Never throws; an empty journal injects nothing.
 */
export function knownIssuesSection(cwd: string): string | null {
  try {
    const open = foldJournal(readJournal(cwd)).filter((g) => g.state === "open");
    if (open.length === 0) return null;
    const header = [
      "# Known harness issues",
      "",
      "The harness journal has open issues. If you hit one, record further evidence with record_finding instead of silently working around it:",
      "",
    ];
    const body: string[] = [];
    let length = header.join("\n").length;
    let truncated = false;
    for (const group of open.slice(0, KNOWN_ISSUES_MAX_GROUPS)) {
      const count = String(group.occurrences.length);
      const line = `- [${group.kind}] ${group.component} — ${group.summary} (${count} occurrence${count === "1" ? "" : "s"}, last seen ${group.lastSeen})`;
      if (length + line.length + 1 > KNOWN_ISSUES_MAX_CHARS) {
        truncated = true;
        break;
      }
      body.push(line);
      length += line.length + 1;
    }
    if (truncated) {
      const note = "- … more open findings — run `shepherd learn` for the full report";
      if (length + note.length + 1 <= KNOWN_ISSUES_MAX_CHARS) body.push(note);
    }
    if (body.length === 0) return null;
    return [...header, ...body].join("\n");
  } catch {
    return null;
  }
}

export const RETRIEVED_MAX_GROUPS = 3;
export const RETRIEVED_MAX_CHARS = 800;

/**
 * Fixed stopword list for retrieval scoring — function words carry no task
 * signal. Tokens under 3 chars are dropped by length before this list is
 * consulted, so it only carries words of 3+ chars. Domain words like "run",
 * "fix", "test", "seen" deliberately stay retrievable.
 */
const RETRIEVED_STOPWORDS = new Set<string>([
  "also", "about", "after", "again", "all", "and", "any", "are", "because", "been", "before",
  "being", "both", "but", "cannot", "could", "does", "doing", "down", "each", "even", "ever",
  "every", "few", "for", "from", "further", "get", "got", "give", "have", "her", "here", "him",
  "his", "into", "its", "just", "like", "make", "made", "might", "more", "most", "must", "need",
  "not", "once", "only", "our", "other", "out", "over", "please", "same", "she", "should",
  "some", "such", "take", "than", "that", "the", "their", "them", "then", "there", "these",
  "they", "this", "those", "through", "too", "took", "under", "until", "very", "want", "was",
  "were", "what", "when", "where", "which", "will", "with", "would", "your",
]);

/** Retrieval tokens: lowercase, split on non-alphanumerics, drop short tokens and stopwords. */
function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !RETRIEVED_STOPWORDS.has(t));
}

export interface RetrievedFinding {
  group: FindingGroup;
  /** Distinct query tokens the group's text carries. */
  score: number;
}

/**
 * Score folded groups against the query: distinct token overlap across the
 * group's component, summary, occurrence evidence and resolve notes. Score
 * >= 1 keeps; rank by score desc, lastSeen desc, identity asc; cap at
 * RETRIEVED_MAX_GROUPS. Pure — no I/O, no model calls.
 */
function scoreGroups(groups: FindingGroup[], query: string): RetrievedFinding[] {
  const queryTokens = new Set(tokenize(query));
  if (queryTokens.size === 0) return [];
  const hits: RetrievedFinding[] = [];
  for (const group of groups) {
    const groupTokens = new Set(
      tokenize(
        [
          group.component,
          group.summary,
          ...group.occurrences.map((o) => o.evidence),
          ...group.resolutions.map((r) => r.note),
        ].join(" "),
      ),
    );
    let score = 0;
    for (const t of queryTokens) {
      if (groupTokens.has(t)) score++;
    }
    if (score >= 1) hits.push({ group, score });
  }
  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.group.lastSeen !== b.group.lastSeen) return a.group.lastSeen > b.group.lastSeen ? -1 : 1;
    return a.group.identity < b.group.identity ? -1 : a.group.identity > b.group.identity ? 1 : 0;
  });
  return hits.slice(0, RETRIEVED_MAX_GROUPS);
}

/**
 * learning-retrieval R1: deterministic token-overlap retrieval over the
 * journal — the groups whose text matches the query, ranked, capped. Never
 * throws; an empty query, a missing journal or a malformed-only journal
 * retrieve nothing. No model calls anywhere in this module.
 */
export function retrieveFindings(cwd: string, query: string): RetrievedFinding[] {
  try {
    return scoreGroups(foldJournal(readJournal(cwd)), query);
  } catch {
    return [];
  }
}

/**
 * learning-retrieval R2: the per-turn lessons section — retrieved groups
 * rendered for the turn's system prompt, skipping identities the static
 * known-issues injection already carries (top KNOWN_ISSUES_MAX_GROUPS open
 * groups) so the prompt holds each finding once. Resolved and wontfix notes
 * ride along — they are what fixed the issue. Never throws; nothing
 * retrieved injects nothing.
 */
export function retrievedLessonsSection(cwd: string, query: string): string | null {
  try {
    if (tokenize(query).length === 0) return null;
    const groups = foldJournal(readJournal(cwd));
    const covered = new Set(
      groups
        .filter((g) => g.state === "open")
        .slice(0, KNOWN_ISSUES_MAX_GROUPS)
        .map((g) => g.identity),
    );
    const hits = scoreGroups(groups, query).filter((h) => !covered.has(h.group.identity));
    if (hits.length === 0) return null;
    const header = [
      "# Lessons from past runs (retrieved for this task)",
      "",
      "The findings journal holds past incidents relevant to this task — apply them; resolved entries carry what fixed the issue:",
      "",
    ];
    const body: string[] = [];
    let length = header.join("\n").length;
    let truncated = false;
    for (const hit of hits) {
      const group = hit.group;
      const count = String(group.occurrences.length);
      const notes = group.resolutions.map((r) => `"${r.note}"`).join("; ");
      const line = `- [${group.state} · ${group.kind} · ${group.component}] ${group.summary} (${count} occurrence${count === "1" ? "" : "s"})${notes === "" ? "" : ` — ${notes}`}`;
      if (length + line.length + 1 > RETRIEVED_MAX_CHARS) {
        truncated = true;
        break;
      }
      body.push(line);
      length += line.length + 1;
    }
    if (truncated) {
      const note = "- … more relevant findings — run `shepherd learn search`";
      if (length + note.length + 1 <= RETRIEVED_MAX_CHARS) body.push(note);
    }
    if (body.length === 0) return null;
    return [...header, ...body].join("\n");
  } catch {
    return null;
  }
}

/* ---------------------------------------------------------------------------
 * Procedural memory — reusable procedures distilled from what worked
 * (procedural-memory R1-R3). A parallel journal to findings.jsonl: findings
 * record what went WRONG; procedures record the reusable approach that SOLVED
 * a class of problem. Retrieval is the same deterministic token overlap — no
 * model calls, no embeddings. Procedures are append-only records with no
 * resolve lifecycle.
 * ------------------------------------------------------------------------- */

export type ProcedureSource = "model" | "user" | "telemetry";

export interface ProcedureRecord {
  id: string;
  at: string;
  source: ProcedureSource;
  /** The situation the procedure applies to — the retrieval key. */
  task: string;
  /** The reusable strategy — the concrete steps, not the outcome. */
  approach: string;
  sessionId?: string;
}

const PROC_SOURCES = new Set<string>(["model", "user", "telemetry"]);
const PROC_ID_RE = /^PR-[0-9a-f]{12}$/;

export const proceduresFile = (cwd: string): string => path.join(learningsDir(cwd), "procedures.jsonl");

/** Content-derived id: identical content at the same timestamp records to the same id; a different timestamp is a new record. */
export function procedureId(input: {
  source: ProcedureSource;
  task: string;
  approach: string;
  sessionId?: string;
  at: string;
}): string {
  const basis = [input.source, input.task, input.approach, input.sessionId ?? "", input.at].join("|");
  return `PR-${createHash("sha256").update(basis).digest("hex").slice(0, 12)}`;
}

function parseProcedure(obj: Record<string, unknown>): ProcedureRecord | null {
  const id = obj["id"];
  const at = obj["at"];
  const source = obj["source"];
  const task = obj["task"];
  const approach = obj["approach"];
  if (typeof id !== "string" || !PROC_ID_RE.test(id)) return null;
  if (typeof at !== "string" || at === "") return null;
  if (typeof source !== "string" || !PROC_SOURCES.has(source)) return null;
  if (typeof task !== "string" || task === "") return null;
  if (typeof approach !== "string" || approach === "") return null;
  const record: ProcedureRecord = { id, at, source: source as ProcedureSource, task, approach };
  const sessionId = obj["sessionId"];
  if (typeof sessionId === "string" && sessionId !== "") record.sessionId = sessionId;
  return record;
}

export interface ProceduresRead {
  procedures: ProcedureRecord[];
  malformed: number;
}

/** Tolerant procedures read: malformed lines are skipped and counted, never thrown. */
export function readProcedures(cwd: string): ProceduresRead {
  const file = proceduresFile(cwd);
  const read: ProceduresRead = { procedures: [], malformed: 0 };
  if (!fs.existsSync(file)) return read;
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return read;
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      read.malformed += 1;
      continue;
    }
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
      read.malformed += 1;
      continue;
    }
    const proc = parseProcedure(obj as Record<string, unknown>);
    if (proc !== null) read.procedures.push(proc);
    else read.malformed += 1;
  }
  return read;
}

function appendProcedureLine(cwd: string, line: Record<string, unknown>): void {
  fs.mkdirSync(learningsDir(cwd), { recursive: true });
  fs.appendFileSync(proceduresFile(cwd), `${JSON.stringify(line)}\n`);
}

export interface RecordProcedureInput {
  source: ProcedureSource;
  task: string;
  approach: string;
  sessionId?: string;
  at?: string;
}

export interface RecordProcedureResult {
  record: ProcedureRecord;
  duplicate: boolean;
}

/** Record a procedure — appends; identical content at the same timestamp reports the existing record as a duplicate instead. */
export function recordProcedure(cwd: string, input: RecordProcedureInput): RecordProcedureResult {
  const at = input.at ?? new Date().toISOString();
  const id = procedureId({
    source: input.source,
    task: input.task,
    approach: input.approach,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    at,
  });
  const record: ProcedureRecord = { id, at, source: input.source, task: input.task, approach: input.approach };
  if (input.sessionId !== undefined) record.sessionId = input.sessionId;
  const existing = readProcedures(cwd);
  if (existing.procedures.some((p) => p.id === id)) return { record, duplicate: true };
  appendProcedureLine(cwd, { ...record });
  return { record, duplicate: false };
}

export const PROCEDURES_MAX_GROUPS = 3;
export const PROCEDURES_MAX_CHARS = 600;

export interface RetrievedProcedure {
  procedure: ProcedureRecord;
  /** Distinct query tokens the procedure's text carries. */
  score: number;
}

/**
 * Score procedures against the query: distinct token overlap across the
 * procedure's task and approach. Score >= 1 keeps; rank by score desc, `at`
 * desc, id asc; cap at PROCEDURES_MAX_GROUPS. Pure — no I/O, no model calls.
 */
function scoreProcedures(procedures: ProcedureRecord[], query: string): RetrievedProcedure[] {
  const queryTokens = new Set(tokenize(query));
  if (queryTokens.size === 0) return [];
  const hits: RetrievedProcedure[] = [];
  for (const proc of procedures) {
    const procTokens = new Set(tokenize(`${proc.task} ${proc.approach}`));
    let score = 0;
    for (const t of queryTokens) {
      if (procTokens.has(t)) score++;
    }
    if (score >= 1) hits.push({ procedure: proc, score });
  }
  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.procedure.at !== b.procedure.at) return a.procedure.at > b.procedure.at ? -1 : 1;
    return a.procedure.id < b.procedure.id ? -1 : a.procedure.id > b.procedure.id ? 1 : 0;
  });
  return hits.slice(0, PROCEDURES_MAX_GROUPS);
}

/**
 * procedural-memory R3: deterministic token-overlap retrieval over the
 * procedures journal — the procedures whose text matches the query, ranked,
 * capped. Never throws; an empty query, a missing journal or a malformed-only
 * journal retrieve nothing. No model calls anywhere in this module.
 */
export function retrieveProcedures(cwd: string, query: string): RetrievedProcedure[] {
  try {
    return scoreProcedures(readProcedures(cwd).procedures, query);
  } catch {
    return [];
  }
}

/**
 * procedural-memory R3: the per-turn procedures section — retrieved
 * procedures rendered for the turn's system prompt. Never throws; nothing
 * retrieved injects nothing.
 */
export function proceduresSection(cwd: string, query: string): string | null {
  try {
    if (tokenize(query).length === 0) return null;
    const hits = scoreProcedures(readProcedures(cwd).procedures, query);
    if (hits.length === 0) return null;
    const header = [
      "# Procedures from past runs (retrieved for this task)",
      "",
      "The procedures journal holds reusable approaches relevant to this task — apply them when they fit:",
      "",
    ];
    const body: string[] = [];
    let length = header.join("\n").length;
    let truncated = false;
    for (const hit of hits) {
      const proc = hit.procedure;
      const line = `- [${proc.task}] ${proc.approach}`;
      if (length + line.length + 1 > PROCEDURES_MAX_CHARS) {
        truncated = true;
        break;
      }
      body.push(line);
      length += line.length + 1;
    }
    if (truncated) {
      const note = "- … more relevant procedures — run `shepherd learn procedure search`";
      if (length + note.length + 1 <= PROCEDURES_MAX_CHARS) body.push(note);
    }
    if (body.length === 0) return null;
    return [...header, ...body].join("\n");
  } catch {
    return null;
  }
}

/* ---------------------------------------------------------------------------
 * procedure-discovery (R1) — mine the session logs for tool sequences that
 * recur across sessions. The procedural-memory journal grows from OBSERVED
 * behavior: disjoint contiguous windows of exactly DISCOVER_NGRAM (3) tool
 * names, seen in DISCOVER_MIN_SESSIONS (2) or more distinct sessions, become
 * candidates ranked by session count then occurrences and capped at
 * DISCOVER_MAX (5). Recording happens in the CLI (R3) through recordProcedure
 * with source "telemetry" — no model calls, pure window counting. Missing
 * directories, unreadable files and malformed lines are skipped, never
 * thrown.
 * ------------------------------------------------------------------------- */

export const DISCOVER_NGRAM = 3;
export const DISCOVER_MIN_SESSIONS = 2;
export const DISCOVER_MAX = 5;
export const DISCOVER_TASK_MAX = 200;

export interface DiscoveredCandidate {
  /** The window key — tool names joined with " → ". */
  approach: string;
  /** The most recently started observing session's intent, trimmed and sliced; the fallback when empty. */
  task: string;
  /** Distinct sessions that observed the window, sorted asc. */
  sessions: string[];
  /** Total window observations across all sessions. */
  occurrences: number;
}

export interface DiscoverResult {
  /** Ranked candidates, capped at DISCOVER_MAX. */
  candidates: DiscoveredCandidate[];
  /** Every key meeting the threshold before the cap. */
  totalCandidates: number;
}

/** Ordered tool names of a session: tool_use blocks with a non-empty string name, in content order. */
function sessionToolNames(events: Array<Record<string, unknown>>): string[] {
  const names: string[] = [];
  for (const event of events) {
    if (event["type"] !== "message") continue;
    const message = event["message"];
    if (typeof message !== "object" || message === null) continue;
    const content = (message as Record<string, unknown>)["content"];
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (typeof block !== "object" || block === null) continue;
      const b = block as Record<string, unknown>;
      if (b["type"] !== "tool_use") continue;
      const name = b["name"];
      if (typeof name === "string" && name !== "") names.push(name);
    }
  }
  return names;
}

/** The at string of the session.start event — "" when absent. */
function sessionStartedAt(events: Array<Record<string, unknown>>): string {
  for (const event of events) {
    if (event["type"] !== "session.start") continue;
    const at = event["at"];
    if (typeof at === "string" && at !== "") return at;
  }
  return "";
}

/** The trimmed entry.text of the FIRST session.intent event carrying an object entry with a non-empty string text; "" when none. */
function sessionIntentText(events: Array<Record<string, unknown>>): string {
  for (const event of events) {
    if (event["type"] !== "session.intent") continue;
    const entry = event["entry"];
    if (typeof entry !== "object" || entry === null) continue;
    const text = (entry as Record<string, unknown>)["text"];
    if (typeof text === "string" && text !== "") return text.trim();
  }
  return "";
}

interface MiningHit {
  sessions: Set<string>;
  occurrences: number;
  startedAt: string;
  sessionId: string;
  intent: string;
}

/**
 * procedure-discovery R1: mine every session log for disjoint contiguous
 * 3-tool windows; a key seen in DISCOVER_MIN_SESSIONS or more distinct
 * sessions becomes a candidate, ranked by session count desc, then
 * occurrences desc, then key asc, capped at DISCOVER_MAX. The task line
 * comes from the most recently started observing session (startedAt desc,
 * sessionId asc tie-break), trimmed and sliced to DISCOVER_TASK_MAX; empty
 * falls back to "recurring tool sequence". Never throws — the corpus degrades,
 * discovery does not. No model calls.
 */
export function discoverProcedures(cwd: string): DiscoverResult {
  const dir = sessionsDir(cwd);
  const empty: DiscoverResult = { candidates: [], totalCandidates: 0 };
  if (!fs.existsSync(dir)) return empty;
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
  } catch {
    return empty;
  }
  const mined = new Map<string, MiningHit>();
  for (const file of files) {
    const sessionId = file.slice(0, -".jsonl".length);
    const events = readSessionEvents(cwd, sessionId);
    if (events === null) continue;
    const tools = sessionToolNames(events);
    const startedAt = sessionStartedAt(events);
    const intent = sessionIntentText(events);
    for (let i = 0; i + DISCOVER_NGRAM <= tools.length; i += DISCOVER_NGRAM) {
      const key = tools.slice(i, i + DISCOVER_NGRAM).join(" → ");
      const hit = mined.get(key);
      if (hit === undefined) {
        mined.set(key, { sessions: new Set([sessionId]), occurrences: 1, startedAt, sessionId, intent });
        continue;
      }
      hit.occurrences += 1;
      hit.sessions.add(sessionId);
      if (startedAt > hit.startedAt || (startedAt === hit.startedAt && sessionId < hit.sessionId)) {
        hit.startedAt = startedAt;
        hit.sessionId = sessionId;
        hit.intent = intent;
      }
    }
  }
  const candidates: DiscoveredCandidate[] = [];
  for (const [key, hit] of mined) {
    if (hit.sessions.size < DISCOVER_MIN_SESSIONS) continue;
    candidates.push({
      approach: key,
      task: hit.intent === "" ? "recurring tool sequence" : hit.intent.slice(0, DISCOVER_TASK_MAX),
      sessions: [...hit.sessions].sort(),
      occurrences: hit.occurrences,
    });
  }
  candidates.sort((a, b) => {
    if (b.sessions.length !== a.sessions.length) return b.sessions.length - a.sessions.length;
    if (b.occurrences !== a.occurrences) return b.occurrences - a.occurrences;
    return a.approach < b.approach ? -1 : a.approach > b.approach ? 1 : 0;
  });
  return { candidates: candidates.slice(0, DISCOVER_MAX), totalCandidates: candidates.length };
}