/**
 * record_procedure — the agent distills a REUSABLE PROCEDURE from what worked:
 * the situation a strategy applies to and the approach that solved it (R2).
 * Source "model" with session provenance. Procedure ids cover the record
 * timestamp, so re-recording identical content later appends a new record;
 * only a same-timestamp duplicate reports the existing id. Failures return
 * isError results, never thrown.
 *
 * The tool lives on the ChatSession toolset — chat, chat --print, and the
 * task runner reach it. Subagent children run on workspaceTools and do not
 * get it (harness-level procedures belong to the session, not the delegate).
 *
 * validateToolInput covers presence and type; the length caps are enforced
 * here (the shared validator does not check them).
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { ToolExecutor, ToolResult } from "../tools/index";
import { validateToolInput } from "../tools/index";
import { recordProcedure } from "../loop/learning";

const TASK_MAX = 200;
const APPROACH_MAX = 1000;

// Annotated so the literal "object"/"string" types survive inference — a
// standalone const would widen them and fail the BetaTool assignment.
const SCHEMA: Anthropic.Beta.BetaTool["input_schema"] = {
  type: "object",
  properties: {
    task: {
      type: "string",
      description: `The situation this procedure applies to — a short task signature a future run would search for (e.g. "a gate test that skips on a mutated line") — at most ${TASK_MAX} characters.`,
    },
    approach: {
      type: "string",
      description: `The reusable strategy that solved it, written so a future run can follow it (the concrete steps, not the outcome) — at most ${APPROACH_MAX} characters.`,
    },
  },
  required: ["task", "approach"],
  additionalProperties: false,
};

export function createRecordProcedureTool(cwd: string, sessionId: string): ToolExecutor {
  const tool: ToolExecutor = {
    name: "record_procedure",
    definition: {
      name: "record_procedure",
      description:
        "Record a REUSABLE PROCEDURE distilled from what WORKED — the situation a strategy applies to and the approach that solved it, so a future run facing the same kind of task can retrieve and apply it. Record the concrete steps, not just the outcome. Returns the procedure id; identical content recorded later appends a new record, so record further variations instead of repeating a procedure.",
      strict: true,
      input_schema: SCHEMA,
    },
    async execute(input: unknown): Promise<ToolResult> {
      const invalid = validateToolInput(SCHEMA, input);
      if (invalid !== null) return { content: invalid, isError: true };
      const rec = input as Record<string, unknown>;
      const task = rec["task"];
      const approach = rec["approach"];
      if (typeof task !== "string" || task.trim() === "" || task.length > TASK_MAX) {
        return { content: `task must be a non-empty string of at most ${TASK_MAX} characters`, isError: true };
      }
      if (typeof approach !== "string" || approach.trim() === "" || approach.length > APPROACH_MAX) {
        return { content: `approach must be a non-empty string of at most ${APPROACH_MAX} characters`, isError: true };
      }
      try {
        const out = recordProcedure(cwd, {
          source: "model",
          task: task.trim(),
          approach: approach.trim(),
          sessionId,
        });
        if (out.duplicate) {
          return { content: `already recorded as ${out.record.id} — identical procedure content is already in the journal` };
        }
        return { content: `recorded procedure ${out.record.id} (${task.trim()}) — it will be retrieved for future runs facing a matching task` };
      } catch (err) {
        return { content: `failed to record procedure (${err instanceof Error ? err.message : String(err)})`, isError: true };
      }
    },
  };
  return tool;
}