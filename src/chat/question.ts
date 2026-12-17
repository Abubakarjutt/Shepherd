/**
 * question — lets the agent ask the user a direct question mid-task. The host
 * seam (TUI, print-mode driver) answers it; a headless session that passes no
 * seam simply doesn't get this tool, so the agent never waits on an answer
 * that can never come.
 */

import type { ToolExecutor } from "../tools/index";
import type { QuestionRequest } from "../types";

export interface QuestionToolOptions {
  /** Host seam: presents the question and returns the user's answer. */
  ask: (request: QuestionRequest) => Promise<string>;
}

export function createQuestionTool(options: QuestionToolOptions): ToolExecutor {
  return {
    name: "question",
    definition: {
      name: "question",
      description:
        "Ask the user a question when you genuinely need their decision, preference, or missing information to proceed — do not use it for things you can determine yourself. When the answer is a choice, provide 2-5 concise options; pass null options for a free-form question. The user's answer is returned as this tool's result.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          question: { type: "string", description: "The question to ask the user" },
          options: {
            type: ["array", "null"],
            items: { type: "string" },
            description: "2-5 concise answer options, or null for a free-form question",
          },
        },
        required: ["question", "options"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown) {
      const rec = input as Record<string, unknown>;
      const question = typeof rec["question"] === "string" ? rec["question"].trim() : "";
      if (question === "") return { content: "question must be a non-empty string", isError: true };
      const rawOptions = rec["options"];
      let opts: string[] | undefined;
      if (rawOptions !== null && rawOptions !== undefined) {
        if (!Array.isArray(rawOptions) || rawOptions.some((o) => typeof o !== "string" || o.trim() === "")) {
          return { content: "options must be null or an array of non-empty strings", isError: true };
        }
        opts = rawOptions as string[];
      }
      let answer: string;
      try {
        answer = await options.ask({ question, ...(opts !== undefined ? { options: opts } : {}) });
      } catch (err) {
        return { content: `question failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
      const trimmed = answer.trim();
      if (trimmed === "") return { content: "(the user provided no answer)", isError: true };
      return { content: trimmed };
    },
  };
}