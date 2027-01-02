import { PROVIDER_KINDS, REASONING_EFFORTS } from "../types";
/**
 * Shepherd config loader — `.shepherd.yaml`, parsed with Bun's native YAML
 * and validated STRICTLY: a gate tool must not let a typo silently disable
 * a gate, so unknown keys are rejected at every level.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { COMMAND_ACTION, isBannedRuleResource } from "../permissions/policy";
import { ADVANCED_TEST_KINDS, isTrivialCommand } from "../gates/commands";
import { DEFAULT_DOCS_DIR, DOC_KINDS } from "../docs/docset";
import type {
  AutoModeConfig,
  AdvancedTestKind,
  DocKind,
  DocsConfig,
  HookEntry,
  LspServerConfig,
  McpServerConfig,
  ModelPricing,
  PermissionRule,
  PluginSpec,
  ProviderEntryConfig,
  ProviderKind,
  RuntimeProbe,
  RuntimeReadyProbe,
  ShepherdConfig,
  TddConfig,
} from "../types";

export const DEFAULT_CONFIG_PATH = ".shepherd.yaml";

/**
 * Global fallback config location: `~/.shepherd.yaml`. `$HOME` wins when set —
 * Bun's `os.homedir()` snapshots it at startup, so a runtime-mutated `$HOME`
 * (e.g. test isolation) is only honored by reading the env var directly.
 * Used when the working directory has no project `.shepherd.yaml` — that is
 * how `shepherd chat` works from any directory without per-project setup.
 */
export function globalConfigPath(): string {
  return resolve(process.env.HOME || homedir(), DEFAULT_CONFIG_PATH);
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

// ── Allowed keys (strict validation) ─────────────────────────────────────

const AUTO_MODE_KEYS = new Set(["provider", "model", "environment", "allow", "softDeny", "hardDeny"]);

const TOP_LEVEL_KEYS = new Set([
  "gates",
  "hooks",
  "sandbox",
  "enforcement",
  "docs",
  "tdd",
  "permissions",
  "autoMode",
  "chat",
  "fixLoop",
  "task",
  "fanOut",
  "approvers",
  "sensitivePaths",
  "providers",
  "defaultProvider",
  "defaultModel",
  "theme",
  "pricing",
  "mcpServers",
  "lspServers",
  "plugins",
  "notifications",
  "localModels",
]);
const GATE_KEYS = new Set(["tests", "lint", "typecheck", "build", "advanced", "security", "coverage", "aiReview", "propertyGeneration", "runtime", "testIntegrity", "testProof"]);
const COMMAND_GATE_KEYS = new Set(["command", "timeoutMs"]);
const ADVANCED_KEYS = new Set(["command", "timeoutMs", "kinds"]);
const SECURITY_KEYS = new Set(["enabled", "sast", "audit", "allowlist"]);
const COVERAGE_KEYS = new Set(["enabled", "command", "timeoutMs", "minOverall", "minDiff"]);
const AIREVIEW_KEYS = new Set(["enabled", "criteria", "provider"]);
const PROPERTYGEN_KEYS = new Set(["enabled", "maxProperties"]);
const RUNTIME_KEYS = new Set(["enabled", "launch", "ready", "probes", "forbiddenLogPatterns", "timeoutMs", "readyTimeoutMs"]);
const READY_HTTP_KEYS = new Set(["type", "url", "expectStatus", "timeoutMs"]);
const READY_LOG_KEYS = new Set(["type", "pattern", "timeoutMs"]);
const PROBE_HTTP_KEYS = new Set(["name", "type", "url", "expectStatus", "expectBodyContains"]);
const PROBE_COMMAND_KEYS = new Set(["name", "type", "command", "expectExitCode", "expectOutputContains"]);
const HOOKS_KEYS = new Set(["preGate", "postGate", "preToolUse", "postToolUse", "stop"]);
/** Run-level (preGate/postGate) and stop entries: command/timeoutMs only. */
const HOOK_ENTRY_KEYS = new Set(["command", "timeoutMs"]);
/** Per-tool entries additionally accept `matcher` (C5 — Claude Code-compatible scoping). */
const TOOL_HOOK_ENTRY_KEYS = new Set(["command", "timeoutMs", "matcher"]);
const SANDBOX_KEYS = new Set(["mode", "image", "network", "timeoutMs"]);
const FIXLOOP_KEYS = new Set(["enabled", "maxIterations", "loopWindow", "loopMaxRepeats", "tokenBudget", "wallClockTimeoutMs", "mutationProbe"]);
const TASK_KEYS = new Set(["maxTurns", "tokenBudget", "wallClockTimeoutMs", "stallLimit", "verify"]);
const DOCS_KEYS = new Set(["enabled", "dir", "require"]);
const TDD_KEYS = new Set(["enabled"]);
const FANOUT_KEYS = new Set(["perTurn"]);
const PERMISSION_KEYS = new Set(["action", "resource", "effect", "local"]);
const PROVIDER_KEYS = new Set(["apiKeyEnv", "baseUrl", "kind", "model", "contextWindow", "reasoningEffort"]);
/** C8: closed pricing record per model id — USD per million tokens. */
const PRICING_KEYS = new Set(["inputPerMTok", "outputPerMTok", "cacheReadPerMTok", "cacheWritePerMTok"]);
const MCP_SERVER_KEYS = new Set(["command", "args", "env", "timeoutMs", "enabled"]);
/** D2: closed lspServers record — `extensions` is REQUIRED (a server that
 *  claims no extension is never routed; routing it silently would be a lie). */
const LSP_SERVER_KEYS = new Set(["command", "args", "env", "extensions", "languageId", "timeoutMs", "enabled"]);
/** D4: closed plugins record — `path` REQUIRED (the module file), `enabled`
 *  optional (default true). A plugin with no path is never loadable. */
const PLUGIN_SPEC_KEYS = new Set(["path", "enabled"]);
/** C11: closed notifications record — bell + command, both optional. */
const NOTIFICATION_KEYS = new Set(["bell", "command"]);
const COMMAND_GATES = ["tests", "lint", "typecheck", "build", "advanced"] as const;

// ── Validation helpers ───────────────────────────────────────────────────

function assertKeys(obj: Record<string, unknown>, allowed: Set<string>, path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new ConfigError(
        `${path}: unknown key "${key}" — strict config: typos must not silently disable gates`,
      );
    }
  }
}

function reqString(obj: Record<string, unknown>, key: string, path: string): string {
  const v = obj[key];
  if (typeof v !== "string" || v.trim() === "") {
    throw new ConfigError(`${path}.${key}: expected a non-empty string`);
  }
  return v;
}

function optString(obj: Record<string, unknown>, key: string, path: string): string | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new ConfigError(`${path}.${key}: expected a string`);
  return v === "" ? undefined : v; // empty string = unset (template placeholder)
}

function optNumber(obj: Record<string, unknown>, key: string, path: string): number | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
    throw new ConfigError(`${path}.${key}: expected a positive number`);
  }
  return v;
}

/**
 * C8: pricing values — finite numbers ≥ 0 (USD per million tokens; 0 = free,
 * e.g. local models). optNumber rejects ≤ 0, so the pricing section carries
 * its own validation; `required` distinguishes the mandatory input/output
 * fields from the optional cache fields.
 */
function pricingNumber(obj: Record<string, unknown>, key: string, path: string, required: boolean): number | undefined {
  const v = obj[key];
  if (v === undefined) {
    if (required) {
      throw new ConfigError(`${path}.${key}: required (USD per million tokens)`);
    }
    return undefined;
  }
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
    throw new ConfigError(`${path}.${key}: expected a finite number ≥ 0 (got ${String(v)})`);
  }
  return v;
}

/**
 * A7: advanced-testing claims must declare what they run. `kinds` is REQUIRED
 * when the advanced section is present — a non-empty list of fuzz/property/
 * mutation, no duplicates. An undeclared claim is unverifiable and fails closed.
 */
function validatedAdvancedKinds(value: unknown, path: string): AdvancedTestKind[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ConfigError(
      `${path}.kinds: required — declare at least one of ${ADVANCED_TEST_KINDS.join(", ")} (what the command runs)`,
    );
  }
  const valid: AdvancedTestKind[] = [];
  for (const k of value) {
    const match = typeof k === "string" ? ADVANCED_TEST_KINDS.find((v) => v === k) : undefined;
    if (match === undefined) {
      throw new ConfigError(
        `${path}.kinds: "${String(k)}" is not one of ${ADVANCED_TEST_KINDS.join(", ")}`,
      );
    }
    if (valid.includes(match)) {
      throw new ConfigError(`${path}.kinds: duplicate kind "${match}"`);
    }
    valid.push(match);
  }
  return valid;
}

