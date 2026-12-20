/**
 * Session retrospectives (thesis implication 6 — the learning loop): "Shepherd
 * persists session state but has no cross-session learning artifact."
 *
 * A retro reads the persisted session log (.shepherd/sessions/<id>.jsonl),
 * digests the transcript, and has the model write a structured retrospective
 * into .shepherd/retros/. The artifact is facts-only: observed failures, root
 * causes, skill proposals (each with the evidence that motivates it), and
 * environment fixes (deterministic checks — a constraint with a command beats
 * a constraint with a paragraph). Principles are promoted only by evidence:
 * independent, evidenced by 2+ prior retros, actionable — and the constraint
 * ladder runs first: anything encodable as a lint rule, script, metadata flag,
 * or runtime check goes to Environment fixes instead of the brain note.
 *
 * Fail-closed on structure: the harness validates the six required section
 * headings itself. An incomplete retro is NOT written — a retrospective that
 * claims structure it doesn't have is worse than none. The text still goes to
 * the caller for human review.
 *
 * The loop closes on both sides. Retros RUMINATE: prior retros are mined into
 * the next retro's prompt, so patterns that repeat across sessions surface as
 * promoted principles. Retros MEDITATE: `shepherd retro --meditate`
 * deterministically audits the recorded principles (evidence floor,
 * independence, actionability, structural encodability) and reports debt to
 * prune — "a lean, precise brain outperforms a comprehensive but bloated one."
 * The promoted principles also reach CODING sessions: loadPromotedPrinciples
 * injects the evidence-promoted set into the chat system prompt, so lessons
 * this workspace already paid for steer future work — the learning loop's
 * other side.
 *
 * Skill proposals feed skill edits: author-a-skill points at .shepherd/retros/
 * so skill changes are built from observed failures, not guesses.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import type { SessionEvent, ShepherdConfig } from "../types";
import type { Provider } from "../providers";
import { loadSession, listSessions, type LoadedSession } from "../chat/persistence";
import { clipHeadTail } from "../chat/compaction";
import { ACTIONABLE_LINE } from "../chat/proseAblate";
import { LoopGuards } from "./guards";
import { runAgentTurn } from "./step";
import * as history from "./history";

/** Required retrospective sections — validated by the harness, not the model. */
export const RETRO_SECTIONS = [
  "What happened",
  "What failed",
  "Root causes",
  "Skill proposals",
  "Environment fixes",
  "Principles",
] as const;

export type RetroStatus = "complete" | "incomplete" | "no-session" | "failed";

export interface RetroOptions {
  provider: Provider;
  cwd: string;
  config: ShepherdConfig;
  /** Session to retro; defaults to the newest in .shepherd/sessions/. */
  sessionId?: string;
  onEvent?: (event: SessionEvent) => void;
}

export interface RetroResult {
  status: RetroStatus;
  sessionId?: string;
  messageCount?: number;
  /** Sections the agent's output was missing (status "incomplete"). */
  missingSections?: string[];
  /** Written artifact path (status "complete" only). */
  filePath?: string;
  /** The agent's reply — kept for review when the retro is not written. */
  text?: string;
  reason?: string;
}

export function retrosDir(cwd: string): string {
  return path.join(cwd, ".shepherd", "retros");
}

const RETRO_SYSTEM = `You are Shepherd, the retrospective agent. You receive a digest of a completed coding session and write its retrospective. Facts only — every claim must trace to the digest. Do not invent failures that are not in the transcript; do not praise; do not pad. Quote observed failures verbatim where they matter.

Your reply must contain exactly these six section headings, in this order:
## What happened
## What failed
## Root causes
## Skill proposals
## Environment fixes
## Principles

## What happened — the session's goal and what was done, one paragraph, factual.
## What failed — observed failures from the digest (errors, rejected gates, wrong turns). Write "none observed" if there were genuinely none.
## Root causes — why the failures happened, grounded in the digest. Write "none" if nothing failed.
## Skill proposals — for each: the skill name, the proposed edit, and the observed evidence that motivates it. Skill edits must be built from observed failures, not guesses. Write "none" if no skill edit is warranted — a proposal without evidence is noise.
## Environment fixes — deterministic checks that would have caught the failure earlier (hooks, lint rules, permissions, gate stages). A constraint with a command beats a constraint with a paragraph. Write "none" if nothing applies.
## Principles — durable lessons that outlive this session. Promotion rules, all three required: (1) independent — not a restatement of this session's single fix; (2) evidenced by 2+ prior retros — cite the session ids that motivate it; (3) actionable — each principle states what to do differently. Constraint ladder first: if a lesson can be encoded as a lint rule, script, metadata flag, or runtime check, put it in Environment fixes instead and skip the brain note. Write "none" if nothing meets the promotion rules — a principle without evidence is noise.`;

