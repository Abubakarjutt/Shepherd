/**
 * web_fetch tests — a LOCAL Bun.serve on 127.0.0.1 stands in for the web, so
 * the suite never makes live external calls. Covers: the private/local block
 * (the tool's security story), protocol validation, URL parsing, content-type
 * filtering, HTML stripping, the 50k truncation cap, HTTP errors, and JSON
 * passthrough.
 */

import { test, expect, beforeAll, afterAll } from "bun:test";
import { webFetchTool, MAX_FETCH_CHARS } from "../src/tools/webFetch";

const tool = webFetchTool();
const localTool = webFetchTool({ allowLocalHosts: true }); // tests-only escape hatch

let server: ReturnType<typeof Bun.serve> | null = null;
let baseUrl = "";

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/text") return new Response("hello world", { headers: { "content-type": "text/plain" } });
      if (path === "/html") {
        return new Response(
          "<html><head><style>body{color:red}</style><script>alert(1)</script></head>" +
            "<body><p>Hello   world</p><!-- a hidden note --></body></html>",
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (path === "/json") {
        return new Response(JSON.stringify({ ok: true, n: 42 }), { headers: { "content-type": "application/json" } });
      }
      if (path === "/binary") {
        return new Response(new Uint8Array([0, 1, 2, 3]), { headers: { "content-type": "application/octet-stream" } });
      }
      if (path === "/big") return new Response("x".repeat(60_000), { headers: { "content-type": "text/plain" } });
      if (path === "/missing") return new Response("not found", { status: 404 });
      return new Response("ok");
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server?.stop(true);
});

test("web_fetch: fetches text content from a local server when allowed", async () => {
  const result = await localTool.execute({ url: `${baseUrl}/text` });
  expect(result.isError).toBeUndefined();
  expect(String(result.content)).toContain("fetched");
  expect(String(result.content)).toContain("hello world");
});

test("web_fetch: strips HTML to readable text", async () => {
  const result = await localTool.execute({ url: `${baseUrl}/html` });
  expect(result.isError).toBeUndefined();
  const text = String(result.content);
  expect(text).toContain("Hello world");
  expect(text).not.toContain("alert"); // script content removed
  expect(text).not.toContain("color:red"); // style content removed
  expect(text).not.toContain("hidden note"); // comment removed
  expect(text).not.toContain("<p>"); // tags removed
});

test("web_fetch: JSON passes through as-is", async () => {
  const result = await localTool.execute({ url: `${baseUrl}/json` });
  expect(result.isError).toBeUndefined();
  expect(String(result.content)).toContain('"ok":true');
});

test("web_fetch: private/local addresses are blocked by default", async () => {
  const result = await tool.execute({ url: `${baseUrl}/text` });
  expect(result.isError).toBe(true);
  expect(String(result.content)).toContain("blocked");
  expect(String(result.content)).toContain("private or local address");
});

test("web_fetch: localhost and metadata addresses are blocked too", async () => {
  for (const url of ["http://localhost/x", "http://169.254.169.254/latest/meta-data/", "http://10.0.0.5/x"]) {
    const result = await tool.execute({ url });
    expect(result.isError).toBe(true);
    expect(String(result.content)).toContain("blocked");
  }
});

test("web_fetch: non-http protocols are rejected", async () => {
  const result = await tool.execute({ url: "ftp://example.com/file" });
  expect(result.isError).toBe(true);
  expect(String(result.content)).toContain("unsupported protocol");
});

test("web_fetch: malformed URLs are rejected", async () => {
  const result = await tool.execute({ url: "not a url" });
  expect(result.isError).toBe(true);
  expect(String(result.content)).toContain("invalid URL");
});

test("web_fetch: empty url is rejected", async () => {
  const result = await tool.execute({ url: "   " });
  expect(result.isError).toBe(true);
  expect(String(result.content)).toContain("url must be a non-empty string");
});

test("web_fetch: binary content-types are refused", async () => {
  const result = await localTool.execute({ url: `${baseUrl}/binary` });
  expect(result.isError).toBe(true);
  expect(String(result.content)).toContain("unsupported content-type");
});

test("web_fetch: oversized responses are truncated at the cap", async () => {
  const result = await localTool.execute({ url: `${baseUrl}/big` });
  expect(result.isError).toBeUndefined();
  const text = String(result.content);
  expect(text).toContain(`[truncated at ${MAX_FETCH_CHARS} chars]`);
  expect(text.length).toBeGreaterThanOrEqual(MAX_FETCH_CHARS);
  expect(text.length).toBeLessThanOrEqual(MAX_FETCH_CHARS + 200);
});

test("web_fetch: HTTP errors surface as fetch failures", async () => {
  const result = await localTool.execute({ url: `${baseUrl}/missing` });
  expect(result.isError).toBe(true);
  expect(String(result.content)).toContain("fetch failed: HTTP 404");
});