/** Coverage thresholds are percentages: 0–100 inclusive (0 = "no minimum"). */
function optPercent(obj: Record<string, unknown>, key: string, path: string): number | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 100) {
    throw new ConfigError(`${path}.${key}: expected a number between 0 and 100`);
  }
  return v;
}

/** Exit codes are non-negative — 0 is valid and the default expectation. */
function optExitCode(obj: Record<string, unknown>, key: string, path: string): number | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
    throw new ConfigError(`${path}.${key}: expected a non-negative number`);
  }
  return v;
}

/** Regex strings must compile — an invalid pattern is a config error, not a runtime surprise. */
function validateRegex(source: string, path: string): void {
  try {
    new RegExp(source);
  } catch (err) {
    throw new ConfigError(`${path}: invalid regex "${source}" (${err instanceof Error ? err.message : String(err)})`);
  }
}

/** Readiness probe — http (poll a URL until expected status) or log (wait for a marker). */
function parseReadyProbe(value: unknown, path: string): RuntimeReadyProbe {
  const rec = asMapping(value, path);
  if (rec.type === "http") {
    assertKeys(rec, READY_HTTP_KEYS, path);
    const url = reqString(rec, "url", path);
    const expectStatus = optNumber(rec, "expectStatus", path);
    const timeoutMs = optNumber(rec, "timeoutMs", path);
    return {
      type: "http",
      url,
      ...(expectStatus !== undefined ? { expectStatus } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  }
  if (rec.type === "log") {
    assertKeys(rec, READY_LOG_KEYS, path);
    const pattern = reqString(rec, "pattern", path);
    validateRegex(pattern, `${path}.pattern`);
    const timeoutMs = optNumber(rec, "timeoutMs", path);
    return { type: "log", pattern, ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
  }
  throw new ConfigError(`${path}.type: expected "http" or "log"`);
}

/** Behavioral probe — http (drive + assert status/body) or command (drive + assert exit/output). */
function parseRuntimeProbe(value: unknown, path: string): RuntimeProbe {
  const rec = asMapping(value, path);
  if (rec.type === "http") {
    assertKeys(rec, PROBE_HTTP_KEYS, path);
    const name = optString(rec, "name", path);
    const url = reqString(rec, "url", path);
    const expectStatus = optNumber(rec, "expectStatus", path);
    const expectBodyContains = optString(rec, "expectBodyContains", path);
    return {
      ...(name !== undefined ? { name } : {}),
      type: "http",
      url,
      ...(expectStatus !== undefined ? { expectStatus } : {}),
      ...(expectBodyContains !== undefined ? { expectBodyContains } : {}),
    };
  }
  if (rec.type === "command") {
    assertKeys(rec, PROBE_COMMAND_KEYS, path);
    const name = optString(rec, "name", path);
    const command = reqString(rec, "command", path);
    const expectExitCode = optExitCode(rec, "expectExitCode", path);
    const expectOutputContains = optString(rec, "expectOutputContains", path);
    return {
      ...(name !== undefined ? { name } : {}),
      type: "command",
      command,
      ...(expectExitCode !== undefined ? { expectExitCode } : {}),
      ...(expectOutputContains !== undefined ? { expectOutputContains } : {}),
    };
  }
  throw new ConfigError(`${path}.type: expected "http" or "command"`);
}

function reqStringArray(obj: Record<string, unknown>, key: string, path: string): string[] {
  const v = obj[key];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new ConfigError(`${path}.${key}: expected an array of strings`);
  }
  return v as string[];
}

function asMapping(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(`${path}: expected a mapping`);
  }
  return value as Record<string, unknown>;
}

/**
 * Docs-driven development (R5): `dir` must be a safe repo-relative path — no
 * absolute path, no ".." segments (the docset is resolved against the cwd; an
 * escaping dir would point enforcement somewhere the config never stated).
 */
function validatedDocsDir(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigError(`${path}.dir: expected a non-empty string`);
  }
  const dir = value.trim();
  if (isAbsolute(dir)) {
    throw new ConfigError(`${path}.dir: "${dir}" must be a repo-relative path (absolute paths are not allowed)`);
  }
  if (dir.split(/[\\/]/).some((seg) => seg === "..")) {
    throw new ConfigError(`${path}.dir: "${dir}" must not contain ".." segments`);
  }
  return dir;
}

/**
 * Docs-driven development (R5): `require` must be a non-empty array over the
 * CLOSED kind set (PRD/DESIGN/PLAN), no duplicates — modeled on
 * validatedAdvancedKinds: an unknown or empty claim fails loudly at load
 * instead of silently weakening enforcement.
 */
function validatedDocKinds(value: unknown, path: string): DocKind[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ConfigError(
      `${path}.require: expected a non-empty array of ${DOC_KINDS.join(", ")} (the docset kinds this project requires)`,
    );
  }
  const valid: DocKind[] = [];
  for (const k of value) {
    const match = typeof k === "string" ? DOC_KINDS.find((v) => v === k) : undefined;
    if (match === undefined) {
      throw new ConfigError(`${path}.require: "${String(k)}" is not one of ${DOC_KINDS.join(", ")}`);
    }
    if (valid.includes(match)) {
      throw new ConfigError(`${path}.require: duplicate kind "${match}"`);
    }
    valid.push(match);
  }
  return valid;
}

// ── Defaults ─────────────────────────────────────────────────────────────

export function defaultConfig(): ShepherdConfig {
  return {
    gates: {},
    sandbox: { mode: "docker", network: "none", timeoutMs: 600_000 },
    enforcement: "report-only",
    // Docs-driven development defaults (R1/R5): enforcement ON, docset in
    // .shepherd/docs, all three kinds required.
    docs: { enabled: true, dir: DEFAULT_DOCS_DIR, require: [...DOC_KINDS] },
    permissions: [],
    fixLoop: { enabled: true, maxIterations: 3, loopWindow: 10, loopMaxRepeats: 5 },
    task: { maxTurns: 12, tokenBudget: 2_000_000, wallClockTimeoutMs: 3_600_000, stallLimit: 3, verify: true },
    approvers: [],
    providers: {},
  };
}

// ── Loader ───────────────────────────────────────────────────────────────

/**
 * Config resolution:
 *   1. an explicit `path` is used as-is — a path the caller pointed at must
 *      exist; it never silently swaps in another file;
 *   2. otherwise the project config (`<baseDir>/.shepherd.yaml`) wins;
 *   3. otherwise the global fallback (`~/.shepherd.yaml`) — so shepherd works
 *      from any directory without per-project setup;
 *   4. neither → ConfigError pointing at both options.
 */
export function loadConfig(path?: string, baseDir?: string): ShepherdConfig {
  if (path !== undefined) return loadConfigFile(resolve(baseDir ?? process.cwd(), path), path);

  const projectPath = resolve(baseDir ?? process.cwd(), DEFAULT_CONFIG_PATH);
  if (existsSync(projectPath)) return loadConfigFile(projectPath, DEFAULT_CONFIG_PATH);

  const globalPath = globalConfigPath();
  if (existsSync(globalPath)) return loadConfigFile(globalPath, globalPath);

  throw new ConfigError(
    `config not found: ${projectPath} — run \`shepherd init\` here, \`shepherd init --global\` for ${globalPath}, or pass --config <path>`,
  );
}

/**
 * Auto mode's settings come from a file the person chose (--config) or their own
 * ~/.shepherd.yaml, never a project's: a repository must not write the rules
 * that judge its agent. `ignored` says a project tried.
 */
