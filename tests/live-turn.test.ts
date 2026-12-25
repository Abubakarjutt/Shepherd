/** Reasoning effort and reasoning text over the OpenAI wire, and the /context argument. */

import { describe, expect, test } from "bun:test";
import { parseTokenCount } from "../src/chat/tui";
import { providerModels } from "../src/providers";
import { OpenAICompatProvider } from "../src/providers/openai";
import type { ShepherdConfig } from "../src/types";

const sse = (chunks: unknown[]): string => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";

async function run(effort: "low" | undefined, delta: Record<string, string>) {
  let body: Record<string, unknown> = {};
  const fetchImpl = (async (_url: string, init: { body: string }) => {
    body = JSON.parse(init.body) as Record<string, unknown>;
    return new Response(sse([{ choices: [{ delta }] }, { choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] }]));
  }) as unknown as typeof fetch;
  const provider = new OpenAICompatProvider({ model: "m", baseUrl: "http://x/v1", fetchImpl, ...(effort !== undefined ? { reasoningEffort: effort } : {}) });
  const thoughts: string[] = [];
  const result = await provider.step({
    system: "s",
    messages: [{ role: "user", content: "q" }],
    tools: [],
    onDelta: () => {},
    onThinking: (t) => thoughts.push(t),
  });
  return { body, thoughts, content: result.message.content };
}

describe("reasoning over the OpenAI wire", () => {
  test("sends reasoning_effort only when set", async () => {
    expect((await run("low", {})).body["reasoning_effort"]).toBe("low");
    expect("reasoning_effort" in (await run(undefined, {})).body).toBe(false);
  });

  test("shows either reasoning field and keeps it apart from the reply", async () => {
    for (const field of ["reasoning_content", "reasoning"]) {
      const out = await run(undefined, { [field]: "hmm" });
      expect(out.thoughts).toEqual(["hmm"]);
      expect(out.content.flatMap((b) => (b.type === "text" ? [b.text] : []))).toEqual(["hi"]);
    }
  });
});

test("a provider entry carries its configured effort", () => {
  const config = { providers: { local: { kind: "openai", baseUrl: "http://x/v1", reasoningEffort: "medium" } } } as unknown as ShepherdConfig;
  expect(providerModels(config, "local").reasoningEffort).toBe("medium");
});

test("/context takes a count or thousands", () => {
  expect(parseTokenCount("131072")).toBe(131072);
  expect(parseTokenCount("128k")).toBe(128000);
  for (const bad of ["", "12", "1.5k", "-1", "lots"]) expect(parseTokenCount(bad)).toBeUndefined();
});
