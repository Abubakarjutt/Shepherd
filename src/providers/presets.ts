/** Hosted services that speak OpenAI chat: naming one is enough, plus its key in the environment. */

import type { ProviderEntryConfig } from "../types";

export interface Preset {
  baseUrl: string;
  apiKeyEnv: string;
  /** Wire quirks the adapter has to follow. */
  dialect?: "google";
}

export const PRESETS: Readonly<Record<string, Preset>> = {
  google: {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    apiKeyEnv: "GEMINI_API_KEY",
    dialect: "google",
  },
  "ollama-cloud": { baseUrl: "https://ollama.com/v1", apiKeyEnv: "OLLAMA_API_KEY" },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" },
};

export const presetOf = (entry: ProviderEntryConfig): Preset | undefined =>
  entry.kind !== undefined && Object.hasOwn(PRESETS, entry.kind) ? PRESETS[entry.kind] : undefined;
