/** What /setup offers, and what saving a choice writes: a key and a ~/.shepherd.yaml entry. */

import * as fs from "node:fs";
import { loadConfig, globalConfigPath } from "../config";
import type { ProviderEntryConfig, ProviderKind } from "../types";
import { apiKeyFor, removeKey, saveKey } from "./keys";
import { PRESETS } from "./presets";

export interface Service {
  id: string;
  label: string;
  kind: ProviderKind;
  /** Where its key goes; absent for the sign-in and for a server you name. */
  variable?: string;
  baseUrl?: string;
}

const preset = (id: keyof typeof PRESETS, label: string, kind: ProviderKind): Service => ({
  id: label === "Google Gemini API" ? "gemini" : id,
  label,
  kind,
  variable: PRESETS[id]?.apiKeyEnv as string,
  baseUrl: PRESETS[id]?.baseUrl as string,
});

export const SERVICES: readonly Service[] = [
  { id: "chatgpt", label: "ChatGPT plan (sign in)", kind: "chatgpt" },
  { id: "openai", label: "OpenAI API", kind: "openai-responses", variable: "OPENAI_API_KEY", baseUrl: "https://api.openai.com/v1" },
  { id: "claude", label: "Anthropic API", kind: "anthropic", variable: "ANTHROPIC_API_KEY", baseUrl: "https://api.anthropic.com" },
  preset("google", "Google Gemini API", "google"),
  preset("ollama-cloud", "Ollama Cloud", "ollama-cloud"),
  preset("openrouter", "OpenRouter", "openrouter"),
  { id: "server", label: "Another OpenAI-compatible server", kind: "openai" },
];

/** A server of your own: keys travel over https, or stay on this machine. */
export function serverService(address: string): Service | { error: string } {
  let url: URL;
  try {
    url = new URL(address.trim());
  } catch {
    return { error: "that is not an address, for example https://api.example.com/v1" };
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return { error: "use https (http only for this machine)" };
  if (url.username !== "" || url.password !== "") return { error: "leave credentials out of the address" };
  const host = local ? `local-${url.port || "80"}` : url.hostname.replace(/^api\./, "");
  const id = host.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
  return {
    id,
    label: url.host,
    kind: "openai",
    variable: `${id.replace(/-/g, "_").toUpperCase()}_API_KEY`,
    baseUrl: url.href.replace(/\/+$/, ""),
  };
}

/** The global config's providers, or none when there is no file yet. */
function globalProviders(file: string): Record<string, ProviderEntryConfig> {
  return fs.existsSync(file) ? loadConfig(file).providers : {};
}

/** The entry that already stands for this service, by address for your own servers. */
function existing(providers: Record<string, ProviderEntryConfig>, service: Service): [string, ProviderEntryConfig] | undefined {
  return Object.entries(providers).find(([, e]) =>
    service.kind === "openai" ? e.kind === "openai" && e.baseUrl === service.baseUrl : (e.kind ?? "anthropic") === service.kind,
  );
}

/** Put one entry at the end of `providers:`, leaving the rest of the file as written. */
export function addEntry(text: string, name: string, fields: Array<[string, string]>): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^providers:\s*(#.*)?$/.test(l));
  if (start === -1) {
    if (lines.some((l) => /^providers:/.test(l))) throw new Error("`providers:` is written on one line — add the entry by hand");
    const lead = text === "" || text.endsWith("\n") ? text : `${text}\n`;
    return addEntry(`${lead}providers:\n`, name, fields);
  }
  const indent = /^(\s+)\S/.exec(lines.slice(start + 1).find((l) => /^\s+[^\s#]/.test(l)) ?? "")?.[1] ?? "  ";
  let end = start + 1;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^[^\s#]/.test(line)) break;
    if (/^\s+[^\s#]/.test(line)) end = i + 1;
  }
  const entry = [`${indent}${name}:`, ...fields.map(([k, v]) => `${indent}${indent}${k}: ${JSON.stringify(v)}`)];
  lines.splice(end, 0, ...entry);
  const out = lines.join("\n");
  return out.endsWith("\n") ? out : `${out}\n`;
}

/** Make sure ~/.shepherd.yaml names the service; returns the entry's name. */
export function ensureEntry(service: Service, file: string = globalConfigPath()): string {
  const providers = globalProviders(file);
  const found = existing(providers, service);
  if (found !== undefined) return found[0];
  let name = service.id;
  for (let n = 2; Object.hasOwn(providers, name); n++) name = `${service.id}-${String(n)}`;
  const fields: Array<[string, string]> = [["kind", service.kind]];
  if (service.kind === "openai") {
    fields.push(["baseUrl", service.baseUrl as string]);
  }
  const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const after = addEntry(before, name, fields);
  // Never leave a config the next start cannot read.
  const trial = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(trial, after, { mode: 0o600 });
  try {
    loadConfig(trial);
    if (before !== "") fs.copyFileSync(file, `${file}.bak`);
    fs.writeFileSync(file, after);
  } finally {
    fs.rmSync(trial, { force: true });
  }
  return name;
}

/** Save a service's key (empty keeps what there is) and its entry. */
export function setUp(service: Service, key: string, file: string = globalConfigPath()): string {
  const clean = key.trim();
  const name = ensureEntry(service, file);
  const entry = globalProviders(file)[name];
  const variable = entry?.apiKeyEnv ?? service.variable;
  const baseUrl = entry?.baseUrl ?? service.baseUrl;
  if (clean !== "" && variable !== undefined && baseUrl !== undefined) {
    saveKey(variable, clean, baseUrl);
    // A server of yours has to name the variable, or no key is sent to it.
    if (service.kind === "openai" && entry?.apiKeyEnv === undefined) {
      const text = fs.readFileSync(file, "utf8").split("\n");
      const at = text.findIndex((l) => l.trim() === `${name}:`);
      const pad = /^\s*/.exec(text[at + 1] ?? "")?.[0] ?? "    ";
      text.splice(at + 1, 0, `${pad}apiKeyEnv: ${JSON.stringify(variable)}`);
      fs.writeFileSync(file, text.join("\n"));
    }
  }
  return name;
}

/** Forget a saved key by the entry's or the service's name. */
export function forget(what: string, file: string = globalConfigPath()): boolean {
  const entry = globalProviders(file)[what];
  const service = SERVICES.find((s) => s.id === what || s.kind === entry?.kind);
  const variable = entry?.apiKeyEnv ?? service?.variable;
  return variable !== undefined && removeKey(variable);
}

export function hasKey(service: Service): boolean {
  return service.variable !== undefined && service.baseUrl !== undefined && apiKeyFor(service.variable, service.baseUrl) !== undefined;
}
