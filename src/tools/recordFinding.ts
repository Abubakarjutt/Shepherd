/**
 * record_finding — the agent journals SHORTCOMINGS OF THE HARNESS itself: a
 * bug, a missing capability, or a gap hit while working (R4). Source "model"
 * with session provenance. Journal ids cover the record timestamp, so
 * re-recording identical content later appends a new occurrence (recurrence
 * counts it); only a same-timestamp duplicate reports the existing id.
 * Failures return isError results, never thrown.
 *
 * The tool lives on the ChatSession toolset — chat, chat --print, and the
 * task runner reach it. Subagent children run on workspaceTools and do not
 * get it (harness-level findings belong to the session, not the delegate).
 *
 * validateToolInput covers presence and type; the enum and the length caps are
 * enforced here (the shared validator does not check them).
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { ToolExecutor, ToolResult } from "../tools/index";
import { validateToolInput } from "../tools/index";
import { recordFinding, type FindingKind } from "../loop/learning";

const KINDS = new Set<string>(["bug", "shortcoming", "gap"]);
const COMPONENT_MAX = 80;
const SUMMARY_MAX = 300;
const EVIDENCE_MAX = 2000;

// Annotated so the literal "object"/"string" types survive inference — a
// standalone const would widen them and fail the BetaTool assignment.
const SCHEMA: Anthropic.Beta.BetaTool["input_schema"] = {
  type: "object",
  properties: {
    kind: {
      type: "string",
      enum: ["bug", "shortcoming", "gap"],
      description: "bug: the harness malfunctioned. shortcoming: it worked but fell short. gap: a capability it lacks.",
    },
    component: {
      type: "string",
      description: `The harness component at fault (e.g. "chat", "gate", "tools/bash") — at most ${COMPONENT_MAX} characters.`,
    },
    summary: {
      type: "string",
      description: `One-line statement of the harness defect — at most ${SUMMARY_MAX} characters.`,
    },
    evidence: {
      type: "string",
      description: `The concrete observation: what you expected, what happened, and when — at most ${EVIDENCE_MAX} characters.`,
    },
  },
  required: ["kind", "component", "summary", "evidence"],
  additionalProperties: false,
};

export function createRecordFindingTool(cwd: string, sessionId: string): ToolExecutor {
  const tool: ToolExecutor = {
    name: "record_finding",
    definition: {
      name: "record_finding",
      description:
        "Record a SHORTCOMING OF THE HARNESS itself — a bug, a missing capability, or a gap you hit while working (e.g. a tool that fails, a guard that misfires, a prompt that misleads). Do NOT record problems with the user's project — those are the user's work, not harness defects. Include the concrete observation as evidence (what you expected, what happened). Returns the finding id; identical content recorded later appends a new occurrence (recurrence counts them), so record further evidence instead of repeating a finding.",
      strict: true,
      input_schema: SCHEMA,
    },
    async execute(input: unknown): Promise<ToolResult> {
      const invalid = validateToolInput(SCHEMA, input);
      if (invalid !== null) return { content: invalid, isError: true };
      const rec = input as Record<string, unknown>;
      const kind = rec["kind"];
      const component = rec["component"];
      const summary = rec["summary"];
      const evidence = rec["evidence"];
      if (typeof kind !== "string" || !KINDS.has(kind)) {
        return { content: "kind must be one of: bug, shortcoming, gap", isError: true };
      }
      if (typeof component !== "string" || component.trim() === "" || component.length > COMPONENT_MAX) {
        return { content: `component must be a non-empty string of at most ${COMPONENT_MAX} characters`, isError: true };
      }
      if (typeof summary !== "string" || summary.trim() === "" || summary.length > SUMMARY_MAX) {
        return { content: `summary must be a non-empty string of at most ${SUMMARY_MAX} characters`, isError: true };
      }
      if (typeof evidence !== "string" || evidence.trim() === "" || evidence.length > EVIDENCE_MAX) {
        return { content: `evidence must be a non-empty string of at most ${EVIDENCE_MAX} characters`, isError: true };
      }
      try {
        const out = recordFinding(cwd, {
          source: "model",
          kind: kind as FindingKind,
          component: component.trim(),
          summary: summary.trim(),
          evidence: evidence.trim(),
          sessionId,
        });
        if (out.duplicate) {
          return { content: `already recorded as ${out.record.id} — identical finding content is already in the journal` };
        }
        return { content: `recorded finding ${out.record.id} (${kind}, ${component.trim()}) — it will appear in the harness learnings report` };
      } catch (err) {
        return { content: `failed to record finding (${err instanceof Error ? err.message : String(err)})`, isError: true };
      }
    },
  };
  return tool;
}