/** Transcript digest cap — retros must not re-ingest a whole session verbatim. */
const DIGEST_MAX_CHARS = 40_000;
const DIGEST_HEAD_CHARS = 5_000;

function digestMessage(m: Anthropic.Beta.BetaMessageParam): string {
  const role = m.role;
  const content = m.content;
  if (content === undefined) return `${role}: `;
  if (typeof content === "string") return `${role}: ${content}`;
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text") {
      parts.push(block.text);
    } else if (block.type === "tool_use") {
      const input = JSON.stringify(block.input).slice(0, 200);
      parts.push(`tool_use ${block.name} ${input}`);
    } else if (block.type === "tool_result") {
      const inner = typeof block.content === "string" ? block.content : JSON.stringify(block.content);
      parts.push(`tool_result ${block.is_error === true ? "ERROR" : "ok"}: ${inner.slice(0, 200)}`);
    } else if (block.type === "thinking") {
      // Thinking blocks are internal narrative — skipped from the digest on purpose.
    }
  }
  return `${role}: ${parts.join(" | ")}`;
}

/** Flatten session history into a capped, line-per-message digest. */
export function buildDigest(messages: Anthropic.Beta.BetaMessageParam[]): string {
  const lines = messages.map(digestMessage);
  const full = lines.join("\n");
  if (full.length <= DIGEST_MAX_CHARS) return full;
  // Shared head+tail clip shape — the transcript clip in chat/compaction uses the same helper.
  return clipHeadTail(full, DIGEST_HEAD_CHARS, DIGEST_MAX_CHARS - DIGEST_HEAD_CHARS, (n) => `…[digest truncated — ${n} chars omitted]…`);
}

/** Prior-retro cap — rumination mines patterns, it does not re-ingest archives. */
const PRIOR_RETROS_MAX_CHARS = 12_000;

/**
 * Ruminate: prior retros for the next retro's prompt. Newest-first (filenames
 * are ISO-stamped, so lexicographic descending order is chronological), capped
 * — the newest retros carry the most recent evidence. The session being
 * retrospected is excluded: a retro cannot cite its own artifact.
 */
export function collectPriorRetros(cwd: string, maxChars = PRIOR_RETROS_MAX_CHARS, excludeSessionId?: string): string {
  const dir = retrosDir(cwd);
  if (!fs.existsSync(dir)) return "";
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".md") && (excludeSessionId === undefined || !f.endsWith(`-${excludeSessionId}.md`)))
    .sort()
    .reverse();
  const parts: string[] = [];
  let total = 0;
  for (const f of files) {
    const body = fs.readFileSync(path.join(dir, f), "utf8").trim();
    if (total + body.length > maxChars) {
      parts.push(`…[${files.length - parts.length} older retros omitted — cap ${maxChars} chars]…`);
      break;
    }
    parts.push(`--- ${f} ---\n${body}`);
    total += body.length;
  }
  return parts.join("\n\n");
}

function buildRetroPrompt(session: LoadedSession, digest: string, priorRetros: string): string {
  const ruminate =
    priorRetros !== ""
      ? `

Prior retros — ruminate on these. They are your own earlier retrospectives; mine them for patterns that repeat across sessions. A promoted principle must cite the session ids that evidence it (from these retros or the transcript):

${priorRetros}`
      : "";
  return `Analyze this coding session and write its retrospective.

Session: ${session.sessionId} · provider ${session.provider} · model ${session.model} · ${session.messages.length} messages

Transcript digest:

${digest}${ruminate}

Write the retrospective now — the six section headings exactly as specified.`;
}

function missingSections(text: string): string[] {
  const lower = text.toLowerCase();
  return RETRO_SECTIONS.filter((s) => !lower.includes(`## ${s.toLowerCase()}`));
}

