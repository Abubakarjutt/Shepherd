/**
 * M6 session persistence: an append-only JSONL event log per session under
 * `.shepherd/sessions/<sessionId>.jsonl` in the workspace. Resume replays the
 * log to reconstruct the conversation; a `session.compact` marker carries the
 * replacement history so compaction survives restarts, and `session.reset`
 * starts the replay over.
 *
 * C7 checkpoints: a `session.checkpoint` marker snapshots the CURRENT replayed
 * messages (exact pre-turn state by event order — the marker precedes the
 * message events it guards), and a `session.rewind` marker restores a deep
 * copy of the looked-up checkpoint; an unknown checkpointId fails closed.
 * `session.reset` clears both messages and the checkpoint map.
 *
 * D5 session fork: a `session.fork` marker makes the fork's log SELF-CONTAINED —
 * replay REPLACES the history with the carried messages (the session.compact
 * mechanism), so a forked session resumes standalone under its own id while
 * the parent's log stays untouched. Checkpoints are not carried: the fork's
 * store starts at the fork point.
 *
 * Persistence is opt-in (ChatSession only writes when `persist` is set) and
 * best-effort: a write failure logs and never kills the turn.
 */

import type { IntentEntry } from "../permissions/autoMode";
import * as fs from "node:fs";
import * as path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import type { CompactionMode } from "../types";
import type { TurnStatus } from "../loop/step";
import { MAX_CHECKPOINTS, type CheckpointEntry } from "./checkpoints";

export type SessionLogEvent =
  /** auto mode: something the person said or refused. */
  | { type: "session.intent"; entry: IntentEntry; at: string }
  | {
      type: "session.start";
      sessionId: string;
      runId: string;
      provider: string;
      model: string;
      cwd: string;
      at: string;
    }
  | { type: "message"; message: Anthropic.Beta.BetaMessageParam; at: string }
  | { type: "session.compact"; messages: Anthropic.Beta.BetaMessageParam[]; mode?: CompactionMode; at: string }
  /** D5: the conversation was forked — replay replaces the history with the carried messages (self-contained fork log). */
  | { type: "session.fork"; parentId: string; messages: Anthropic.Beta.BetaMessageParam[]; intent?: IntentEntry[]; at: string }
  /** C7: a checkpoint was captured — replay snapshots the current messages here. */
  | { type: "session.checkpoint"; checkpointId: string; preview?: string; at: string }
  /** C7: history was rewound to a checkpoint — replay restores that snapshot. */
  | { type: "session.rewind"; checkpointId: string; at: string }
  | { type: "session.reset"; at: string }
  /** turn-end-events: the settled outcome of a turn — an informational marker (carries no replay state) recording why the turn ended. */
  | { type: "turn.end"; status: TurnStatus; reason?: string; at: string };

export interface LoadedSession {
  sessionId: string;
  provider: string;
  model: string;
  /** Conversation history after the last reset/compact/rewind marker. */
  messages: Anthropic.Beta.BetaMessageParam[];
  /**
   * Reconstructed checkpoints (insertion order, newest MAX_CHECKPOINTS), each
   * carrying its snapshot messages — resumeFrom carries them into the new
   * session so /resume and --resume keep rewinding across restarts (R6).
   */
  checkpoints: CheckpointEntry[];
  /** What the person said, for auto mode. */
  intent: IntentEntry[];
}

export interface SessionSummary {
  sessionId: string;
  /** File mtime, ISO — newest-first listing order. */
  updatedAt: string;
  provider: string;
  model: string;
  messageCount: number;
}

/** Session ids are filesystem-safe: letters/digits/underscore/hyphen, must start alphanumeric. */
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function sessionsDir(cwd: string): string {
  return path.join(cwd, ".shepherd", "sessions");
}

function sessionFile(cwd: string, sessionId: string): string {
  if (!SESSION_ID_RE.test(sessionId)) {
    throw new Error(`invalid session id '${sessionId}' — must match ${String(SESSION_ID_RE)}`);
  }
  return path.join(sessionsDir(cwd), `${sessionId}.jsonl`);
}

const now = (): string => new Date().toISOString();

