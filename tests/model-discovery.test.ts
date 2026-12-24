/** Asking OpenAI-compatible servers what they serve, and choosing from it. */

import { describe, expect, test } from "bun:test";
import { listServedModels } from "../src/providers/discovery";
import { modelListing, pickerWindow, pickModel, type ProviderModels } from "../src/chat/models";
import { providerModels } from "../src/providers";
import type { ShepherdConfig } from "../src/types";

const server = (status: number, body: unknown): typeof fetch =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("listServedModels", () => {
  test("reads ids and reported context windows", async () => {
    const fetchImpl = server(200, { data: [{ id: "a", context_length: 8192 }, { id: "b" }, {}] });
    expect(await listServedModels("http://x/v1/", undefined, fetchImpl)).toEqual([{ id: "a", contextWindow: 8192 }, { id: "b" }]);
  });

  test("says why when it cannot list", async () => {
    await expect(listServedModels("http://x/v1", undefined, server(500, {}))).rejects.toThrow("HTTP 500");
    await expect(listServedModels("http://x/v1", undefined, server(200, {}))).rejects.toThrow("no model list");
    const down = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    await expect(listServedModels("http://x/v1", undefined, down)).rejects.toThrow("not reachable");
  });
});

const groups: ProviderModels[] = [
  { provider: "splash", configured: "old", served: [{ id: "local/glimmer", contextWindow: 131072 }] },
  { provider: "ollama", configured: "gemma4:e4b", served: [{ id: "bge-m3:latest" }, { id: "gemma4:e4b" }] },
  { provider: "omlx", problem: "not reachable" },
];

describe("/model", () => {
  test("lists numbered models per provider and marks the current one", () => {
    const out = modelListing(groups, { provider: "ollama", model: "gemma4:e4b" });
    expect(out).toContain(" 1  local/glimmer");
    expect(out).toContain(" 3  gemma4:e4b   (current)");
    expect(out).toContain("omlx   not reachable");
  });

  test("picks by number, model id, provider, or provider and model", () => {
    const model = (arg: string) => {
      const r = pickModel(arg, groups);
      return "choice" in r ? `${r.choice.provider}/${r.choice.model}` : r.error;
    };
    expect(model("2")).toBe("ollama/bge-m3:latest");
    expect(model("local/glimmer")).toBe("splash/local/glimmer");
    expect(model("ollama")).toBe("ollama/gemma4:e4b"); // its configured model
    expect(model("splash")).toBe("splash/local/glimmer"); // configured one is gone
    expect(model("ollama bge-m3:latest")).toBe("ollama/bge-m3:latest");
    expect(model("omlx")).toContain("unavailable");
    expect(model("9")).toContain("no model number");
    expect(model("nope")).toContain("no model or provider");
  });
});

test("only OpenAI-compatible providers can be asked, with or without a configured model", () => {
  const config = {
    providers: { local: { kind: "openai", baseUrl: "http://x/v1" }, claude: {} },
  } as unknown as ShepherdConfig;
  expect(providerModels(config, "local").withModel?.("m").model).toBe("m");
  expect(providerModels(config, "claude").listModels).toBeUndefined();
});

test("the picker keeps the highlighted row in view", () => {
  expect(pickerWindow(0, 3)).toEqual({ start: 0, end: 3 });
  expect(pickerWindow(0, 30)).toEqual({ start: 0, end: 10 });
  expect(pickerWindow(15, 30)).toEqual({ start: 10, end: 20 });
  expect(pickerWindow(29, 30)).toEqual({ start: 20, end: 30 });
});
