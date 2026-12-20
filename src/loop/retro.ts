/**
 * Session retrospectives (thesis implication 6 — the learning loop): "Shepherd
 * persists session state but has no cross-session learning artifact."
 *
 * A retro reads the persisted session log (.shepherd/sessions/<id>.jsonl),
 * digests the transcript, and has the model write a structured retrospective
 * into .shepherd/retros/. The artifact is facts-only: observed failures, root
 * causes, skill proposals (each with the evidence that motivates it), and
 * environment fixes (deterministic checks — a constraint with a command beats
 * a constraint with a paragraph).
 *
 * Fail-closed on structure: the harness validates the five required section
 * headings itself. An incomplete retro is NOT written — a retrospective that
 * claims structure it doesn't have is worse than none. The text still goes to
 * the caller for human review.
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

Your reply must contain exactly these five section headings, in this order:
## What happened
## What failed
## Root causes
## Skill proposals
## Environment fixes

## What happened — the session's goal and what was done, one paragraph, factual.
## What failed — observed failures from the digest (errors, rejected gates, wrong turns). Write "none observed" if there were genuinely none.
## Root causes — why the failures happened, grounded in the digest. Write "none" if nothing failed.
## Skill proposals — for each: the skill name, the proposed edit, and the observed evidence that motivates it. Skill edits must be built from observed failures, not guesses. Write "none" if no skill edit is warranted — a proposal without evidence is noise.
## Environment fixes — deterministic checks that would have caught the failure earlier (hooks, lint rules, permissions, gate stages). A constraint with a command beats a constraint with a paragraph. Write "none" if nothing applies.`;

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

function buildRetroPrompt(session: LoadedSession, digest: string): string {
  return `Analyze this coding session and write its retrospective.

Session: ${session.sessionId} · provider ${session.provider} · model ${session.model} · ${session.messages.length} messages

Transcript digest:

${digest}

Write the retrospective now — the five section headings exactly as specified.`;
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
  const messages = history.buildInitialMessages(buildRetroPrompt(session, digest));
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
