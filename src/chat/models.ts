/** The /model listing and selection — pure, so it is testable without a screen or a server. */

import type { ServedModel } from "../providers/discovery";

export interface ProviderModels {
  provider: string;
  /** Live models from the server; absent for providers that cannot be asked. */
  served?: ServedModel[];
  /** The one configured model, for providers that cannot be asked. */
  configured?: string;
  /** Why nothing can be listed. */
  problem?: string;
  /** Models not being served that Shepherd can start (from ~/.shepherd.yaml). */
  startable?: string[];
}

export interface ModelChoice {
  provider: string;
  model: string;
  contextWindow?: number;
  /** Not loaded: choosing it restarts the server. */
  restart?: true;
}

/** Every selectable model, in listing order (the numbers in the listing). */
export function modelChoices(groups: readonly ProviderModels[]): ModelChoice[] {
  return groups.flatMap((g): ModelChoice[] => {
    const idle = (g.startable ?? [])
      .filter((model) => !g.served?.some((m) => m.id === model))
      .map((model): ModelChoice => ({ provider: g.provider, model, restart: true }));
    return [...loadedChoices(g), ...idle];
  });
}

function loadedChoices(g: ProviderModels): ModelChoice[] {
  return [g].flatMap((): ModelChoice[] => {
    if (g.served !== undefined) return g.served.map((m) => ({ provider: g.provider, model: m.id, ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}) }));
    // A silent server's configured model is only offered when nothing can start one.
    const startable = g.startable?.length ?? 0;
    return g.configured !== undefined && startable === 0 && g.problem === undefined
      ? [{ provider: g.provider, model: g.configured }]
      : [];
  });
}

export function modelListing(groups: readonly ProviderModels[], current: { provider: string; model: string }): string {
  let n = 0;
  const lines = ["models"];
  for (const g of groups) {
    lines.push(`  ${g.provider}${g.problem !== undefined ? `   ${g.problem}` : ""}`);
    for (const choice of modelChoices([g])) {
      n++;
      const active = choice.provider === current.provider && choice.model === current.model;
      lines.push(`    ${String(n).padStart(2)}  ${choice.model}${active ? "   (current)" : ""}${choice.restart === true ? "   (restarts the server)" : ""}`);
    }
  }
  lines.push("switch with /model <number>, /model <model> or /model <provider>");
  return lines.join("\n");
}

/**
 * What `/model <arg>` means: a listing number, `<provider> <model>`, a model id,
 * or a provider name (its configured model, else the first it serves).
 */
export function pickModel(
  arg: string,
  groups: readonly ProviderModels[],
): { choice: ModelChoice } | { error: string } {
  const choices = modelChoices(groups);
  if (/^\d+$/.test(arg)) {
    const choice = choices[Number(arg) - 1];
    return choice !== undefined ? { choice } : { error: `no model number ${arg} — /model to list` };
  }
  const group = groups.find((g) => g.provider === arg);
  if (group !== undefined) {
    const own = modelChoices([group]);
    const choice = own.find((c) => c.model === group.configured) ?? own[0];
    return choice !== undefined ? { choice } : { error: `provider "${arg}" unavailable: ${group.problem ?? "no models"}` };
  }
  const [first, ...rest] = arg.split(/\s+/);
  const named = choices.filter((c) =>
    rest.length > 0 ? c.provider === first && c.model === rest.join(" ") : c.model === arg,
  );
  const [only] = named;
  if (named.length === 1 && only !== undefined) return { choice: only };
  if (named.length > 1) {
    return { error: `"${arg}" is served by ${named.map((c) => c.provider).join(" and ")} — use /model <provider> <model>` };
  }
  return { error: `no model or provider "${arg}" — /model to list` };
}

/** The slice of a long list to draw: at most `size` rows, keeping `index` in view. */
export function pickerWindow(index: number, length: number, size = 10): { start: number; end: number } {
  const start = Math.max(0, Math.min(index - Math.floor(size / 2), length - size));
  return { start, end: Math.min(length, start + size) };
}
