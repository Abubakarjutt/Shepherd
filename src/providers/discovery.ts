/** What an OpenAI-compatible server (Ollama, Splash, oMLX, vLLM…) can serve right now. */

export interface ServedModel {
  id: string;
  /** Context window in tokens, when the server reports one. */
  contextWindow?: number;
}

const LIST_TIMEOUT_MS = 3_000;

/** GET <baseUrl>/models. Throws with a short reason when the server cannot answer. */
export async function listServedModels(
  baseUrl: string,
  apiKey?: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<ServedModel[]> {
  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/models`, {
      headers: apiKey !== undefined ? { authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    });
  } catch {
    throw new Error(`not reachable at ${baseUrl}`);
  }
  if (!res.ok) throw new Error(`${baseUrl}/models answered HTTP ${res.status}`);
  const body = (await res.json().catch(() => null)) as { data?: unknown } | null;
  if (!Array.isArray(body?.data)) throw new Error(`${baseUrl}/models returned no model list`);
  const out: ServedModel[] = [];
  for (const row of body.data as Array<Record<string, unknown>>) {
    const id = row?.["id"];
    if (typeof id !== "string" || id === "") continue;
    const window = row["context_length"] ?? row["max_model_len"];
    out.push({ id, ...(typeof window === "number" && window > 0 ? { contextWindow: window } : {}) });
  }
  return out;
}
