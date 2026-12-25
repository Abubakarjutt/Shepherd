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
  extraHeaders: Record<string, string> = {},
): Promise<ServedModel[]> {
  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/models`, {
      headers: { ...extraHeaders, ...(apiKey !== undefined ? { authorization: `Bearer ${apiKey}` } : {}) },
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    });
  } catch {
    throw new Error(`not reachable at ${baseUrl}`);
  }
  if (!res.ok) throw new Error(`${baseUrl}/models answered HTTP ${res.status}`);
  const body = (await res.json().catch(() => null)) as { data?: unknown; models?: unknown } | null;
  // A ChatGPT sign-in answers with its account's catalog instead: keep what it says to list.
  // Some local servers send `models` beside the standard `data`; the standard one wins.
  if (!Array.isArray(body?.data) && Array.isArray(body?.models)) {
    return (body.models as Array<Record<string, unknown>>).flatMap((row) =>
      typeof row?.["slug"] === "string" && row["visibility"] === "list" ? [{ id: row["slug"] }] : [],
    );
  }
  if (!Array.isArray(body?.data)) throw new Error(`${baseUrl}/models returned no model list`);
  const out: ServedModel[] = [];
  for (const row of body.data as Array<Record<string, unknown>>) {
    const listed = row?.["id"];
    if (typeof listed !== "string" || listed === "") continue;
    const id = listed.replace(/^models\//, ""); // Google's listing prefixes them
    const window = row["context_length"] ?? row["max_model_len"] ?? row["max_input_tokens"];
    out.push({ id, ...(typeof window === "number" && window > 0 ? { contextWindow: window } : {}) });
  }
  return out;
}