export function loadUserAutoMode(
  path: string | undefined,
  cwd: string,
): { config?: ShepherdConfig; ignored: boolean; error?: string } {
  if (path !== undefined) return { config: loadConfig(path, cwd), ignored: false };
  const project = resolve(cwd, DEFAULT_CONFIG_PATH);
  const global = globalConfigPath();
  let ignored = false;
  if (project !== global && existsSync(project)) ignored = loadConfigFile(project, project).autoMode !== undefined;
  if (!existsSync(global)) return { ignored };
  try {
    return { config: loadConfigFile(global, global), ignored };
  } catch (err) {
    return { ignored, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Where the gate's config came from. */
export type ConfigSource = "base" | "worktree" | "outside-repo";

export interface GateConfig {
  config: ShepherdConfig;
  source: ConfigSource;
  /** Set when a base ref is known but the config could not be read from it: the run may not pass. */
  baseUnavailable?: string;
  /** True when the checkout's config differs from the base one in use. */
  checkoutDiffers: boolean;
}

function git(cwd: string, args: string[]): string | null {
  try {
    const proc = Bun.spawnSync(["git", ...args], { cwd, stdin: "ignore", stderr: "ignore" });
    return proc.exitCode === 0 ? proc.stdout.toString() : null;
  } catch {
    return null;
  }
}

/** Resolve symlinks in the directories leading to `file`, which may not exist. */
function realParent(file: string): string {
  const suffix = [basename(file)];
  let dir = dirname(file);
  while (!existsSync(dir) && dirname(dir) !== dir) {
    suffix.unshift(basename(dir));
    dir = dirname(dir);
  }
  return join(existsSync(dir) ? realpathSync(dir) : dir, ...suffix);
}

/**
 * The file's path from the repository root, or null when it lies outside. The
 * path as written is judged first, so a directory symlink committed by a PR
 * cannot move an in-repo config "outside".
 */
function repoRelative(cwd: string, file: string): string | null {
  const prefix = git(cwd, ["rev-parse", "--show-prefix"]);
  const root = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (prefix === null || root === null) return null;
  const inside = (path: string): boolean => path !== ".." && !path.startsWith("../") && !isAbsolute(path);
  const written = posix.join(prefix.trim(), relative(resolve(cwd), file).split(sep).join("/"));
  if (inside(written)) return written;
  const real = relative(root.trim(), realParent(file)).split(sep).join("/");
  return inside(real) ? real : null;
}

/**
 * The gate's config: read from the base ref whenever one is known and the file
 * belongs to the repository, so a PR cannot choose the gate that judges it.
 */
export function loadGateConfig(
  cwd: string,
  path: string | undefined,
  baseRef: string | undefined,
  useWorktree: boolean,
): GateConfig {
  const file = resolve(cwd, path ?? DEFAULT_CONFIG_PATH);
  const rel = repoRelative(cwd, file);
  const fromCheckout = (source: ConfigSource, baseUnavailable?: string): GateConfig => ({
    config: loadConfig(path, cwd),
    source,
    checkoutDiffers: false,
    ...(baseUnavailable !== undefined ? { baseUnavailable } : {}),
  });
  if (rel === null) {
    return fromCheckout(path !== undefined || existsSync(file) ? "worktree" : "outside-repo");
  }
  if (useWorktree || baseRef === undefined) return fromCheckout("worktree");

  const refReadable = git(cwd, ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`]) !== null;
  const text = refReadable ? git(cwd, ["show", `${baseRef}:${rel}`]) : null;
  if (text === null) {
    // No project config on either side: the global fallback, which no PR controls.
    if (path === undefined && !existsSync(file)) return fromCheckout("outside-repo");
    return fromCheckout(
      "worktree",
      refReadable ? `${rel} does not exist at base ${baseRef}` : `base ref ${baseRef} cannot be read`,
    );
  }
  let checkout: string | null = null;
  try {
    checkout = readFileSync(file, "utf8");
  } catch {
    /* deleted in the checkout */
  }
  const label = `${baseRef}:${rel}`;
  return { config: parseConfigText(text, label, label), source: "base", checkoutDiffers: checkout !== text };
}

function loadConfigFile(p: string, displayPath: string): ShepherdConfig {
  let text: string;
  try {
    text = readFileSync(p, "utf8");
  } catch {
    throw new ConfigError(`config not found: ${p}`);
  }
  return parseConfigText(text, p, displayPath);
}

function parseConfigText(text: string, p: string, displayPath: string): ShepherdConfig {
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(text);
  } catch (err) {
    throw new ConfigError(`invalid YAML in ${p}: ${err instanceof Error ? err.message : String(err)}`);
  }

  return validateConfig(asMapping(raw, displayPath), displayPath);
}

/**
 * Validate + normalize an ordered permission rule set (design §6 rails). Shared by the
 * config loader AND the "always allow" rule store (src/permissions/store.ts). Config
 * rules pass the full rails: allow rules for COMMAND_ACTION / "*" must name a resource
 * prefix (no blanket shell grants), and no ALLOW rule may reference a banned
 * interpreter/shell wrapper. The machine-local store (opts.localStore) additionally
 * accepts `local: true` — the approval-categories marker for a blanket run_command
 * grant the user explicitly chose in an interactive session — and ONLY on a
 * resourceless run_command allow rule; a config rule can never carry the marker.
 * Fails loudly at load — a misconfigured policy must never silently disable gates.
 */
export function parsePermissionRules(raw: unknown, path: string, opts?: { localStore?: boolean }): PermissionRule[] {
  if (!Array.isArray(raw)) {
    throw new ConfigError(`${path}: expected an array`);
  }
  const localStore = opts?.localStore === true;
  return raw.map((rule, i) => {
    const p = `${path}[${i}]`;
    const rec = asMapping(rule, p);
    assertKeys(rec, PERMISSION_KEYS, p);
    const action = reqString(rec, "action", p);
    const effect = rec.effect;
    if (effect !== "allow" && effect !== "deny" && effect !== "ask") {
      throw new ConfigError(`${p}.effect: expected "allow", "deny", or "ask"`);
    }
    const resource = optString(rec, "resource", p);
    const local = rec.local;
    if (local !== undefined && local !== true) {
      throw new ConfigError(`${p}.local: must be true when present`);
    }
    // approval-categories: the marker is reserved for the machine-local store —
    // a config rule can never carry it, so no config path can grant blanket shell.
    if (!localStore && local !== undefined) {
      throw new ConfigError(
        `${p}.local: local grants are only valid in .shepherd/permissions.json — config rules cannot carry them`,
      );
    }
    if (localStore && local === true && !(action === COMMAND_ACTION && resource === undefined && effect === "allow")) {
      throw new ConfigError(
        `${p}.local: the local marker is only valid on a resourceless run_command allow rule`,
      );
    }
    if ((action === COMMAND_ACTION || action === "*") && effect === "allow" && resource === undefined) {
      if (!(localStore && local === true)) {
        throw new ConfigError(
          `${p}: allow rules for action "${action}" must specify a resource prefix — blanket shell grants are not allowed` +
            (localStore ? " (an interactive always-allow rule must carry the local: true marker)" : ""),
        );
      }
    }
    if (effect === "allow" && resource !== undefined && isBannedRuleResource(resource)) {
      throw new ConfigError(
        `${p}.resource: "${resource}" references a banned interpreter/shell wrapper — policy rails forbid granting it`,
      );
    }
    const out: PermissionRule = { action, effect };
    if (resource !== undefined) out.resource = resource;
    if (local === true) out.local = true;
    return out;
  });
}

export function validateConfig(raw: Record<string, unknown>, path = "<config>"): ShepherdConfig {
  assertKeys(raw, TOP_LEVEL_KEYS, path);
  const config = defaultConfig();

  // gates
  if (raw.gates !== undefined) {
    const gates = asMapping(raw.gates, `${path}:gates`);
    assertKeys(gates, GATE_KEYS, `${path}:gates`);

    for (const name of COMMAND_GATES) {
      const section = gates[name];
      if (section === undefined) continue;
      const rec = asMapping(section, `${path}:gates.${name}`);
      assertKeys(rec, name === "advanced" ? ADVANCED_KEYS : COMMAND_GATE_KEYS, `${path}:gates.${name}`);
      const command = reqString(rec, "command", `${path}:gates.${name}`);
      // A7: a command gate that verifies nothing is theater — `tests: "echo ok"`
      // would formally satisfy the floor while proving nothing. Reject at load.
      if (isTrivialCommand(command)) {
        throw new ConfigError(
          `${path}:gates.${name}.command: no-op command "${command}" — a command gate must actually verify something`,
        );
      }
      const timeoutMs = optNumber(rec, "timeoutMs", `${path}:gates.${name}`);
      if (name === "advanced") {
        const kinds = validatedAdvancedKinds(rec.kinds, `${path}:gates.advanced`);
        config.gates.advanced = timeoutMs === undefined ? { command, kinds } : { command, timeoutMs, kinds };
      } else {
        config.gates[name] = timeoutMs === undefined ? { command } : { command, timeoutMs };
      }
    }

    if (gates.security !== undefined) {
      const rec = asMapping(gates.security, `${path}:gates.security`);
      assertKeys(rec, SECURITY_KEYS, `${path}:gates.security`);
      if (typeof rec.enabled !== "boolean") {
        throw new ConfigError(`${path}:gates.security.enabled: expected a boolean`);
      }
      const sast = optString(rec, "sast", `${path}:gates.security`);
      const audit = optString(rec, "audit", `${path}:gates.security`);
      const allowlist =
        rec.allowlist !== undefined ? reqStringArray(rec, "allowlist", `${path}:gates.security`) : undefined;
      config.gates.security = {
        enabled: rec.enabled,
        ...(sast !== undefined ? { sast } : {}),
        ...(audit !== undefined ? { audit } : {}),
        ...(allowlist !== undefined ? { allowlist } : {}),
      };
    }

    if (gates.coverage !== undefined) {
      const rec = asMapping(gates.coverage, `${path}:gates.coverage`);
      assertKeys(rec, COVERAGE_KEYS, `${path}:gates.coverage`);
      if (typeof rec.enabled !== "boolean") {
        throw new ConfigError(`${path}:gates.coverage.enabled: expected a boolean`);
      }
      const enabled = rec.enabled;
      // Strict: a coverage gate with no command verifies nothing — reject at
      // validation time instead of producing a confusing runtime error.
      let command: string | undefined;
      if (enabled) {
        if (typeof rec.command !== "string" || rec.command.trim() === "") {
          throw new ConfigError(`${path}:gates.coverage.command: required when coverage is enabled`);
        }
        command = rec.command;
      } else {
        command = optString(rec, "command", `${path}:gates.coverage`);
      }
      const timeoutMs = optNumber(rec, "timeoutMs", `${path}:gates.coverage`);
      const minOverall = optPercent(rec, "minOverall", `${path}:gates.coverage`);
      const minDiff = optPercent(rec, "minDiff", `${path}:gates.coverage`);
      config.gates.coverage = {
        enabled,
        ...(command !== undefined ? { command } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(minOverall !== undefined ? { minOverall } : {}),
        ...(minDiff !== undefined ? { minDiff } : {}),
      };
    }

    if (gates.aiReview !== undefined) {
      const rec = asMapping(gates.aiReview, `${path}:gates.aiReview`);
      assertKeys(rec, AIREVIEW_KEYS, `${path}:gates.aiReview`);
      if (typeof rec.enabled !== "boolean") {
        throw new ConfigError(`${path}:gates.aiReview.enabled: expected a boolean`);
      }
      const criteria =
        rec.criteria !== undefined ? reqStringArray(rec, "criteria", `${path}:gates.aiReview`) : undefined;
      const provider =
        rec.provider !== undefined ? reqString(rec, "provider", `${path}:gates.aiReview`) : undefined;
      config.gates.aiReview = {
        enabled: rec.enabled,
        ...(criteria !== undefined ? { criteria } : {}),
        ...(provider !== undefined ? { provider } : {}),
      };
    }

    if (gates.testIntegrity !== undefined) {
      const rec = asMapping(gates.testIntegrity, `${path}:gates.testIntegrity`);
      assertKeys(rec, new Set(["enabled"]), `${path}:gates.testIntegrity`);
      if (typeof rec.enabled !== "boolean") throw new ConfigError(`${path}:gates.testIntegrity.enabled: expected a boolean`);
      config.gates.testIntegrity = { enabled: rec.enabled };
    }
    if (gates.testProof !== undefined) {
      const rec = asMapping(gates.testProof, `${path}:gates.testProof`);
      assertKeys(rec, new Set(["enabled", "maxMutants"]), `${path}:gates.testProof`);
      if (typeof rec.enabled !== "boolean") throw new ConfigError(`${path}:gates.testProof.enabled: expected a boolean`);
      const max = rec.maxMutants;
      if (max !== undefined && (typeof max !== "number" || !Number.isInteger(max) || max < 1)) {
        throw new ConfigError(`${path}:gates.testProof.maxMutants: expected a positive integer`);
      }
      config.gates.testProof = { enabled: rec.enabled, ...(max !== undefined ? { maxMutants: max } : {}) };
    }
    if (gates.propertyGeneration !== undefined) {
      const rec = asMapping(gates.propertyGeneration, `${path}:gates.propertyGeneration`);
      assertKeys(rec, PROPERTYGEN_KEYS, `${path}:gates.propertyGeneration`);
      if (typeof rec.enabled !== "boolean") throw new ConfigError(`${path}:gates.propertyGeneration.enabled: expected a boolean`);
      const max = rec.maxProperties;
      if (max !== undefined && (typeof max !== "number" || !Number.isInteger(max) || max < 1)) {
        throw new ConfigError(`${path}:gates.propertyGeneration.maxProperties: expected a positive integer`);
      }
      config.gates.propertyGeneration = { enabled: rec.enabled, ...(max !== undefined ? { maxProperties: max } : {}) };
    }
    if (gates.runtime !== undefined) {
      const rec = asMapping(gates.runtime, `${path}:gates.runtime`);
      assertKeys(rec, RUNTIME_KEYS, `${path}:gates.runtime`);
      if (typeof rec.enabled !== "boolean") {
        throw new ConfigError(`${path}:gates.runtime.enabled: expected a boolean`);
      }
      const enabled = rec.enabled;
      // Strict: an enabled runtime gate with no launch/ready verifies nothing —
      // reject at validation time instead of producing a confusing runtime error.
      let launch: string | undefined;
      let ready: RuntimeReadyProbe | undefined;
      if (enabled) {
        launch = reqString(rec, "launch", `${path}:gates.runtime`);
        if (rec.ready === undefined) {
          throw new ConfigError(`${path}:gates.runtime.ready: required when runtime is enabled`);
        }
        ready = parseReadyProbe(rec.ready, `${path}:gates.runtime.ready`);
      } else {
        launch = optString(rec, "launch", `${path}:gates.runtime`);
        if (rec.ready !== undefined) {
          ready = parseReadyProbe(rec.ready, `${path}:gates.runtime.ready`);
        }
      }
      let probes: RuntimeProbe[] | undefined;
      if (rec.probes !== undefined) {
        if (!Array.isArray(rec.probes)) {
          throw new ConfigError(`${path}:gates.runtime.probes: expected an array`);
        }
        probes = rec.probes.map((p, i) => parseRuntimeProbe(p, `${path}:gates.runtime.probes[${i}]`));
      }
      const forbiddenLogPatterns =
        rec.forbiddenLogPatterns !== undefined
          ? reqStringArray(rec, "forbiddenLogPatterns", `${path}:gates.runtime`)
          : undefined;
      if (forbiddenLogPatterns !== undefined) {
        for (const [i, pattern] of forbiddenLogPatterns.entries()) {
          validateRegex(pattern, `${path}:gates.runtime.forbiddenLogPatterns[${i}]`);
        }
      }
      const timeoutMs = optNumber(rec, "timeoutMs", `${path}:gates.runtime`);
      const readyTimeoutMs = optNumber(rec, "readyTimeoutMs", `${path}:gates.runtime`);
      config.gates.runtime = {
        enabled,
        ...(launch !== undefined ? { launch } : {}),
        ...(ready !== undefined ? { ready } : {}),
        ...(probes !== undefined ? { probes } : {}),
        ...(forbiddenLogPatterns !== undefined ? { forbiddenLogPatterns } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(readyTimeoutMs !== undefined ? { readyTimeoutMs } : {}),
      };
    }
  }

  // hooks (M4 run-level + tool-level PreToolUse/PostToolUse + C5 stop — Claude
  // Code-compatible exit-code protocol)
  if (raw.hooks !== undefined) {
    const rec = asMapping(raw.hooks, `${path}:hooks`);
    assertKeys(rec, HOOKS_KEYS, `${path}:hooks`);
    const hooks: {
      preGate?: HookEntry[];
      postGate?: HookEntry[];
      preToolUse?: HookEntry[];
      postToolUse?: HookEntry[];
      stop?: HookEntry[];
    } = {};
    for (const key of ["preGate", "postGate", "preToolUse", "postToolUse", "stop"] as const) {
      const v = rec[key];
      if (v === undefined) continue;
      if (!Array.isArray(v)) {
        throw new ConfigError(`${path}:hooks.${key}: expected an array`);
      }
      // C5: `matcher` scopes per-tool hooks only — on run-level or stop
      // entries it is a fail-closed ConfigError (those events have no tool
      // context, so a scoping field would be silently meaningless).
      const toolScoped = key === "preToolUse" || key === "postToolUse";
      hooks[key] = v.map((entry, i) => {
        const p = `${path}:hooks.${key}[${i}]`;
        const e = asMapping(entry, p);
        assertKeys(e, toolScoped ? TOOL_HOOK_ENTRY_KEYS : HOOK_ENTRY_KEYS, p);
        const command = reqString(e, "command", p);
        const timeoutMs = optNumber(e, "timeoutMs", p);
        const matcher = toolScoped ? optString(e, "matcher", p) : undefined;
        const out: HookEntry = { command };
        if (timeoutMs !== undefined) out.timeoutMs = timeoutMs;
        if (matcher !== undefined) out.matcher = matcher;
        return out;
      });
    }
    config.hooks = hooks;
  }

  // sandbox
  if (raw.sandbox !== undefined) {
    const rec = asMapping(raw.sandbox, `${path}:sandbox`);
    assertKeys(rec, SANDBOX_KEYS, `${path}:sandbox`);
    const mode = rec.mode;
    if (mode !== undefined && mode !== "docker" && mode !== "local" && mode !== "seatbelt") {
      throw new ConfigError(`${path}:sandbox.mode: expected "docker", "local", or "seatbelt"`);
    }
    const network = rec.network;
    if (network !== undefined && network !== "none" && network !== "allow") {
      throw new ConfigError(`${path}:sandbox.network: expected "none" or "allow"`);
    }
    const image = optString(rec, "image", `${path}:sandbox`);
    const timeoutMs = optNumber(rec, "timeoutMs", `${path}:sandbox`);
    config.sandbox = {
      mode: mode === "docker" || mode === "local" || mode === "seatbelt" ? mode : "docker",
      ...(image !== undefined ? { image } : {}),
      network: network === "none" || network === "allow" ? network : "none",
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  }

  // enforcement
  if (raw.enforcement !== undefined) {
    if (raw.enforcement !== "report-only" && raw.enforcement !== "enforce") {
      throw new ConfigError(`${path}:enforcement: expected "report-only" or "enforce"`);
    }
    config.enforcement = raw.enforcement;
  }

  // docs (docs-driven development enforcement, R5): enabled boolean, dir a
  // safe repo-relative path, require a non-empty duplicate-free subset of the
  // closed kind set. Defaults come from defaultConfig() (all three kinds).
  if (raw.docs !== undefined) {
    const rec = asMapping(raw.docs, `${path}:docs`);
    assertKeys(rec, DOCS_KEYS, `${path}:docs`);
    const dc = { ...(config.docs as DocsConfig) };
    if (rec.enabled !== undefined) {
      if (typeof rec.enabled !== "boolean") {
        throw new ConfigError(`${path}:docs.enabled: expected a boolean`);
      }
      dc.enabled = rec.enabled;
    }
    if (rec.dir !== undefined) {
      dc.dir = validatedDocsDir(rec.dir, `${path}:docs`);
    }
    if (rec.require !== undefined) {
      dc.require = validatedDocKinds(rec.require, `${path}:docs`);
    }
    config.docs = dc;
  }

  // tdd (test-driven development enforcement): enabled boolean
  if (raw.tdd !== undefined) {
    const rec = asMapping(raw.tdd, `${path}:tdd`);
    assertKeys(rec, TDD_KEYS, `${path}:tdd`);
    const tc = { ...(config.tdd as TddConfig) };
    if (rec.enabled !== undefined) {
      if (typeof rec.enabled !== "boolean") {
        throw new ConfigError(`${path}:tdd.enabled: expected a boolean`);
      }
      tc.enabled = rec.enabled;
    }
    config.tdd = tc;
  }

  if (raw.autoMode !== undefined) {
    const at = `${path}:autoMode`;
    const rec = asMapping(raw.autoMode, at);
    assertKeys(rec, AUTO_MODE_KEYS, at);
    const out: AutoModeConfig = {};
    for (const key of ["provider", "model"] as const) {
      if (rec[key] !== undefined) out[key] = reqString(rec, key, at);
    }
    if (out.model !== undefined && out.provider === undefined) {
      throw new ConfigError(`${at}.model: needs autoMode.provider as well`);
    }
    for (const key of ["environment", "allow", "softDeny", "hardDeny"] as const) {
      const value = rec[key];
      if (value === undefined) continue;
      if (!Array.isArray(value) || !value.every((v): v is string => typeof v === "string" && v.trim() !== "")) {
        throw new ConfigError(`${at}.${key}: expected an array of non-empty strings`);
      }
      out[key] = value;
    }
    config.autoMode = out;
  }

  if (raw.chat !== undefined) {
    const at = `${path}:chat`;
    const rec = asMapping(raw.chat, at);
    assertKeys(rec, new Set(["turnTimeoutMs", "verify"]), at);
    const turnTimeoutMs = optNumber(rec, "turnTimeoutMs", at);
    config.chat = turnTimeoutMs !== undefined ? { turnTimeoutMs } : {};
    if (rec["verify"] !== undefined) {
      if (typeof rec["verify"] !== "boolean") throw new Error(`${at}.verify must be true or false`);
      config.chat.verify = rec["verify"];
    }
  }

  // permissions (ordered, last-match-wins — OpenCode semantics; rails in parsePermissionRules)
  if (raw.permissions !== undefined) {
    config.permissions = parsePermissionRules(raw.permissions, `${path}:permissions`);
  }

  // fixLoop
  if (raw.fixLoop !== undefined) {
    const rec = asMapping(raw.fixLoop, `${path}:fixLoop`);
    assertKeys(rec, FIXLOOP_KEYS, `${path}:fixLoop`);
    const fl = { ...config.fixLoop };
    if (rec.enabled !== undefined) {
      if (typeof rec.enabled !== "boolean") {
        throw new ConfigError(`${path}:fixLoop.enabled: expected a boolean`);
      }
      fl.enabled = rec.enabled;
    }
    if (rec.mutationProbe !== undefined) {
      if (typeof rec.mutationProbe !== "boolean") {
        throw new ConfigError(`${path}:fixLoop.mutationProbe: expected a boolean`);
      }
      fl.mutationProbe = rec.mutationProbe;
    }
    const maxIterations = optNumber(rec, "maxIterations", `${path}:fixLoop`);
    const loopWindow = optNumber(rec, "loopWindow", `${path}:fixLoop`);
    const loopMaxRepeats = optNumber(rec, "loopMaxRepeats", `${path}:fixLoop`);
    const tokenBudget = optNumber(rec, "tokenBudget", `${path}:fixLoop`);
    const wallClockTimeoutMs = optNumber(rec, "wallClockTimeoutMs", `${path}:fixLoop`);
    if (maxIterations !== undefined) fl.maxIterations = maxIterations;
    if (loopWindow !== undefined) fl.loopWindow = loopWindow;
    if (loopMaxRepeats !== undefined) fl.loopMaxRepeats = loopMaxRepeats;
    if (tokenBudget !== undefined) fl.tokenBudget = tokenBudget;
    if (wallClockTimeoutMs !== undefined) fl.wallClockTimeoutMs = wallClockTimeoutMs;
    config.fixLoop = fl;
  }

  // task (autonomous runner bounds — `shepherd task "<goal>"`: continuation
  // turns, cumulative token budget, wall clock, stall detection, completion
  // verification). All optional; defaults come from defaultConfig().
  if (raw.task !== undefined) {
    const rec = asMapping(raw.task, `${path}:task`);
    assertKeys(rec, TASK_KEYS, `${path}:task`);
    const tc = { ...config.task };
    if (rec.verify !== undefined) {
      if (typeof rec.verify !== "boolean") {
        throw new ConfigError(`${path}:task.verify: expected a boolean`);
      }
      tc.verify = rec.verify;
    }
    const maxTurns = optNumber(rec, "maxTurns", `${path}:task`);
    const stallLimit = optNumber(rec, "stallLimit", `${path}:task`);
    const tokenBudget = optNumber(rec, "tokenBudget", `${path}:task`);
    const wallClockTimeoutMs = optNumber(rec, "wallClockTimeoutMs", `${path}:task`);
    if (maxTurns !== undefined) {
      if (!Number.isInteger(maxTurns)) {
        throw new ConfigError(`${path}:task.maxTurns must be an integer (got ${maxTurns})`);
      }
      tc.maxTurns = maxTurns;
    }
    if (stallLimit !== undefined) {
      if (!Number.isInteger(stallLimit)) {
        throw new ConfigError(`${path}:task.stallLimit must be an integer (got ${stallLimit})`);
      }
      tc.stallLimit = stallLimit;
    }
    if (tokenBudget !== undefined) tc.tokenBudget = tokenBudget;
    if (wallClockTimeoutMs !== undefined) tc.wallClockTimeoutMs = wallClockTimeoutMs;
    config.task = tc;
  }

  // fanOut (back-pressure sizing — thesis implication 10: the constraint is
  // not how many agents can run, it is how many decisions can be pending your
  // judgment at once). Unset → the task tool's MAX_FANOUT_PER_TURN default.
  if (raw.fanOut !== undefined) {
    const rec = asMapping(raw.fanOut, `${path}:fanOut`);
    assertKeys(rec, FANOUT_KEYS, `${path}:fanOut`);
    const perTurn = optNumber(rec, "perTurn", `${path}:fanOut`);
    if (perTurn !== undefined) {
      if (!Number.isInteger(perTurn)) {
        throw new ConfigError(`${path}:fanOut.perTurn must be an integer (got ${perTurn})`);
      }
      config.fanOut = { perTurn };
    }
  }

  // approvers
  if (raw.approvers !== undefined) {
    config.approvers = reqStringArray(raw, "approvers", path);
  }

  if (raw.sensitivePaths !== undefined) {
    config.sensitivePaths = reqStringArray(raw, "sensitivePaths", path);
  }

  // providers (BYOK / OpenAI-compatible servers)
  if (raw.providers !== undefined) {
    const providers = asMapping(raw.providers, `${path}:providers`);
    const out: Record<string, ProviderEntryConfig> = {};
    for (const [name, spec] of Object.entries(providers)) {
      const p = `${path}:providers.${name}`;
      const rec = asMapping(spec, p);
      assertKeys(rec, PROVIDER_KEYS, p);
      const apiKeyEnv = optString(rec, "apiKeyEnv", p);
      const baseUrl = optString(rec, "baseUrl", p);
      const kind = optString(rec, "kind", p);
      const model = optString(rec, "model", p);
      const contextWindow = optNumber(rec, "contextWindow", p);
      if (kind !== undefined && !PROVIDER_KINDS.some((k) => k === kind)) {
        throw new ConfigError(`${p}: kind must be "anthropic" or "openai" (or openai-responses, chatgpt, google, ollama-cloud, openrouter) (got "${kind}")`);
      }
      // The sign-in's tokens go to OpenAI and nowhere a config file chooses.
      if (kind === "chatgpt" && (baseUrl !== undefined || apiKeyEnv !== undefined)) {
        throw new ConfigError(`${p}: kind "chatgpt" takes no baseUrl or apiKeyEnv — sign in with: shepherd login chatgpt`);
      }
      if (contextWindow !== undefined && !Number.isInteger(contextWindow)) {
        throw new ConfigError(`${p}: contextWindow must be an integer token count (got ${contextWindow})`);
      }
      const effortText = optString(rec, "reasoningEffort", p);
      const reasoningEffort = REASONING_EFFORTS.find((e) => e === effortText);
      if (effortText !== undefined && reasoningEffort === undefined) {
        throw new ConfigError(`${p}: reasoningEffort must be one of ${REASONING_EFFORTS.join(", ")} (got "${effortText}")`);
      }
      out[name] = {};
      if (reasoningEffort !== undefined) out[name].reasoningEffort = reasoningEffort;
      if (apiKeyEnv !== undefined) out[name].apiKeyEnv = apiKeyEnv;
      if (baseUrl !== undefined) out[name].baseUrl = baseUrl;
      if (kind !== undefined) out[name].kind = kind as ProviderKind;
      if (model !== undefined) out[name].model = model;
      if (contextWindow !== undefined) out[name].contextWindow = contextWindow;
    }
    config.providers = out;
  }

  // mcpServers (M6) — stdio MCP servers for the interactive chat surface
  if (raw.mcpServers !== undefined) {
    const servers = asMapping(raw.mcpServers, `${path}:mcpServers`);
    const out: Record<string, McpServerConfig> = {};
    for (const [name, spec] of Object.entries(servers)) {
      const p = `${path}:mcpServers.${name}`;
      if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
        throw new ConfigError(`${p}: server name must match [a-zA-Z0-9_-]+ (got "${name}")`);
      }
      const rec = asMapping(spec, p);
      assertKeys(rec, MCP_SERVER_KEYS, p);
      const command = reqString(rec, "command", p);
      const rawArgs = rec["args"];
      let args: string[] | undefined;
      if (rawArgs !== undefined) {
        if (!Array.isArray(rawArgs) || rawArgs.some((x) => typeof x !== "string")) {
          throw new ConfigError(`${p}:args: expected an array of strings`);
        }
        args = rawArgs as string[];
      }
      let env: Record<string, string> | undefined;
      const rawEnv = rec["env"];
      if (rawEnv !== undefined) {
        const envRec = asMapping(rawEnv, `${p}:env`);
        env = {};
        for (const [k, v] of Object.entries(envRec)) {
          if (typeof v !== "string") throw new ConfigError(`${p}:env.${k}: expected a string`);
          env[k] = v;
        }
      }
      const timeoutMs = optNumber(rec, "timeoutMs", p);
      let enabled: boolean | undefined;
      if (rec["enabled"] !== undefined) {
        if (typeof rec["enabled"] !== "boolean") throw new ConfigError(`${p}:enabled: expected a boolean`);
        enabled = rec["enabled"] as boolean;
      }
      const entry: McpServerConfig = { command };
      if (args !== undefined) entry.args = args;
      if (env !== undefined) entry.env = env;
      if (timeoutMs !== undefined) entry.timeoutMs = timeoutMs;
      if (enabled !== undefined) entry.enabled = enabled;
      out[name] = entry;
    }
    config.mcpServers = out;
  }

  if (raw.localModels !== undefined) {
    const out: NonNullable<ShepherdConfig["localModels"]> = {};
    for (const [model, spec] of Object.entries(asMapping(raw.localModels, `${path}:localModels`))) {
      const p = `${path}:localModels.${model}`;
      const rec = asMapping(spec, p);
      assertKeys(rec, new Set(["provider", "command"]), p);
      const provider = optString(rec, "provider", p);
      const command = optString(rec, "command", p);
      if (!provider || !command) throw new ConfigError(`${p}: provider and command are required`);
      out[model] = { provider, command };
    }
    config.localModels = out;
  }

  // lspServers (D2) — stdio language servers powering the lsp_diagnostics tool
  if (raw.lspServers !== undefined) {
    const servers = asMapping(raw.lspServers, `${path}:lspServers`);
    const out: Record<string, LspServerConfig> = {};
    for (const [name, spec] of Object.entries(servers)) {
      const p = `${path}:lspServers.${name}`;
      if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
        throw new ConfigError(`${p}: server name must match [a-zA-Z0-9_-]+ (got "${name}")`);
      }
      const rec = asMapping(spec, p);
      assertKeys(rec, LSP_SERVER_KEYS, p);
      const command = reqString(rec, "command", p);
      const rawArgs = rec["args"];
      let args: string[] | undefined;
      if (rawArgs !== undefined) {
        if (!Array.isArray(rawArgs) || rawArgs.some((x) => typeof x !== "string")) {
          throw new ConfigError(`${p}:args: expected an array of strings`);
        }
        args = rawArgs as string[];
      }
      let env: Record<string, string> | undefined;
      const rawEnv = rec["env"];
      if (rawEnv !== undefined) {
        const envRec = asMapping(rawEnv, `${p}:env`);
        env = {};
        for (const [k, v] of Object.entries(envRec)) {
          if (typeof v !== "string") throw new ConfigError(`${p}:env.${k}: expected a string`);
          env[k] = v;
        }
      }
      // extensions — REQUIRED, non-empty, every entry dot-prefixed (".ts").
      const rawExt = rec["extensions"];
      if (!Array.isArray(rawExt) || rawExt.length === 0 || rawExt.some((x) => typeof x !== "string")) {
        throw new ConfigError(`${p}:extensions: required — a non-empty array of strings`);
      }
      const extensions = rawExt as string[];
      for (const ext of extensions) {
        if (ext.length < 2 || !ext.startsWith(".")) {
          throw new ConfigError(`${p}:extensions: expected dot-prefixed extensions like ".ts" (got "${ext}")`);
        }
      }
      const languageId = optString(rec, "languageId", p);
      const timeoutMs = optNumber(rec, "timeoutMs", p);
      let enabled: boolean | undefined;
      if (rec["enabled"] !== undefined) {
        if (typeof rec["enabled"] !== "boolean") throw new ConfigError(`${p}:enabled: expected a boolean`);
        enabled = rec["enabled"] as boolean;
      }
      const entry: LspServerConfig = { command, extensions };
      if (args !== undefined) entry.args = args;
      if (env !== undefined) entry.env = env;
      if (languageId !== undefined) entry.languageId = languageId;
      if (timeoutMs !== undefined) entry.timeoutMs = timeoutMs;
      if (enabled !== undefined) entry.enabled = enabled;
      out[name] = entry;
    }
    config.lspServers = out;
  }

  // plugins (D4) — config-declared in-process plugin modules contributing agent
  // tools. Fail-closed like every other section: closed record (PLUGIN_SPEC_KEYS),
  // name pattern, path required non-empty string, enabled optional boolean,
  // unknown keys rejected. Absent (or all-disabled) = no plugin tools by
  // construction (fail-closed). User-trusted: plugins run in-process with the
  // harness's full privileges (no in-process sandbox).
  if (raw.plugins !== undefined) {
    const plugins = asMapping(raw.plugins, `${path}:plugins`);
    const out: Record<string, PluginSpec> = {};
    for (const [name, spec] of Object.entries(plugins)) {
      const p = `${path}:plugins.${name}`;
      if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
        throw new ConfigError(`${p}: plugin name must match [a-zA-Z0-9_-]+ (got "${name}")`);
      }
      const rec = asMapping(spec, p);
      assertKeys(rec, PLUGIN_SPEC_KEYS, p);
      const pluginPath = reqString(rec, "path", p);
      let enabled: boolean | undefined;
      if (rec["enabled"] !== undefined) {
        if (typeof rec["enabled"] !== "boolean") throw new ConfigError(`${p}:enabled: expected a boolean`);
        enabled = rec["enabled"] as boolean;
      }
      const entry: PluginSpec = { path: pluginPath };
      if (enabled !== undefined) entry.enabled = enabled;
      out[name] = entry;
    }
    config.plugins = out;
  }

  if (raw.defaultProvider !== undefined) {
    config.defaultProvider = reqString(raw, "defaultProvider", path);
  }
  if (raw.defaultModel !== undefined) {
    config.defaultModel = reqString(raw, "defaultModel", path);
  }

  // theme (D7) — TUI color theme, display-only. Closed set: anything outside
  // "default" | "colorblind" (or a non-string) is a ConfigError, fail-closed
  // like every other key. Omitted = "default" (no value materialized).
  if (raw.theme !== undefined) {
    if (raw.theme !== "default" && raw.theme !== "colorblind") {
      throw new ConfigError(`${path}:theme must be "default" or "colorblind" (got ${JSON.stringify(raw.theme)})`);
    }
    config.theme = raw.theme;
  }

  // pricing (C8) — per-model USD-per-million-token prices: the ONLY source of
  // the dollar estimates /cost renders. Fail-closed like every other section:
  // closed record (PRICING_KEYS), finite numbers ≥ 0, unknown keys rejected.
  if (raw.pricing !== undefined) {
    const pricing = asMapping(raw.pricing, `${path}:pricing`);
    const out: Record<string, ModelPricing> = {};
    for (const [model, spec] of Object.entries(pricing)) {
      const p = `${path}:pricing.${model}`;
      const rec = asMapping(spec, p);
      assertKeys(rec, PRICING_KEYS, p);
      const inputPerMTok = pricingNumber(rec, "inputPerMTok", p, true);
      const outputPerMTok = pricingNumber(rec, "outputPerMTok", p, true);
      const cacheReadPerMTok = pricingNumber(rec, "cacheReadPerMTok", p, false);
      const cacheWritePerMTok = pricingNumber(rec, "cacheWritePerMTok", p, false);
      const entry: ModelPricing = { inputPerMTok: inputPerMTok as number, outputPerMTok: outputPerMTok as number };
      if (cacheReadPerMTok !== undefined) entry.cacheReadPerMTok = cacheReadPerMTok;
      if (cacheWritePerMTok !== undefined) entry.cacheWritePerMTok = cacheWritePerMTok;
      out[model] = entry;
    }
    config.pricing = out;
  }

  // notifications (C11) — optional terminal bell + notification command for
  // approval/turn/job events. Fail-closed like every other section: closed
  // record (NOTIFICATION_KEYS), bell boolean, command non-empty after trim,
  // unknown keys rejected. An empty section is valid but inactive (no bell,
  // no command — createNotifier returns undefined by absence).
  if (raw.notifications !== undefined) {
    const p = `${path}:notifications`;
    const rec = asMapping(raw.notifications, p);
    assertKeys(rec, NOTIFICATION_KEYS, p);
    const entry: { bell?: boolean; command?: string } = {};
    if (rec["bell"] !== undefined) {
      if (typeof rec["bell"] !== "boolean") throw new ConfigError(`${p}:bell: expected a boolean`);
      entry.bell = rec["bell"] as boolean;
    }
    if (rec["command"] !== undefined) {
      entry.command = reqString(rec, "command", p); // rejects non-string AND empty-after-trim
    }
    config.notifications = entry;
  }

  // defaultProvider must reference a configured provider — a dangling name is
  // a loud misconfiguration, not a silent fallback.
  if (config.defaultProvider !== undefined && config.providers[config.defaultProvider] === undefined) {
    throw new ConfigError(
      `${path}:defaultProvider "${config.defaultProvider}" is not present in providers`,
    );
  }

  return config;
}

// ── `shepherd init` template ─────────────────────────────────────────────

export const CONFIG_TEMPLATE = `# Shepherd configuration — mandatory verification gates for this repository.
# Blueprint: docs/design.md · Full example: .shepherd.example.yaml

sandbox:
  mode: docker        # docker isolates gate runs (network off); seatbelt confines on macOS via sandbox-exec; local = run on the CI runner
  network: none
  image: ""           # REQUIRED for docker mode — must contain your toolchain (e.g. oven/bun:1.3, node:22, python:3.12)
  timeoutMs: 600000

gates:
  tests:
    command: "bun test"
  typecheck:
    command: "bun run typecheck"
  # lint:
  #   command: "bunx eslint ."
  # build:
  #   command: "bun run build"
  # advanced:          # fuzz / property / mutation tests — where the stack supports them (M4)
  #   command: "bun run test:advanced"
  #   kinds: ["fuzz", "property"]  # REQUIRED — declare what the command runs;
  #                                # an undeclared claim is unverifiable (A7)
  security:
    enabled: true     # secret scan (never echoes matched content)
    # sast: "bun run lint:security"  # optional SAST command — run under the
    #                                # sandbox AFTER the secret scan; exit ≠ 0 fails
    #                                # the gate, spawn error / timeout → needs-human
    # audit: "bun audit"            # optional dependency audit — same slot shape
    #                                # as sast: runs under the sandbox after the
    #                                # secret scan; exit ≠ 0 fails the gate
    # allowlist:                    # globs excluded from the secret scan
    #   - "tests/security-fixtures/**"
  # coverage:          # G3 — overall + diff-coverage thresholds
  #   enabled: true
  #   command: "bun test --coverage"   # REQUIRED when enabled; produces
  #                                    # coverage/coverage-summary.json, lcov.info,
  #                                    # or istanbul-style percentage text
  #   minOverall: 80   # 0–100
  #   minDiff: 90      # changed-lines coverage; requires lcov.info + a base ref
  # aiReview:          # G4 — LLM review of the PR diff (needs a provider below)
  #   enabled: true
  #   criteria:
  #     - "correctness"
  #     - "maintainability"
  #     - "security"
  # propertyGeneration:  # opt-in — draft property-based tests for the change; never runs them
  #   enabled: true       # (needs a provider below)
  #   maxProperties: 5    # optional cap on drafted properties (default 5)
  # runtime:           # G5 — runtime verification: launch/drive/observe the REAL app
  #   enabled: true     # (thesis: passing tests are evidence, not proof). Requires sandbox.mode local.
  #   launch: "bun run serve"       # background process (own process group; reaped after verification)
  #   ready:                         # readiness probe — REQUIRED when enabled
  #     type: http           # http | log
  #     url: "http://localhost:3000/health"
  #     expectStatus: 200
  #   probes:                # behavioral probes — drive the running app (fail-fast, first failure fails)
  #     - name: "health responds"
  #       type: http
  #       url: "http://localhost:3000/health"
  #       expectBodyContains: "ok"
  #     - name: "cli smoke"
  #       type: command
  #       command: "bun run check:smoke"
  #       expectExitCode: 0
  #   forbiddenLogPatterns:  # regexes that must NOT appear in app output during verification
  #     - "UncaughtException"
  #   timeoutMs: 120000      # overall budget (launch + readiness + probes)
  #   readyTimeoutMs: 30000  # readiness deadline

# hooks:               # run-level + tool-level hooks — Claude Code-compatible protocol:
#   preGate:             # JSON context on stdin; exit 0 allow · 2 deny (blocks) · 49 halt · other = error
#     - command: "bun run checks:policy"
#       timeoutMs: 60000   # optional; hooks default to 60s
#   postGate:            # annotation only — runs after the verdict, never changes it
#     - command: "bun run checks:annotate"
#   preToolUse:          # gates EVERY agent tool call — fail-closed (error/timeout/unexpected exit = deny);
#     - command: "bun run checks:guard-tool"   # stdout JSON may allow/deny/ask, rewrite input, add context
#   postToolUse:         # advisory — runs after execution; exit 2 stderr is fed back to the model
#     - command: "bun run checks:annotate-tool"

enforcement: report-only # DEFAULT — fail verdicts are reported, never auto-fixed.
                         # "enforce" is the explicit opt-in that runs the fix loop
                         # below on fail verdicts (and fails the CI workflow).

# docs:                # docs-driven development enforcement — these DEFAULTS
#                      # apply when the section is unset (enabled: true,
#                      # dir: ".shepherd/docs", require: all three kinds).
#                      # Uncomment to change:
#   enabled: true              # false drops the docset checks, write policy,
#                              # docs-conformance gate stage, and docs-first prompts
#   dir: ".shepherd/docs"      # repo-relative docset directory (no absolute paths, no "..")
#   require: ["PRD", "DESIGN", "PLAN"]  # required docset kinds (closed set, no duplicates)

fixLoop:               # bounded auto-fix loop on fail verdicts (M2) — runs only
                       # when enforcement: enforce
  enabled: true
  maxIterations: 3
# mutationProbe: false  # prove-the-test full form: revert the fix, re-run gates,
                        # expect fail. Opt-in, default OFF (needs a clean checkout);
                        # probe failure routes to needs-human — see src/gates/proveTest.ts

# task:                # autonomous runner bounds (\`shepherd task "<goal>"\`) —
#                      # the runner decomposes the goal into a todo checklist and
#                      # continues turns automatically until it is complete;
#                      # completion is verified with the gates above, not narrated.
#   maxTurns: 12             # hard cap on continuation turns
#   tokenBudget: 2000000     # cumulative new-work tokens across all turns
#   wallClockTimeoutMs: 3600000  # whole-task wall clock (1 hour)
#   stallLimit: 3            # consecutive turns with an unchanged checklist → needs-human
#   verify: true             # run the configured gates once at completion

# fanOut:              # back-pressure sizing: cap sub-agent fan-out per turn.
#   perTurn: 3          # The constraint is not how many agents can run, but how
                       # many decisions can be pending your judgment at once.

# Provider for the fix loop + AI review. Without a provider entry, fail
# verdicts stay fail (no auto-fix attempted, review routes to a human).
providers:
  anthropic:               # BYOK — the API key is read from the named env var
    apiKeyEnv: ANTHROPIC_API_KEY
    # model: claude-opus-5-5        # optional per-entry model override (beats defaultModel)
    # contextWindow: 200000        # optional — chat compaction threshold basis (tokens)
  # omlx:                    # any OpenAI-compatible server (oMLX, vLLM, Ollama, LM Studio)
  #   kind: openai
  #   baseUrl: "http://localhost:8000/v1"
  #   model: "Qwen4-35B-A3B-oQ3e-mtp"   # required for kind: openai if defaultModel is unset
  #   # apiKeyEnv: OMLX_API_KEY   # optional Bearer auth — enforced only when set
defaultProvider: anthropic
defaultModel: claude-opus-5-5    # Shepherd's default fix model — for kind: openai, the model id your server lists

# pricing:               # C8 — per-model USD per million tokens; the ONLY
#                        # source of the dollar estimates \`/cost\` renders.
#                        # No built-in price table ships — prices change, so
#                        # verify against your provider's current pricing.
#                        # Values ≥ 0 (0 = free/local); unpriced models show
#                        # tokens only ("not priced").
#   claude-opus-5-5:
#     inputPerMTok: 15        # required — USD per million input tokens
#     outputPerMTok: 75       # required — USD per million output tokens
#     cacheReadPerMTok: 1.5   # optional — without a cache price, cache tokens
#     cacheWritePerMTok: 18.75 # optional   are reported but excluded from the
#                             # estimate, and /cost states the exclusion

# mcpServers:               # MCP servers (stdio JSON-RPC) — their tools join \`shepherd chat\`
#   filesystem:
#     command: "npx"
#     args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
#     # timeoutMs: 60000       # per-request timeout (default 60s)
#     # enabled: true          # false = configured but disabled

# lspServers:               # language servers (stdio JSON-RPC) — power the \`lsp_diagnostics\` tool
#   typescript:
#     command: "typescript-language-server"
#     args: ["--stdio"]
#     extensions: [".ts"]     # REQUIRED — dot-prefixed; first match in config order wins
#     # languageId: "typescript"  # optional override (default: extension minus the dot)
#     # timeoutMs: 60000       # per-request timeout (default 60s)
#     # enabled: true          # false = configured but disabled

# plugins:                  # in-process plugin modules — their tools join \`shepherd chat\` (D4)
#   greet:
#     path: "./plugins/greet.ts"   # REQUIRED — module file; default export { tools: [...] }
#     # enabled: true             # false = configured but disabled

approvers: []          # override approvers — who may run \`shepherd override <sha> <reason>\` (M4)
`;

// ── `shepherd init --global` template ────────────────────────────────────

export const GLOBAL_CONFIG_TEMPLATE = `# Global Shepherd config — ~/.shepherd.yaml
# Fallback used by any directory WITHOUT its own .shepherd.yaml. A project's
# .shepherd.yaml always wins; --config <path> beats both.
#
# Deliberately provider-centric (no gates): \`shepherd gate\` verifies the
# project it runs in, so gating a bare directory honestly reports "nothing
# configured" instead of borrowing another project's setup.

providers:
  anthropic:               # BYOK — the API key is read from the named env var
    apiKeyEnv: ANTHROPIC_API_KEY
  # omlx:                    # any OpenAI-compatible server (oMLX, vLLM, Ollama, LM Studio)
  #   kind: openai
  #   baseUrl: "http://localhost:8000/v1"
  #   model: "Qwen4-35B-A3B-oQ3e-mtp"   # required for kind: openai if defaultModel is unset
defaultProvider: anthropic
defaultModel: claude-opus-5-5

# mcpServers:               # MCP servers (stdio) join \`shepherd chat\` from any directory
#   filesystem:
#     command: "npx"
#     args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]

# lspServers:               # language servers power \`lsp_diagnostics\` from any directory
#   typescript:
#     command: "typescript-language-server"
#     args: ["--stdio"]
#     extensions: [".ts"]     # REQUIRED — dot-prefixed; first match in config order wins
`;