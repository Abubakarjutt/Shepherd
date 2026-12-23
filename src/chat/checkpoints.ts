/**
 * C7 conversation checkpoints: a bounded in-memory store of pre-turn history
 * snapshots that `/rewind` restores in place. Only the interactive chat wires
 * the store (the `checkpoints` option on ChatSession) — print mode, the task
 * runner, and subagents never enable it, so they never capture.
 *
 * Durability lives in the session log (persistence.ts): capture appends a
 * `session.checkpoint` marker and rewind a `session.rewind` marker; replay
 * reconstructs the snapshots from event order — the marker precedes the
 * message events it guards, so the snapshot taken at the marker IS the exact
 * pre-turn state. No sidecar file, no verbatim message dumps.
 *
 * Captures are best-effort: a failure logs loudly and skips — never kills
 * the turn. Snapshots are deep copies (structuredClone), so later mutations
 * of the live history can't corrupt them, and a rewind restores a FRESH deep
 * copy — the checkpoint itself stays in the store, so rewinding is
 * reversible (rewind again to the same id).
 */

import type Anthropic from "@anthropic-ai/sdk";

/** One captured snapshot: the identity + preview shown in listings, and the deep-copied history. */
export interface CheckpointEntry {
  checkpointId: string;
  /** ISO timestamp of the capture. */
  at: string;
  /** Single-line preview of the captured state (see previewOf). */
  preview: string;
  /** The captured history — a deep copy taken at capture time. */
  messages: Anthropic.Beta.BetaMessageParam[];
}

/** Newest-first store cap: older checkpoints are pruned by insertion order. */
export const MAX_CHECKPOINTS = 20;

/** Preview text cap — longer previews are truncated with an ellipsis. */
const PREVIEW_MAX = 80;

const now = (): string => new Date().toISOString();

/** Collapse whitespace (the listing renders one line per checkpoint) and truncate with an ellipsis. */
function oneLine(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > PREVIEW_MAX ? `${collapsed.slice(0, PREVIEW_MAX)}…` : collapsed;
}

/**
 * The deterministic preview of a captured state: the truncated text of the
 * LAST message carrying text (string content or a text block), "(attachment)"
 * when no message has text but the last one carries an image block, and
 * "(empty conversation)" when the snapshot is empty. Never throws.
 */
export function previewOf(messages: readonly Anthropic.Beta.BetaMessageParam[]): string {
  if (messages.length === 0) return "(empty conversation)";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m === undefined) continue;
    const content = m.content;
    if (typeof content === "string") return oneLine(content);
    if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block !== "object" || block === null) continue;
        const b = block as { type?: unknown; text?: unknown };
        if (b.type === "text" && typeof b.text === "string" && b.text !== "") return oneLine(b.text);
      }
    }
  }
  // No text anywhere — an image-only trailing state still identifies itself.
  const last = messages[messages.length - 1];
  const content = last?.content;
  if (
    Array.isArray(content) &&
    content.some((b) => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "image")
  ) {
    return "(attachment)";
  }
  return "(non-text state)";
}

/**
 * The bounded checkpoint store. Insertion order is oldest-first; `list()`
 * returns newest-first (the listing/selection order `/checkpoints` and
 * `/rewind <n>` use). Past MAX_CHECKPOINTS the oldest entries are pruned.
 */
export class CheckpointStore {
  private entries: CheckpointEntry[] = [];

  /** Snapshot `messages` (deep copy), prune past the cap, and record the entry. */
  capture(messages: readonly Anthropic.Beta.BetaMessageParam[]): CheckpointEntry {
    const entry: CheckpointEntry = {
      checkpointId: crypto.randomUUID(),
      at: now(),
      preview: previewOf(messages),
      messages: structuredClone([...messages]),
    };
    this.entries.push(entry);
    if (this.entries.length > MAX_CHECKPOINTS) this.entries.splice(0, this.entries.length - MAX_CHECKPOINTS);
    return entry;
  }

  /** Newest-first copy — safe to render/select from; mutating it never touches the store. */
  list(): CheckpointEntry[] {
    return [...this.entries].reverse();
  }

  /** The entry for an id, or undefined when the checkpoint is unknown/pruned. */
  get(checkpointId: string): CheckpointEntry | undefined {
    return this.entries.find((e) => e.checkpointId === checkpointId);
  }

  /** Drop every checkpoint (reset: they belonged to the cleared conversation). */
  clear(): void {
    this.entries = [];
  }

  /**
   * Rehydrate from a resumed session's reconstructed checkpoints (R6): each
   * entry is deep-copied again — the loaded snapshots are fresh per load but
   * the store must not alias them — and the same cap/prune rules apply
   * (newest MAX_CHECKPOINTS survive).
   */
  rehydrate(entries: readonly CheckpointEntry[]): void {
    for (const e of entries) {
      this.entries.push({
        checkpointId: e.checkpointId,
        at: e.at,
        preview: e.preview,
        messages: structuredClone(e.messages),
      });
    }
    if (this.entries.length > MAX_CHECKPOINTS) this.entries.splice(0, this.entries.length - MAX_CHECKPOINTS);
  }
}