export async function runRetro(options: RetroOptions): Promise<RetroResult> {
  const { provider, cwd, config } = options;
  const sessionId = options.sessionId ?? listSessions(cwd)[0]?.sessionId;
  if (sessionId === undefined) return { status: "no-session" };
  const session = loadSession(cwd, sessionId);
  if (session === null) return { status: "no-session", reason: `session '${sessionId}' not found` };

  const digest = buildDigest(session.messages);
  const priorRetros = collectPriorRetros(cwd, undefined, sessionId);
  const messages = history.buildInitialMessages(buildRetroPrompt(session, digest, priorRetros));
  const turn = await runAgentTurn({
    provider,
    system: RETRO_SYSTEM,
    messages,
    tools: [],
    permissions: [],
    guards: new LoopGuards(config.fixLoop),
    runId: `retro-${sessionId}`,
    sessionId,
    ...(options.onEvent !== undefined ? { onEvent: options.onEvent } : {}),
  });

  if (turn.status !== "completed") {
    return { status: "failed", sessionId, reason: `retro turn did not complete (${turn.status})`, text: turn.replyText };
  }

  const text = turn.replyText;
  const missing = missingSections(text);
  if (missing.length > 0) {
    // Fail closed: no artifact without the required structure.
    return { status: "incomplete", sessionId, messageCount: session.messages.length, missingSections: missing, text };
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const fileName = `${stamp}-${sessionId}.md`;
  const dir = retrosDir(cwd);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, fileName);
  const header = `# Session retro — ${sessionId}\n\ngenerated: ${new Date().toISOString()} · provider: ${session.provider} · model: ${session.model} · messages: ${session.messages.length}\n\n`;
  fs.writeFileSync(filePath, `${header}${text}\n`, "utf8");
  return { status: "complete", sessionId, messageCount: session.messages.length, filePath, text };
}

// ── meditate: deterministic audit/prune of recorded principles ──────────

export type MeditateIssue = "unevidenced" | "duplicate" | "non-actionable" | "structural";

export interface MeditateFinding {
  file: string;
  issue: MeditateIssue;
  /** The principle line as recorded (list marker included). */
  principle: string;
  detail?: string;
}

/**
 * Keywords that mark a lesson as encodable — the constraint ladder routes these
 * to Environment fixes (a deterministic check), not the brain note: "Before
 * routing a learning to brain/, ask: can this be a lint rule, script, metadata
 * flag, or runtime check? If yes, encode it structurally and skip the brain
 * note."
 */
const STRUCTURAL_KEYWORDS = /\b(lint|hook|gate|script|flag|check|command)\b/i;

/** Bullet lines under `## Principles` (up to the next `##` heading). */
function principleLines(text: string): string[] {
  const lines = text.split("\n");
  const out: string[] = [];
  let inSection = false;
  for (const line of lines) {
    if (/^##\s/.test(line)) {
      inSection = /^##\s+principles\b/i.test(line);
      continue;
    }
    if (inSection && /^\s*[-*+]\s+\S/.test(line)) out.push(line.trim());
  }
  return out;
}

/**
 * Meditate — the deterministic half of the learning loop (thesis implication
 * 6: "A lean, precise brain outperforms a comprehensive but bloated one.").
 * Parses every `## Principles` section and checks each principle against the
 * promotion rules the retro system prompt states:
 *   - evidenced: cites 2+ session ids that EXIST in .shepherd/sessions/
 *     (fabricated ids do not count — fail closed);
 *   - independent: the same principle text is not recorded in 2+ retros;
 *   - actionable: carries a directive once the list marker is stripped;
 *   - structural: not encodable as a lint rule/script/metadata flag/runtime
 *     check — if it is, it belongs in Environment fixes, not the brain note.
 * Findings are debt: prune the principle or encode it structurally.
 */
