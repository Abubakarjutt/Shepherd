/**
 * web_fetch — the agent's only path to the network. A harness-side HTTP fetch:
 * the chat sandbox never grants network to commands (CHAT_SANDBOX stays
 * local/no-network), so this tool is the single, auditable egress point.
 *
 * Private and local addresses are blocked — localhost, loopback, RFC1918,
 * link-local (cloud metadata), and local-name suffixes — so the tool cannot
 * be turned into a pivot into the user's LAN or machine. HTML is stripped to
 * readable text; responses are capped; a hung host times out instead of
 * pinning the agent turn.
 */

import type { ToolExecutor } from "./index";

/** Maximum characters of fetched content returned to the model. */
export const MAX_FETCH_CHARS = 50_000;

/** Per-request wall clock (ms) — a hung host must not pin the agent turn. */
const FETCH_TIMEOUT_MS = 30_000;

export interface WebFetchOptions {
  /**
   * Allow private/local addresses. Tests only — shipped sessions never set
   * this; the block is the tool's whole security story.
   */
  allowLocalHosts?: boolean;
}

/** Private/local IPv4 in dotted-quad form: 0.*, 10.*, 127.*, 169.254.*, 172.16-31.*, 192.168.*. */
function isPrivateIPv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m === null) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 0 || a === 10 || a === 127) return true; // this-host, RFC1918, loopback
  if (a === 169 && b === 254) return true; // link-local (cloud metadata endpoints)
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  return false;
}

/** Private/local IPv6 (brackets stripped): ::1, ::, fc00::/7, fe80::/10, IPv4-mapped private. */
function isPrivateIPv6(host: string): boolean {
  const v = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (v === "::1" || v === "::") return true;
  if (/^f[c-d][0-9a-f]{2}:/.test(v)) return true; // fc00::/7 — unique local
  if (/^fe[89ab][0-9a-f]:/.test(v)) return true; // fe80::/10 — link-local
  const mapped = /^::ffff:([0-9a-f.:]+)$/.exec(v);
  if (mapped !== null && mapped[1] !== undefined && isPrivateIPv4(mapped[1])) return true; // IPv4-mapped private address
  return false;
}

/** Hostnames that name the machine or its network, never a public destination. */
function isPrivateHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  if (host.includes(":")) return isPrivateIPv6(host);
  return isPrivateIPv4(host);
}

/** Content types web_fetch will read (anything else is a download, not text). */
function isTextual(contentType: string): boolean {
  const base = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  if (base === "") return false;
  if (base.startsWith("text/")) return true;
  if (base.endsWith("+xml") || base.endsWith("+json")) return true;
  return base === "application/json" || base === "application/xml" || base === "application/xhtml+xml";
}

/** HTML → readable text: drop script/style/comments, strip tags, decode common entities, collapse whitespace. */
function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/\s+/g, " ")
    .trim();
}

export function webFetchTool(options: WebFetchOptions = {}): ToolExecutor {
  return {
    name: "web_fetch",
    definition: {
      name: "web_fetch",
      description:
        "Fetch a URL over HTTP(S) and return its content as text. HTML pages are stripped to readable text; JSON and XML are returned as-is. Private and local addresses (localhost, 127.*, 10.*, 192.168.*, link-local, *.local) are blocked — use for public documentation, references, and web content relevant to the task. Responses are capped at 50,000 characters.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          url: { type: "string", description: "Absolute http(s) URL to fetch" },
        },
        required: ["url"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown) {
      const rec = input as Record<string, unknown>;
      const url = typeof rec["url"] === "string" ? rec["url"].trim() : "";
      if (url === "") return { content: "url must be a non-empty string", isError: true };
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return { content: `invalid URL: "${url}"`, isError: true };
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return {
          content: `unsupported protocol "${parsed.protocol.replace(/:$/, "")}" — web_fetch reads http and https only`,
          isError: true,
        };
      }
      if (!options.allowLocalHosts && isPrivateHost(parsed.hostname)) {
        return {
          content: `blocked: "${parsed.hostname}" is a private or local address — web_fetch only reaches public hosts`,
          isError: true,
        };
      }
      let res: Response;
      try {
        res = await fetch(parsed.toString(), {
          redirect: "follow",
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          headers: { "user-agent": "shepherd-web-fetch/1.0" },
        });
      } catch (err) {
        return { content: `fetch failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
      if (!res.ok) {
        return { content: `fetch failed: HTTP ${res.status} ${res.statusText} for ${parsed.toString()}`, isError: true };
      }
      const contentType = res.headers.get("content-type") ?? "";
      if (!isTextual(contentType)) {
        return {
          content: `unsupported content-type "${contentType || "unknown"}" — web_fetch reads text, HTML, JSON, and XML`,
          isError: true,
        };
      }
      // Capped read: stop pulling bytes once the decoded text cannot fit anyway.
      let raw = "";
      const reader = res.body?.getReader();
      if (reader !== undefined) {
        const decoder = new TextDecoder();
        let bytes = 0;
        const cap = MAX_FETCH_CHARS * 4; // generous margin over decoded chars
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done === true) break;
          raw += decoder.decode(chunk.value, { stream: true });
          bytes += chunk.value.byteLength;
          if (bytes >= cap) break;
        }
        raw += decoder.decode();
        try {
          await reader.cancel();
        } catch {
          /* stream already finished */
        }
      } else {
        raw = await res.text();
      }
      const baseType = (contentType.split(";")[0] ?? "").trim().toLowerCase();
      let body = baseType.includes("html") ? htmlToText(raw) : raw;
      let truncated = false;
      if (body.length > MAX_FETCH_CHARS) {
        body = body.slice(0, MAX_FETCH_CHARS);
        truncated = true;
      }
      const finalUrl = res.url !== "" ? res.url : parsed.toString();
      return {
        content: `fetched ${finalUrl} (${contentType || "content-type unknown"})\n${body}${
          truncated ? `\n\n[truncated at ${MAX_FETCH_CHARS} chars]` : ""
        }`,
      };
    },
  };
}