/**
 * C9: MCP prompt slash commands — every prompt a connected server exposes
 * becomes `/mcp_<server>_<prompt>` in the interactive chat (cmdChat only;
 * print/task never get prompt commands — interactive-only by absence, the
 * C4/C6/C7 precedent).
 *
 * Naming reuses the client's sanitizeMcpName (same [a-zA-Z0-9_-] sanitization,
 * 64-char truncation, _2/_3 collision suffixes) so command names stay unique
 * and honest even when two servers' sanitized names collide.
 *
 * Argument syntax is whitespace-separated `name=value` tokens (parsePromptArgs
 * is pure and fail-closed: unknown names, missing required args, and tokens
 * on a no-argument prompt are all errors). The rendered template (renderPromptText)
 * is sent as ONE user turn — the echoed command line shows what the user typed.
 */

import { sanitizeMcpName } from "./client";
import type { GetPromptResult, McpPromptArgument, McpServerClient } from "./client";

/** One server prompt as a TUI slash command, bound to its client. */
export interface McpPromptCommand {
  /** The slash command the user types, e.g. /mcp_docs_summarize. */
  command: string;
  /** Config name of the server exposing this prompt. */
  server: string;
  /** Server-side prompt name (passed verbatim to prompts/get). */
  prompt: string;
  description?: string;
  /** Declared arguments (from prompts/list) — parsePromptArgs validates against these. */
  arguments: McpPromptArgument[];
  /** Render this prompt against the bound client. Never throws (client contract). */
  invoke: (args: Record<string, string>) => Promise<GetPromptResult>;
}

/**
 * Map every prompt of every connected client to a slash command. Command names
 * collide-suffix exactly like executor names; `invoke` is bound to the client
 * so the TUI never holds clients itself (process plumbing stays in index.ts).
 */
export function buildPromptCommands(clients: McpServerClient[]): McpPromptCommand[] {
  const used = new Set<string>();
  const out: McpPromptCommand[] = [];
  for (const client of clients) {
    for (const info of client.mcpPrompts()) {
      const base = sanitizeMcpName(`mcp_${client.serverName}_${info.name}`, used);
      used.add(base);
      out.push({
        command: `/${base}`,
        server: client.serverName,
        prompt: info.name,
        ...(info.description !== undefined ? { description: info.description } : {}),
        arguments: info.arguments ?? [],
        invoke: async (args: Record<string, string>) => client.getPrompt(info.name, args),
      });
    }
  }
  return out;
}

/** parsePromptArgs outcome — parsed args, or the honest reason parsing failed. */
export type PromptArgsResult = { ok: true; args: Record<string, string> } | { ok: false; error: string };

/**
 * Parse whitespace-separated `name=value` tokens against a prompt's declared
 * arguments. Pure and fail-closed:
 *  - a token without `=` (or with an empty name) → error
 *  - an unknown name → error listing the declared names
 *  - a declared-no-argument prompt given tokens → error
 *  - a missing required argument → error
 */
export function parsePromptArgs(tokens: string[], declared: McpPromptArgument[]): PromptArgsResult {
  const args: Record<string, string> = {};
  const byName = new Map<string, McpPromptArgument>();
  for (const d of declared) byName.set(d.name, d);
  for (const token of tokens) {
    const eq = token.indexOf("=");
    if (eq <= 0) {
      return { ok: false, error: `prompt argument '${token}' is not name=value — expected forms like key=value` };
    }
    const name = token.slice(0, eq);
    const decl = byName.get(name);
    if (decl === undefined) {
      const names = declared.map((d) => d.name);
      return {
        ok: false,
        error:
          names.length === 0
            ? `prompt takes no arguments — got '${token}'`
            : `unknown argument '${name}' — declared: ${names.join(", ")}`,
      };
    }
    args[name] = token.slice(eq + 1);
  }
  for (const decl of declared) {
    if (decl.required === true && !(decl.name in args)) {
      return { ok: false, error: `missing required argument '${decl.name}'` };
    }
  }
  return { ok: true, args };
}

/**
 * Join rendered prompt messages into the single user-turn text. Roles are not
 * labelled: a template is a request, and assistant-role content in a template
 * is context for the model, not a separate speaker.
 */
export function renderPromptText(messages: { role: string; text: string }[]): string {
  return messages.map((m) => m.text).join("\n\n");
}