/**
 * Provider resolution from `.shepherd.yaml`.
 *
 * - No providers configured → null: the fix loop is inactive and the verdict
 *   stays purely evidence-driven.
 * - `defaultProvider` selects among configured providers; otherwise the first
 *   configured entry wins.
 * - A missing API-key env var raises ProviderResolutionError — loud, never
 *   silent (strict-config philosophy: a misconfiguration must not masquerade
 *   as "no fix attempted").
 */

import type { ShepherdConfig } from "../types";
import { AnthropicProvider, DEFAULT_MODEL } from "./anthropic";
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
}

export function resolveProvider(config: ShepherdConfig): ResolvedProvider | null {
  const names = Object.keys(config.providers);
  const first = names[0];
  if (first === undefined) return null;

  const name = config.defaultProvider ?? first;
  const entry = config.providers[name];
  if (entry === undefined) {
    throw new ProviderResolutionError(`defaultProvider '${name}' is not present in providers`);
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
    ...(config.defaultModel !== undefined ? { model: config.defaultModel } : {}),
  });
  return { name, provider };
}

export { DEFAULT_MODEL };
export type { Provider } from "./types";
export { ProviderError } from "./types";
export type { ProviderStepOptions, ProviderStepResult, StreamMessagesClient } from "./types";