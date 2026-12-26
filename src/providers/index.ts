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

import type { ProviderEntryConfig, ReasoningEffort, ShepherdConfig } from "../types";
import { listServedModels, type ServedModel } from "./discovery";
import { accessToken, CHATGPT_API } from "./chatgpt";
import { ResponsesProvider } from "./responses";
import { presetOf, type Preset } from "./presets";
import { apiKeyFor } from "./keys";
import { AnthropicProvider, DEFAULT_MODEL } from "./anthropic";
import { OpenAICompatProvider } from "./openai";
import type { Provider } from "./types";

const ANTHROPIC_API = "https://api.anthropic.com";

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
      const value = apiKeyFor(entry.apiKeyEnv, entry.baseUrl);
      if (value === undefined || value === "") {
        throw new ProviderResolutionError(
          `provider '${name}': environment variable ${entry.apiKeyEnv} is not set — add it to the CI job env, or run /setup in chat`,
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

  const preset = presetOf(entry);
  if (preset !== undefined) {
    const own = ownModel(config, name);
    if (own === undefined) {
      throw new ProviderResolutionError(`provider '${name}': set the entry's \`model\`, or pick one with /model ${name}`);
    }
    return { name, provider: presetProvider(entry, preset, name, own), ...withWindow };
  }

  if (kind === "openai-responses" || kind === "chatgpt") {
    const own = ownModel(config, name);
    if (own === undefined) {
      throw new ProviderResolutionError(`provider '${name}': set the entry's \`model\`, or pick one with /model ${name}`);
    }
    return { name, provider: responsesProvider(entry, name, own), ...withWindow };
  }

  if (kind !== "anthropic") {
    throw new ProviderResolutionError(
      `provider '${name}': unknown kind '${kind}' — expected anthropic, openai, openai-responses, chatgpt, google, ollama-cloud or openrouter`,
    );
  }

  const apiKeyEnv = entry.apiKeyEnv ?? "ANTHROPIC_API_KEY";
  const apiKey = apiKeyFor(apiKeyEnv, entry.baseUrl ?? ANTHROPIC_API);
  if (apiKey === undefined || apiKey === "") {
    throw new ProviderResolutionError(
      `provider '${name}': environment variable ${apiKeyEnv} is not set — add it to the CI job env, or run /setup in chat`,
    );
  }

  const provider = new AnthropicProvider({
    apiKey,
    ...(entry.baseUrl !== undefined ? { baseUrl: entry.baseUrl } : {}),
    ...(model !== undefined ? { model } : {}),
  });
  return { name, provider, ...withWindow };
}

/** The entry's model; `defaultModel` belongs to the default provider only. */
function ownModel(config: ShepherdConfig, name: string): string | undefined {
  const isDefault = name === (config.defaultProvider ?? Object.keys(config.providers)[0]);
  return config.providers[name]?.model ?? (isDefault ? config.defaultModel : undefined);
}

function presetProvider(entry: ProviderEntryConfig, preset: Preset, name: string, model: string, effort?: ReasoningEffort): Provider {
  const variable = entry.apiKeyEnv ?? preset.apiKeyEnv;
  const apiKey = apiKeyFor(variable, entry.baseUrl ?? preset.baseUrl);
  if (apiKey === undefined || apiKey === "") {
    throw new ProviderResolutionError(`provider '${name}': environment variable ${variable} is not set — or run /setup in chat`);
  }
  const reasoningEffort = effort ?? entry.reasoningEffort;
  return new OpenAICompatProvider({
    model,
    baseUrl: entry.baseUrl ?? preset.baseUrl,
    apiKey,
    ...(preset.dialect !== undefined ? { dialect: preset.dialect } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  });
}

/** The key for an OpenAI API entry; resolution fails loudly without it. */
function openaiKey(entry: ProviderEntryConfig, name: string): string {
  const variable = entry.apiKeyEnv ?? "OPENAI_API_KEY";
  const key = apiKeyFor(variable, entry.baseUrl ?? CHATGPT_API);
  if (key === undefined || key === "") {
    throw new ProviderResolutionError(`provider '${name}': environment variable ${variable} is not set — or run /setup in chat`);
  }
  return key;
}

function responsesProvider(entry: ProviderEntryConfig, name: string, model: string, effort?: ReasoningEffort): Provider {
  const reasoningEffort = effort ?? entry.reasoningEffort;
  return new ResponsesProvider({
    model,
    ...(entry.kind === "chatgpt"
      ? { baseUrl: CHATGPT_API, token: (stale?: string) => accessToken({}, stale) }
      : { baseUrl: entry.baseUrl ?? CHATGPT_API, apiKey: openaiKey(entry, name) }),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  });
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
 * For runs with no screen to learn it later: with no configured window, take the
 * one the server lists for this model. Unlisted or unreachable changes nothing.
 */
export async function withServedWindow(config: ShepherdConfig, resolved: ResolvedProvider): Promise<ResolvedProvider> {
  if (resolved.contextWindow !== undefined) return resolved;
  try {
    const served = await providerModels(config, resolved.name).listModels?.();
    const window = served?.find((m) => m.id === resolved.provider.model)?.contextWindow;
    return window === undefined ? resolved : { ...resolved, contextWindow: window };
  } catch {
    return resolved;
  }
}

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
  const preset = presetOf(entry);
  if (preset !== undefined) {
    const own = ownModel(config, name);
    const owned = own !== undefined ? { model: own } : {};
    const key = apiKeyFor(entry.apiKeyEnv ?? preset.apiKeyEnv, entry.baseUrl ?? preset.baseUrl);
    if (key === undefined || key === "") return owned;
    const base = entry.baseUrl ?? preset.baseUrl;
    return {
      ...owned,
      baseUrl: base,
      ...(entry.reasoningEffort !== undefined ? { reasoningEffort: entry.reasoningEffort } : {}),
      listModels: () => listServedModels(base, key),
      withModel: (id, effort) => presetProvider(entry, preset, name, id, effort),
    };
  }
  if ((entry.kind ?? "anthropic") === "anthropic") {
    const key = apiKeyFor(entry.apiKeyEnv ?? "ANTHROPIC_API_KEY", entry.baseUrl ?? ANTHROPIC_API);
    const own = ownModel(config, name);
    const owned = own !== undefined ? { model: own } : {};
    if (key === undefined || key === "") return owned;
    const base = (entry.baseUrl ?? ANTHROPIC_API).replace(/\/+$/, "");
    return {
      ...owned,
      baseUrl: base,
      listModels: () =>
        listServedModels(`${base}/v1`, undefined, globalThis.fetch, { "x-api-key": key, "anthropic-version": "2023-06-01" }),
      withModel: (id) =>
        new AnthropicProvider({ apiKey: key, model: id, ...(entry.baseUrl !== undefined ? { baseUrl: entry.baseUrl } : {}) }),
    };
  }
  if (entry.kind === "chatgpt" || entry.kind === "openai-responses") {
    const own = ownModel(config, name);
    const chatgpt = entry.kind === "chatgpt";
    const base = chatgpt ? CHATGPT_API : (entry.baseUrl ?? CHATGPT_API);
    const key = chatgpt ? undefined : apiKeyFor(entry.apiKeyEnv ?? "OPENAI_API_KEY", base);
    if (!chatgpt && (key === undefined || key === "")) return own !== undefined ? { model: own } : {};
    return {
      ...(own !== undefined ? { model: own } : {}),
      baseUrl: base,
      ...(entry.reasoningEffort !== undefined ? { reasoningEffort: entry.reasoningEffort } : {}),
      listModels: async () => listServedModels(base, chatgpt ? await accessToken() : key),
      withModel: (id, effort) => responsesProvider(entry, name, id, effort),
    };
  }
  const baseUrl = entry.baseUrl;
  if (entry.kind !== "openai" || baseUrl === undefined || baseUrl === "") return known;
  const apiKey = entry.apiKeyEnv !== undefined ? apiKeyFor(entry.apiKeyEnv, baseUrl) : undefined;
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
