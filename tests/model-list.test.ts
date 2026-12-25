/** Reading a server's model list (spec .shepherd/specs/model-list-fix.md). */
import { expect, test } from "bun:test";
import { listServedModels } from "../src/providers/discovery";

const served = (body: unknown) =>
  listServedModels("http://x/v1", undefined, (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch);

test("the standard list wins when a server sends both, as Splash does", async () => {
  const body = { object: "list", data: [{ id: "local/qwen4", context_length: 131072 }], models: [{ name: "local/qwen4" }] };
  expect(await served(body)).toEqual([{ id: "local/qwen4", contextWindow: 131072 }]);
});

test("a ChatGPT catalog, which has no data, is still read", async () => {
  expect(await served({ models: [{ slug: "a", visibility: "list" }, { slug: "b", visibility: "hide" }] })).toEqual([{ id: "a" }]);
});
