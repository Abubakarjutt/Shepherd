/**
 * Question + todo tool tests — pure unit tests, no filesystem, no network.
 *
 * question: the host seam receives the request and its answer becomes the tool
 * result; execute-level input guards; seam failures and empty answers surface
 * as errors the model can react to.
 *
 * todo: whole-list replacement semantics, the rendered checklist (done count +
 * [x]/[>]/[ ] markers), the host-side getTodos() copy, and input validation
 * (status whitelist, non-empty content, object items).
 */

import { test, expect } from "bun:test";
import { createQuestionTool } from "../src/chat/question";
import { createTodoTool } from "../src/chat/todo";
import type { QuestionRequest } from "../src/types";

// ── question ───────────────────────────────────────────────────────────

test("question: the seam receives the request and the answer becomes the result", async () => {
  // Array capture: a `let` assigned inside the seam closure narrows to `never`
  // at the read site under TS's control-flow analysis — push into an array instead.
  const seen: QuestionRequest[] = [];
  const tool = createQuestionTool({
    ask: async (req) => {
      seen.push(req);
      return `you said: ${req.question}`;
    },
  });
  const result = await tool.execute({ question: "which database?" });
  expect(result.isError).toBeUndefined();
  expect(String(result.content)).toBe("you said: which database?");
  expect(seen[0]?.question).toBe("which database?");
  expect(seen[0]?.options).toBeUndefined(); // no options → free-form request shape
});

test("question: options are forwarded when provided", async () => {
  const seen: QuestionRequest[] = [];
  const tool = createQuestionTool({ ask: async (req) => { seen.push(req); return "postgres"; } });
  await tool.execute({ question: "which database?", options: ["postgres", "sqlite"] });
  expect(seen[0]?.options).toEqual(["postgres", "sqlite"]);
});

test("question: empty question is rejected", async () => {
  const tool = createQuestionTool({ ask: async () => "unused" });
  const result = await tool.execute({ question: "   " });
  expect(result.isError).toBe(true);
  expect(String(result.content)).toBe("question must be a non-empty string");
});

test("question: invalid options are rejected", async () => {
  const tool = createQuestionTool({ ask: async () => "unused" });
  const bad = await tool.execute({ question: "q?", options: ["ok", ""] });
  expect(bad.isError).toBe(true);
  expect(String(bad.content)).toBe("options must be null or an array of non-empty strings");
  const notArray = await tool.execute({ question: "q?", options: "postgres" });
  expect(notArray.isError).toBe(true);
});

test("question: a throwing seam surfaces as an error result", async () => {
  const tool = createQuestionTool({ ask: async () => { throw new Error("boom"); } });
  const result = await tool.execute({ question: "q?" });
  expect(result.isError).toBe(true);
  expect(String(result.content)).toContain("question failed: boom");
});

test("question: an empty answer is reported, not silently passed", async () => {
  const tool = createQuestionTool({ ask: async () => "   " });
  const result = await tool.execute({ question: "q?" });
  expect(result.isError).toBe(true);
  expect(String(result.content)).toBe("(the user provided no answer)");
});

// ── todo ───────────────────────────────────────────────────────────────

test("todo: each call replaces the whole list and renders the checklist", async () => {
  const { tool, getTodos } = createTodoTool();
  const first = await tool.execute({
    todos: [
      { content: "read the config", status: "completed" },
      { content: "patch the parser", status: "in_progress" },
      { content: "run the tests", status: "pending" },
    ],
  });
  expect(first.isError).toBeUndefined();
  const text = String(first.content);
  expect(text).toContain("todo list updated (1/3 complete)");
  expect(text).toContain("[x] read the config");
  expect(text).toContain("[>] patch the parser");
  expect(text).toContain("[ ] run the tests");
  expect(getTodos().length).toBe(3);

  // Whole-list replacement: the second call wipes the first.
  const second = await tool.execute({ todos: [{ content: "fresh start", status: "pending" }] });
  expect(String(second.content)).toContain("(0/1 complete)");
  expect(getTodos()).toEqual([{ content: "fresh start", status: "pending" }]);
});

test("todo: getTodos returns a copy — mutating it cannot corrupt session state", async () => {
  const { tool, getTodos } = createTodoTool();
  await tool.execute({ todos: [{ content: "a", status: "pending" }] });
  const view = getTodos();
  view.push({ content: "injected", status: "pending" });
  expect(getTodos().length).toBe(1);
});

test("todo: clearing with an empty list", async () => {
  const { tool, getTodos } = createTodoTool();
  await tool.execute({ todos: [{ content: "a", status: "pending" }] });
  const cleared = await tool.execute({ todos: [] });
  expect(String(cleared.content)).toBe("todo list cleared");
  expect(getTodos()).toEqual([]);
});

test("todo: clearTodos empties the list — session.reset relies on this", async () => {
  const { tool, getTodos, clearTodos } = createTodoTool();
  await tool.execute({ todos: [{ content: "a", status: "pending" }, { content: "b", status: "in_progress" }] });
  expect(getTodos().length).toBe(2);
  clearTodos();
  expect(getTodos()).toEqual([]);
});

test("todo: invalid items are rejected with indexed messages", async () => {
  const { tool } = createTodoTool();
  const notArray = await tool.execute({ todos: "nope" });
  expect(notArray.isError).toBe(true);
  expect(String(notArray.content)).toBe("todos must be an array");

  const notObject = await tool.execute({ todos: ["plain string"] });
  expect(notObject.isError).toBe(true);
  expect(String(notObject.content)).toBe("todos[0] must be an object");

  const emptyContent = await tool.execute({ todos: [{ content: "  ", status: "pending" }] });
  expect(emptyContent.isError).toBe(true);
  expect(String(emptyContent.content)).toBe("todos[0].content must be a non-empty string");

  const badStatus = await tool.execute({ todos: [{ content: "x", status: "done" }] });
  expect(badStatus.isError).toBe(true);
  expect(String(badStatus.content)).toBe("todos[0].status must be one of: pending, in_progress, completed");
});