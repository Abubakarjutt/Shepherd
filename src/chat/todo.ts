/**
 * todo — the agent's working checklist for multi-step tasks. Each call replaces
 * the whole list (no incremental append), which keeps the rendered list small
 * and the model's view of progress honest. The host can read the current list
 * via getTodos() without the model seeing it.
 */

import type { ToolExecutor } from "../tools/index";

export interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

const TODO_STATUSES = new Set(["pending", "in_progress", "completed"]);

export interface TodoTool {
  tool: ToolExecutor;
  /** Read a copy of the current list — host-side view, invisible to the model. */
  getTodos: () => TodoItem[];
  /** Empty the list — session.reset() calls this so /clear never leaves a stale checklist. */
  clearTodos: () => void;
}

export function createTodoTool(): TodoTool {
  let todos: TodoItem[] = [];
  const tool: ToolExecutor = {
    name: "todo",
    definition: {
      name: "todo",
      description:
        "Maintain the working todo list for a multi-step task. Each call REPLACES the entire list — always send the full updated list, not just the changed items. Keep exactly one item in_progress at a time; mark items completed as you finish them. Use it for tasks with 3+ steps; skip it for single-step requests.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          todos: {
            type: "array",
            items: {
              type: "object",
              properties: {
                content: { type: "string", description: "What needs to be done" },
                status: {
                  type: "string",
                  description: "One of: pending, in_progress, completed",
                },
              },
              required: ["content", "status"],
              additionalProperties: false,
            },
          },
        },
        required: ["todos"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown) {
      const rec = input as Record<string, unknown>;
      const raw = rec["todos"];
      if (!Array.isArray(raw)) return { content: "todos must be an array", isError: true };
      const next: TodoItem[] = [];
      for (let i = 0; i < raw.length; i++) {
        const item = raw[i] as Record<string, unknown>;
        if (typeof item !== "object" || item === null || Array.isArray(item)) {
          return { content: `todos[${i}] must be an object`, isError: true };
        }
        const content = typeof item["content"] === "string" ? item["content"].trim() : "";
        if (content === "") return { content: `todos[${i}].content must be a non-empty string`, isError: true };
        const status = item["status"];
        if (typeof status !== "string" || !TODO_STATUSES.has(status)) {
          return { content: `todos[${i}].status must be one of: pending, in_progress, completed`, isError: true };
        }
        next.push({ content, status: status as TodoItem["status"] });
      }
      todos = next;
      if (next.length === 0) return { content: "todo list cleared" };
      const done = next.filter((t) => t.status === "completed").length;
      const lines = next.map(
        (t) => `${t.status === "completed" ? "[x]" : t.status === "in_progress" ? "[>]" : "[ ]"} ${t.content}`
      );
      return { content: `todo list updated (${done}/${next.length} complete):\n${lines.join("\n")}` };
    },
  };
  return { tool, getTodos: () => [...todos], clearTodos: () => { todos = []; } };
}