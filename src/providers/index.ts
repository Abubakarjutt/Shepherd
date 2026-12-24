/**
 * Provider resolution from `.shepherd.yaml`.
 *
 * - No providers configured → null: the fix loop is inactive and the verdict
 *   stays purely evidence-driven.
 * - `defaultProvider` selects among configured providers; otherwise the first
 *   configured entry wins.
 * - `kind` selects the wire protocol: "anthropic" (default, BYOK via apiKeyEnv),
 *   "openai" (OpenAI-compatible servers — oMLX, vLLM, Ollama, LM Studio;
 *   baseUrl + defaultModel required, Bearer auth opt-in via apiKeyEnv).
 * - A missing API-key env var raises ProviderResolutionError — loud, never
 *   silent (strict-config philosophy: a misconfiguration must not masquerade
 *   as "no fix attempted").
 */

import type { ReasoningEffort, ShepherdConfig } from "../types";
import { listServedModels, type ServedModel } from "./discovery";
import { AnthropicProvider, DEFAULT_MODEL } from "./anthropic";
import { OpenAICompatProvider } from "./openai";
import type { Provider } from "./types";

export class ProviderResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderResolutionError";
  }
}

export interface ResolvedProvider {
  /** Config key (e.g. "anthropic"). */
  name: string;
  provider: Provider;
  /** Configured context window (tokens) — basis for chat compaction (M6).
   *  Undefined = the session's built-in default. */
  contextWindow?: number;
}

/** Resolve one `providers` entry by config key. `entry.model` beats
 *  `defaultModel`; either may be unset for kind anthropic (the provider's
 *  built-in default wins), but kind openai requires one — there is no
 *  universal default model id. Resolution stays synchronous for every kind: */
export function resolveProviderEntry(config: ShepherdConfig, name: string): ResolvedProvider {
  const entry = config.providers[name];
  if (entry === undefined) {
    throw new ProviderResolutionError(`provider '${name}' is not present in providers`);
  }

  const kind = entry.kind ?? "anthropic";
  const model = entry.model ?? config.defaultModel;
  const withWindow = entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {};

  if (kind === "openai") {
    // OpenAI-compatible server (oMLX, vLLM, Ollama, LM Studio…): baseUrl and
    // a model id are mandatory. Bearer auth is opt-in: enforced only when
    // apiKeyEnv is configured (strict-config: set = required, unset = no auth).
    if (entry.baseUrl === undefined || entry.baseUrl === "") {
      throw new ProviderResolutionError(
        `provider '${name}': kind "openai" requires baseUrl — the OpenAI-compatible server address (e.g. http://localhost:8000/v1)`,
      );
    }
    if (model === undefined || model === "") {
      throw new ProviderResolutionError(
        `provider '${name}': kind "openai" requires a model — set the entry's \`model\` or the top-level \`defaultModel\` to the model id your server lists (GET ${entry.baseUrl.replace(/\/+$/, "")}/models)`,
      );
    }
    let apiKey: string | undefined;
    if (entry.apiKeyEnv !== undefined) {
      const value = process.env[entry.apiKeyEnv];
      if (value === undefined || value === "") {
        throw new ProviderResolutionError(
          `provider '${name}': environment variable ${entry.apiKeyEnv} is not set — add it to the CI job env`,
        );
      }
      apiKey = value;
    }
    const provider = new OpenAICompatProvider({
      model,
      baseUrl: entry.baseUrl,
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(entry.reasoningEffort !== undefined ? { reasoningEffort: entry.reasoningEffort } : {}),
    });
    return { name, provider, ...withWindow };
  }

  if (kind !== "anthropic") {
    throw new ProviderResolutionError(
      `provider '${name}': unknown kind '${kind}' — expected "anthropic" or "openai"`,
    );
  }

  const apiKeyEnv = entry.apiKeyEnv ?? "ANTHROPIC_API_KEY";
  const apiKey = process.env[apiKeyEnv];
  if (apiKey === undefined || apiKey === "") {
    throw new ProviderResolutionError(
      `provider '${name}': environment variable ${apiKeyEnv} is not set — add it to the CI job env`,
    );
  }

  const provider = new AnthropicProvider({
    apiKey,
    ...(entry.baseUrl !== undefined ? { baseUrl: entry.baseUrl } : {}),
    ...(model !== undefined ? { model } : {}),
  });
  return { name, provider, ...withWindow };
}

export function resolveProvider(config: ShepherdConfig): ResolvedProvider | null {
  const names = Object.keys(config.providers);
  const first = names[0];
  if (first === undefined) return null;

  const name = config.defaultProvider ?? first;
  if (config.providers[name] === undefined) {
    throw new ProviderResolutionError(`defaultProvider '${name}' is not present in providers`);
  }
  return resolveProviderEntry(config, name);
}

export { DEFAULT_MODEL };
export { OpenAICompatProvider, DEFAULT_MAX_TOKENS } from "./openai";
export type { OpenAICompatProviderOptions } from "./openai";
export type { Provider } from "./types";
export { ProviderError } from "./types";
export type { ProviderStepOptions, ProviderStepResult, StreamMessagesClient } from "./types";
/**
 * What the chat's /model needs beyond resolution: OpenAI-compatible servers can
 * be asked for their models and switched to any of them — including an entry
 * with no configured model, which cannot resolve on its own.
 */
export function providerModels(
  config: ShepherdConfig,
  name: string,
): {
  model?: string;
  baseUrl?: string;
  reasoningEffort?: ReasoningEffort;
  listModels?: () => Promise<ServedModel[]>;
  withModel?: (model: string, effort?: ReasoningEffort) => Provider;
} {
  const entry = config.providers[name];
  if (entry === undefined) return {};
  const model = entry.model ?? config.defaultModel;
  const known = model !== undefined && model !== "" ? { model } : {};
  const baseUrl = entry.baseUrl;
  if (entry.kind !== "openai" || baseUrl === undefined || baseUrl === "") return known;
  const apiKey = entry.apiKeyEnv !== undefined ? process.env[entry.apiKeyEnv] : undefined;
  // A configured but missing key fails resolution; do not call without it.
  if (entry.apiKeyEnv !== undefined && (apiKey === undefined || apiKey === "")) return known;
  const configured = entry.reasoningEffort;
  return {
    ...known,
    baseUrl,
    ...(configured !== undefined ? { reasoningEffort: configured } : {}),
    listModels: () => listServedModels(baseUrl, apiKey),
    withModel: (id, effort = configured) =>
      new OpenAICompatProvider({
        model: id,
        baseUrl,
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(effort !== undefined ? { reasoningEffort: effort } : {}),
      }),
  };
}