/** Append one event. Creates the sessions directory on first write. */
export function appendSessionEvent(cwd: string, sessionId: string, event: SessionLogEvent): void {
  const file = sessionFile(cwd, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(event)}\n`);
}

/**
 * Replay a session log. Corrupted lines fail loudly (a silently truncated
 * resume would be worse than an error). Returns null when the log doesn't exist.
 */
export function loadSession(cwd: string, sessionId: string): LoadedSession | null {
  const file = sessionFile(cwd, sessionId);
  if (!fs.existsSync(file)) return null;

  let provider = "";
  let model = "";
  let messages: Anthropic.Beta.BetaMessageParam[] = [];
  /** C7: reconstructed checkpoints, insertion order — a checkpoint event
   *  snapshots the CURRENT messages here (the marker precedes the message
   *  events it guards, so the snapshot IS the exact pre-turn state). */
  let checkpoints: CheckpointEntry[] = [];
  let intent: IntentEntry[] = [];

  const lines = fs.readFileSync(file, "utf8").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined || line.trim() === "") continue;
    let rec: unknown;
    try {
      rec = JSON.parse(line);
    } catch {
      throw new Error(`session log ${file} line ${i + 1} is corrupt — not valid JSON`);
    }
    if (typeof rec !== "object" || rec === null) {
      throw new Error(`session log ${file} line ${i + 1} is corrupt — not a JSON object`);
    }
    const type = (rec as { type?: unknown }).type;
    if (typeof type !== "string") {
      throw new Error(`session log ${file} line ${i + 1} is corrupt — missing event type`);
    }
    switch (type) {
      case "session.start": {
        const start = rec as { provider?: unknown; model?: unknown };
        provider = typeof start.provider === "string" ? start.provider : provider;
        model = typeof start.model === "string" ? start.model : model;
        break;
      }
      case "message": {
        messages.push((rec as { message: Anthropic.Beta.BetaMessageParam }).message);
        break;
      }
      case "session.intent": {
        const entry = (rec as { entry?: unknown }).entry;
        if (typeof entry !== "object" || entry === null) {
          throw new Error(`session log ${file} line ${i + 1}: corrupt — session.intent missing entry`);
        }
        intent.push(entry as IntentEntry);
        break;
      }
      case "session.compact": {
        messages = [...(rec as { messages: Anthropic.Beta.BetaMessageParam[] }).messages];
        break;
      }
      // D5: the fork's log is self-contained — replay replaces the history with
      // the carried messages (the session.compact mechanism), so the fork
      // resumes standalone. Fail-closed on a corrupt marker: parentId must be a
      // non-empty string and messages an array. Checkpoints are NOT carried —
      // the fork's store starts at the fork point (the first post-fork capture
      // IS the fork state).
      case "session.fork": {
        const fk = rec as { parentId?: unknown; messages?: unknown };
        if (typeof fk.parentId !== "string" || fk.parentId === "") {
          throw new Error(`session log ${file} line ${i + 1}: corrupt — session.fork missing parentId`);
        }
        if (!Array.isArray(fk.messages)) {
          throw new Error(`session log ${file} line ${i + 1}: corrupt — session.fork messages must be an array`);
        }
        messages = [...(fk.messages as Anthropic.Beta.BetaMessageParam[])];
        const said = (rec as { intent?: unknown }).intent;
        intent = Array.isArray(said) ? [...(said as IntentEntry[])] : [];
        break;
      }
      // C7: snapshot the current replayed messages — fail-closed on a missing
      // checkpointId (a marker without an identity could never be rewound to).
      case "session.checkpoint": {
        const cp = rec as { checkpointId?: unknown; preview?: unknown; at?: unknown };
        if (typeof cp.checkpointId !== "string" || cp.checkpointId === "") {
          throw new Error(`session log ${file} line ${i + 1}: corrupt — session.checkpoint missing checkpointId`);
        }
        checkpoints.push({
          checkpointId: cp.checkpointId,
          at: typeof cp.at === "string" ? cp.at : "",
          preview: typeof cp.preview === "string" ? cp.preview : "",
          messages: structuredClone(messages),
        });
        break;
      }
      // C7: restore the looked-up checkpoint — fail-closed on an unknown id,
      // like every other corrupt-log case. The checkpoint map keeps every
      // entry: rewound checkpoints stay rewritable (rewinding is reversible).
      case "session.rewind": {
        const rw = rec as { checkpointId?: unknown };
        if (typeof rw.checkpointId !== "string" || rw.checkpointId === "") {
          throw new Error(`session log ${file} line ${i + 1}: corrupt — session.rewind missing checkpointId`);
        }
        const target = checkpoints.find((c) => c.checkpointId === rw.checkpointId);
        if (target === undefined) {
          throw new Error(`session log ${file} line ${i + 1}: rewind marker names unknown checkpoint '${rw.checkpointId}'`);
        }
        messages = structuredClone(target.messages);
        break;
      }
      case "session.reset": {
        messages = [];
        checkpoints = []; // C7: checkpoints belonged to the cleared conversation
        intent = [];
        break;
      }
      // turn-end-events: informational marker — carries no replay state, so it is
      // ignored unconditionally; a malformed shape carries nothing and never
      // fails the replay (unlike the state-carrying markers above).
      case "turn.end":
        break;
      default:
        throw new Error(`session log ${file} line ${i + 1}: unknown event type '${type}'`);
    }
  }

  // C7: the same cap the in-memory store enforces — newest MAX_CHECKPOINTS survive.
  return { sessionId, provider, model, messages, checkpoints: checkpoints.slice(-MAX_CHECKPOINTS), intent };
}

/**
 * List saved sessions, newest-first (file mtime). A corrupt log is skipped
 * here — listing is a selection aid; explicit /resume still fails loudly via
 * loadSession.
 */
export function listSessions(cwd: string): SessionSummary[] {
  const dir = sessionsDir(cwd);
  if (!fs.existsSync(dir)) return [];
  const out: SessionSummary[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    const sessionId = name.slice(0, -".jsonl".length);
    if (!SESSION_ID_RE.test(sessionId)) continue;
    let loaded: LoadedSession | null;
    try {
      loaded = loadSession(cwd, sessionId);
    } catch {
      continue;
    }
    if (loaded === null) continue;
    const stat = fs.statSync(path.join(dir, name));
    out.push({
      sessionId,
      updatedAt: stat.mtime.toISOString(),
      provider: loaded.provider,
      model: loaded.model,
      messageCount: loaded.messages.length,
    });
  }
  out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return out;
}