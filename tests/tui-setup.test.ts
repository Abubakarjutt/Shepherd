/** /setup: the panel's keys, saved API keys and the config entry (spec .shepherd/specs/tui-setup.md). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setupKey, type SetupState } from "../src/chat/setup-panel";
import { loadConfig } from "../src/config";
import { resolveProviderEntry } from "../src/providers";
import { apiKeyFor, keysFile, removeKey, saveKey } from "../src/providers/keys";
import { addEntry, forget, serverService, SERVICES, setUp, type Service } from "../src/providers/setup";

const root = mkdtempSync(join(tmpdir(), "shepherd-setup-"));
const realHome = process.env.HOME;
const saved = new Map(["OPENAI_API_KEY", "OPENROUTER_API_KEY"].map((k) => [k, process.env[k]]));
beforeAll(() => {
  process.env.HOME = root;
  for (const k of saved.keys()) delete process.env[k];
});
afterAll(() => {
  process.env.HOME = realHome;
  for (const [k, v] of saved) v === undefined ? delete process.env[k] : (process.env[k] = v);
  rmSync(root, { recursive: true, force: true });
});

const service = (id: string): Service => SERVICES.find((s) => s.id === id) as Service;

test("a saved key is private and goes only to its own address", () => {
  saveKey("K_TEST", "secret", "https://api.example.com/v1/");
  expect(statSync(keysFile()).mode & 0o777).toBe(0o600);
  expect(apiKeyFor("K_TEST", "https://api.example.com/v1")).toBe("secret");
  expect(apiKeyFor("K_TEST", "https://evil.example.com/v1")).toBeUndefined();
  process.env["K_TEST"] = "from-env";
  expect(apiKeyFor("K_TEST", "https://evil.example.com/v1")).toBe("from-env");
  delete process.env["K_TEST"];
  expect(removeKey("K_TEST")).toBe(true);
  expect(removeKey("K_TEST")).toBe(false);
});

test("setting up writes the key and an entry that resolves", () => {
  const file = join(root, ".shepherd.yaml");
  writeFileSync(file, "# mine\nproviders:\n  local:\n    kind: openai\n    baseUrl: http://localhost:8001/v1\n\ndefaultProvider: local\ndefaultModel: m\n");
  expect(setUp(service("openrouter"), "  or-key  ", file)).toBe("openrouter");
  const text = readFileSync(file, "utf8");
  expect(text).toStartWith("# mine\nproviders:\n  local:");
  expect(text).not.toContain("or-key");
  expect(existsSync(`${file}.bak`)).toBe(true);
  const config = loadConfig(file);
  expect(Object.keys(config.providers)).toEqual(["local", "openrouter"]);
  expect(config.defaultProvider).toBe("local");
  const entry = config.providers["openrouter"];
  if (entry) entry.model = "x";
  expect(resolveProviderEntry(config, "openrouter").provider.model).toBe("x");

  // Again: the same entry, and an empty key keeps the saved one.
  expect(setUp(service("openrouter"), "", file)).toBe("openrouter");
  expect(readFileSync(file, "utf8")).toBe(text);
  expect(apiKeyFor("OPENROUTER_API_KEY", "https://openrouter.ai/api/v1")).toBe("or-key");
  expect(forget("openrouter", file)).toBe(true);
  expect(apiKeyFor("OPENROUTER_API_KEY", "https://openrouter.ai/api/v1")).toBeUndefined();
});

test("a server of your own gets its address and key variable", () => {
  const file = join(root, "own.yaml");
  const own = serverService("https://api.mistral.example/v1") as Service;
  expect(own).toMatchObject({ id: "mistral-example", variable: "MISTRAL_EXAMPLE_API_KEY" });
  const name = setUp(own, "k1", file);
  expect(loadConfig(file).providers[name]).toEqual({
    kind: "openai",
    baseUrl: "https://api.mistral.example/v1",
    apiKeyEnv: "MISTRAL_EXAMPLE_API_KEY",
  });
  expect(serverService("http://api.example.com/v1")).toHaveProperty("error");
  expect(serverService("https://u:p@example.com")).toHaveProperty("error");
  expect(serverService("nonsense")).toHaveProperty("error");
  expect(serverService("http://localhost:1234/v1")).toMatchObject({ id: "local-1234" });
});

test("entries are added without disturbing the file", () => {
  expect(addEntry("", "a", [["kind", "chatgpt"]])).toBe('providers:\n  a:\n    kind: "chatgpt"\n');
  expect(() => addEntry("providers: {}\n", "a", [])).toThrow(/by hand/);
});

test("the panel: choose, type or paste, enter", () => {
  let state: SetupState = { stage: "pick", index: 0 };
  const press = (input: string, key = {}) => {
    const step = setupKey(state, input, key, SERVICES);
    if ("state" in step && step.state !== null) state = step.state;
    return step;
  };
  expect(press("1")).toEqual({ chosen: service("chatgpt"), key: "" });
  press("", { downArrow: true });
  press("", { return: true });
  expect(state).toMatchObject({ stage: "key", service: { id: "openai" } });
  press("sk-ab");
  press("", { backspace: true });
  expect(press("\u001b[200~cd\u001b[201~\r")).toEqual({ chosen: service("openai"), key: "sk-acd" });
  expect(press("", { escape: true })).toEqual({ state: null });

  state = { stage: "pick", index: 0 };
  press(String(SERVICES.length));
  press("ftp://x");
  press("", { return: true });
  expect(state).toMatchObject({ stage: "address", error: expect.stringContaining("https") });
});
