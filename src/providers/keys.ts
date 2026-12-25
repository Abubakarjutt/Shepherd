/**
 * API keys saved from the chat's /setup, in ~/.shepherd/auth/keys.json (0600).
 * The environment wins. A saved key goes only to the address it was saved for,
 * so a repository's config cannot send it somewhere else.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

interface SavedKey {
  key: string;
  baseUrl: string;
}

export function keysFile(home: string = process.env.HOME || os.homedir()): string {
  return path.join(home, ".shepherd", "auth", "keys.json");
}

function readAll(file: string): Record<string, SavedKey> {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, SavedKey>;
  } catch {
    return {};
  }
}

function writeAll(file: string, keys: Record<string, SavedKey>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(keys, null, 2), { mode: 0o600 });
  fs.renameSync(temp, file);
}

const address = (url: string): string => url.replace(/\/+$/, "").toLowerCase();

export function saveKey(variable: string, key: string, baseUrl: string, home?: string): void {
  const file = keysFile(home);
  writeAll(file, { ...readAll(file), [variable]: { key, baseUrl: address(baseUrl) } });
}

export function removeKey(variable: string, home?: string): boolean {
  const file = keysFile(home);
  const keys = readAll(file);
  if (!Object.hasOwn(keys, variable)) return false;
  delete keys[variable];
  writeAll(file, keys);
  return true;
}

/** The key for a request to `baseUrl`: the environment's, else a saved one for that address. */
export function apiKeyFor(variable: string, baseUrl: string, home?: string): string | undefined {
  const fromEnv = process.env[variable];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  const saved = readAll(keysFile(home))[variable];
  return saved !== undefined && saved.baseUrl === address(baseUrl) ? saved.key : undefined;
}
