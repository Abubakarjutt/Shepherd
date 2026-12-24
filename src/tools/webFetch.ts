/**
 * web_fetch — a harness-side HTTP fetch for reading public web content. Note
 * that local-mode commands are not network-isolated; only the docker and
 * seatbelt sandboxes enforce `network: none`.
 *
 * Private and local addresses are blocked (by name, literal address and
 * DNS answer; a name that re-resolves between check and fetch is not caught) — localhost, loopback, RFC1918,
 * link-local (cloud metadata), IPv4-mapped IPv6 (dotted or Bun's hex form),
 * and local-name suffixes — so the tool cannot be turned into a pivot into
 * the user's LAN or machine. Redirects are re-validated at EVERY hop (a public
 * URL must not 302-pivot into a private one). HTML is stripped to readable
 * text; responses are capped; a hung host times out instead of pinning the
 * agent turn.
 */

import { lookup } from "node:dns/promises";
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
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT (cloud metadata lives here too)
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 192 && b === 0 && Number(m[3]) === 0) return true; // IETF assignments
  return false;
}

/** IPv4-mapped IPv6 (::ffff:x) in dotted OR hex form → true if the embedded IPv4 is private.
 *  Bun canonicalizes ::ffff:127.0.0.1 to the hex form ::ffff:7f00:1, so BOTH must be handled —
 *  a dotted-quad-only check is dead code for normalized URLs (the hex form slips through). */
function isPrivateMappedIPv6(v: string): boolean {
  const mapped = /^::ffff:([0-9a-f.:]+)$/.exec(v);
  if (mapped === null || mapped[1] === undefined) return false;
  const embedded = mapped[1];
  // Dotted-quad form: ::ffff:127.0.0.1
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(embedded)) return isPrivateIPv4(embedded);
  // Hex form (Bun's canonical output): two 16-bit groups = the IPv4 address.
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(embedded);
  if (hex !== null && hex[1] !== undefined && hex[2] !== undefined) {
    const high = parseInt(hex[1], 16);
    const low = parseInt(hex[2], 16);
    return isPrivateIPv4(`${(high >> 8) & 255}.${high & 255}.${(low >> 8) & 255}.${low & 255}`);
  }
  return false;
}

/** Private/local IPv6 (brackets stripped): ::1, ::, fc00::/7, fe80::/10, IPv4-mapped private. */
function isPrivateIPv6(host: string): boolean {
  const v = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (v === "::1" || v === "::") return true;
  if (/^f[c-d][0-9a-f]{2}:/.test(v)) return true; // fc00::/7 — unique local
  if (/^fe[89a-f][0-9a-f]:/.test(v)) return true; // fe80::/10 link-local, fec0::/10 site-local
  if (/^(?:2002|64:ff9b:1|::ffff:0):/.test(v)) return true; // 6to4, local NAT64, translated IPv4
  // IPv4-compatible (::x:y) and NAT64 (64:ff9b::x:y) forms embed an IPv4 address too.
  const embedded = /^(?:::|64:ff9b::)([0-9a-f]{1,4}:[0-9a-f]{1,4})$/.exec(v)?.[1];
  if (embedded !== undefined) return isPrivateMappedIPv6(`::ffff:${embedded}`);
  return isPrivateMappedIPv6(v); // IPv4-mapped private address (dotted or hex form)
}

/** Hostnames that name the machine or its network, never a public destination. */
function isPrivateHost(rawHost: string): boolean {
  // A trailing dot names the same host.
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  if (host.includes(":")) return isPrivateIPv6(host);
  return isPrivateIPv4(host);
}

/** A public name may still point at a private address. A failed lookup is left to fetch. */
async function resolvesPrivately(host: string): Promise<boolean> {
  try {
    const answers = await lookup(host.replace(/^\[|\]$/g, ""), { all: true });
    return answers.some((a) => isPrivateHost(a.address));
  } catch {
    return false;
  }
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
      // Manual redirect loop: EVERY hop is re-validated (protocol + private-host),
      // so a public URL cannot 302-pivot into localhost or a cloud-metadata endpoint.
      const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
      const MAX_REDIRECTS = 10;
      let currentUrl = parsed;
      let res: Response | undefined;
      let hops = 0;
      for (;;) {
        if (currentUrl.protocol !== "http:" && currentUrl.protocol !== "https:") {
          return {
            content: `unsupported protocol "${currentUrl.protocol.replace(/:$/, "")}" — web_fetch reads http and https only`,
            isError: true,
          };
        }
        if (
          !options.allowLocalHosts &&
          (isPrivateHost(currentUrl.hostname) || (await resolvesPrivately(currentUrl.hostname)))
        ) {
          return {
            content: `blocked: "${currentUrl.hostname}" is a private or local address — web_fetch only reaches public hosts`,
            isError: true,
          };
        }
        try {
          res = await fetch(currentUrl.toString(), {
            redirect: "manual",
            signal,
            headers: { "user-agent": "shepherd-web-fetch/1.0" },
          });
        } catch (err) {
          return { content: `fetch failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
        }
        if (![301, 302, 303, 307, 308].includes(res.status)) break;
        hops += 1;
        if (hops > MAX_REDIRECTS) {
          return { content: `fetch failed: too many redirects (>${MAX_REDIRECTS})`, isError: true };
        }
        const location = res.headers.get("location");
        if (location === null || location === "") break; // redirect without target — treat as final
        try {
          currentUrl = new URL(location, currentUrl.toString());
        } catch {
          return { content: `redirect target is not a valid URL: "${location}"`, isError: true };
        }
      }
      if (res === undefined) {
        return { content: "fetch failed: no response", isError: true };
      }
      if (!res.ok) {
        return { content: `fetch failed: HTTP ${res.status} ${res.statusText} for ${currentUrl.toString()}`, isError: true };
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
      const finalUrl = res.url !== "" ? res.url : currentUrl.toString();
      return {
        content: `fetched ${finalUrl} (${contentType || "content-type unknown"})\n${body}${
          truncated ? `\n\n[truncated at ${MAX_FETCH_CHARS} chars]` : ""
        }`,
      };
    },
  };
}