export function meditateRetros(cwd: string): MeditateFinding[] {
  const dir = retrosDir(cwd);
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  const knownIds = new Set(listSessions(cwd).map((s) => s.sessionId));
  const findings: MeditateFinding[] = [];
  const seenText = new Map<string, string>(); // normalized principle → first file recording it
  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    for (const principle of principleLines(text)) {
      const normalized = principle.toLowerCase().replace(/\s+/g, " ").trim();
      // Independence: one lesson recorded twice is one lesson, not two.
      const first = seenText.get(normalized);
      if (first !== undefined) {
        findings.push({ file, issue: "duplicate", principle, detail: `same text already recorded in ${first}` });
        continue; // one finding per duplicate, not one per copy
      }
      seenText.set(normalized, file);
      // Evidence floor: 2+ cited session ids that exist.
      const cited = [...principle.matchAll(/[A-Za-z0-9][A-Za-z0-9_-]{7,}/g)].map((m) => m[0]);
      const uniqueCited = [...new Set(cited.filter((id) => knownIds.has(id)))];
      if (uniqueCited.length < 2) {
        findings.push({
          file,
          issue: "unevidenced",
          principle,
          detail: `cites ${uniqueCited.length} known session id(s) — promotion requires 2+ (fabricated ids do not count)`,
        });
        continue;
      }
      // Actionability: a directive once the list marker is stripped.
      const body = principle.replace(/^\s*[-*+]\s+/, "");
      if (!ACTIONABLE_LINE.test(body)) {
        findings.push({ file, issue: "non-actionable", principle, detail: "no directive — state what to do differently" });
        continue;
      }
      // Constraint ladder: encodable lessons belong in Environment fixes.
      const kw = STRUCTURAL_KEYWORDS.exec(body);
      if (kw !== null) {
        findings.push({
          file,
          issue: "structural",
          principle,
          detail: `"${kw[0]}" — encode it as a deterministic check (Environment fixes) and skip the brain note`,
        });
      }
    }
  }
  return findings;
}

// ── promoted principles reach coding sessions (learning loop, other side) ──

/** Cap for the principles section injected into a chat session's system prompt.
 * Lean by design — "a lean, precise brain outperforms a comprehensive but
 * bloated one" — meditate prunes debt, so the promoted set should stay small. */
export const PRINCIPLES_MAX_CHARS = 2_000;

/**
 * Load the PROMOTED principles from .shepherd/retros/ — meditate's audit rules,
 * inverted. A principle is injected into coding sessions only when it passes
 * every promotion rule the retro system prompt states:
 *   - actionable: carries a directive once the list marker is stripped;
 *   - constraint ladder first: NOT structurally encodable — a lesson that can
 *     be a lint rule, script, metadata flag, or runtime check belongs in
 *     Environment fixes, never in the injected brain note;
 *   - evidenced: cites 2+ session ids that EXIST in .shepherd/sessions/
 *     (fabricated ids do not count — fail closed);
 *   - independent: one lesson recorded twice is one lesson — the newest
 *     recording wins (files iterate newest-first, as in collectPriorRetros).
 *
 * Deterministic — no model calls — and never throws: a missing, unreadable, or
 * malformed retros directory yields "". Retro state must never break a chat
 * session.
 */
export function loadPromotedPrinciples(cwd: string, maxChars = PRINCIPLES_MAX_CHARS): string {
  try {
    const dir = retrosDir(cwd);
    if (!fs.existsSync(dir)) return "";
    // Newest first: filenames are ISO-stamped, so lexicographic descending is
    // chronological — the newest retros carry the most recent evidence.
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort().reverse();
    const knownIds = new Set(listSessions(cwd).map((s) => s.sessionId));
    const accepted: string[] = [];
    const seenText = new Set<string>();
    for (const file of files) {
      const text = fs.readFileSync(path.join(dir, file), "utf8");
      for (const principle of principleLines(text)) {
        const body = principle.replace(/^\s*[-*+]\s+/, "");
        if (!ACTIONABLE_LINE.test(body)) continue; // not actionable
        if (STRUCTURAL_KEYWORDS.test(body)) continue; // encodable → Environment fixes, not the brain note
        const cited = [...principle.matchAll(/[A-Za-z0-9][A-Za-z0-9_-]{7,}/g)].map((m) => m[0]);
        const uniqueCited = [...new Set(cited.filter((id) => knownIds.has(id)))];
        if (uniqueCited.length < 2) continue; // unevidenced — promotion requires 2+ known session ids
        const normalized = principle.toLowerCase().replace(/\s+/g, " ").trim();
        if (seenText.has(normalized)) continue; // duplicate — newest recording wins
        seenText.add(normalized);
        accepted.push(body);
      }
    }
    if (accepted.length === 0) return "";
    let total = 0;
    const parts: string[] = [];
    for (const p of accepted) {
      const line = `- ${p}`;
      if (total + line.length > maxChars) {
        parts.push(`…[${accepted.length - parts.length} principles omitted — cap ${maxChars} chars]…`);
        break;
      }
      parts.push(line);
      total += line.length;
    }
    return parts.join("\n");
  } catch {
    return ""; // retro state never breaks a session
  }
}
