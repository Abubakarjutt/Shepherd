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
let port = 0;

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
      if (path === "/secret") return new Response("internal secret data", { headers: { "content-type": "text/plain" } });
      if (path === "/redirect") return new Response(null, { status: 302, headers: { location: "/text" } });
      if (path === "/redirect2") return new Response(null, { status: 302, headers: { location: "/redirect" } });
      if (path === "/loop") return new Response(null, { status: 302, headers: { location: "/loop" } });
      if (path === "/redirect-ftp") return new Response(null, { status: 302, headers: { location: "ftp://example.com/file" } });
      if (path === "/redirect-noloc") return new Response(null, { status: 302 });
      return new Response("ok");
    },
  });
  port = server.port ?? 0; // Bun always assigns the OS-chosen port at runtime
  baseUrl = `http://127.0.0.1:${port}`;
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

// ── redirect handling (manual loop, per-hop re-validation) ──────────────

test("web_fetch: follows redirects to the final content", async () => {
  const result = await localTool.execute({ url: `${baseUrl}/redirect` });
  expect(result.isError).toBeUndefined();
  const text = String(result.content);
  expect(text).toContain("hello world");
  expect(text).toContain("/text"); // the final URL is reported, not the redirect origin
});

test("web_fetch: follows multi-hop redirect chains", async () => {
  const result = await localTool.execute({ url: `${baseUrl}/redirect2` });
  expect(result.isError).toBeUndefined();
  expect(String(result.content)).toContain("hello world");
});

test("web_fetch: redirect loops are cut off at the hop cap", async () => {
  const result = await localTool.execute({ url: `${baseUrl}/loop` });
  expect(result.isError).toBe(true);
  expect(String(result.content)).toContain("too many redirects");
});

test("web_fetch: protocol is re-validated at every redirect hop", async () => {
  // The first hop is http (fine); the Location points at ftp://, which the
  // second hop's protocol check must reject BEFORE any fetch of the target.
  const result = await localTool.execute({ url: `${baseUrl}/redirect-ftp` });
  expect(result.isError).toBe(true);
  expect(String(result.content)).toContain("unsupported protocol");
});

test("web_fetch: redirect without a Location is treated as the final response", async () => {
  const result = await localTool.execute({ url: `${baseUrl}/redirect-noloc` });
  expect(result.isError).toBe(true);
  expect(String(result.content)).toContain("HTTP 302");
});

// ── IPv4-mapped IPv6 SSRF (the confirmed hex-form bypass) ───────────────
// Bun canonicalizes [::ffff:127.0.0.1] to the hex form [::ffff:7f00:1], so a
// dotted-quad-only mapped check is dead code for normalized URLs. These prove
// the hex decode catches private addresses before any connection is made.

test("web_fetch: IPv4-mapped IPv6 (hex form) is blocked by default", async () => {
  const result = await tool.execute({ url: `http://[::ffff:7f00:1]:${port}/secret` });
  expect(result.isError).toBe(true);
  expect(String(result.content)).toContain("blocked");
  expect(String(result.content)).not.toContain("internal secret data");
});

test("web_fetch: IPv4-mapped IPv6 hex decode spans both octets of each group", async () => {
  // c0a8:1 = 192.168.0.1 — RFC1918; proves the high group decodes to 192.168.
  const result = await tool.execute({ url: `http://[::ffff:c0a8:1]:${port}/secret` });
  expect(result.isError).toBe(true);
  expect(String(result.content)).toContain("blocked");
});

test("web_fetch: dotted-form mapped, IPv6 loopback are blocked", async () => {
  for (const url of [
    `http://[::ffff:127.0.0.1]:${port}/secret`, // normalizes to ::ffff:7f00:1
    `http://[::1]:${port}/secret`,
  ]) {
    const result = await tool.execute({ url });
    expect(result.isError).toBe(true);
    expect(String(result.content)).toContain("blocked");
  }
});