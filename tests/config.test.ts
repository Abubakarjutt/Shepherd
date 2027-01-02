import { test, expect, afterAll } from "bun:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_TEMPLATE, ConfigError, globalConfigPath, loadConfig, parsePermissionRules, validateConfig } from "../src/config";
import type { RuntimeProbe } from "../src/types";

const dir = await mkdtemp(join(tmpdir(), "shepherd-config-test-"));
afterAll(() => rm(dir, { recursive: true, force: true }));

async function writeConfig(name: string, content: string): Promise<string> {
  const p = join(dir, name);
  await writeFile(p, content);
  return p;
}

test("loads a minimal valid config and applies defaults", async () => {
  const p = await writeConfig(
    "minimal.yaml",
    `gates:
  tests:
    command: "bun test"
`,
  );
  const c = loadConfig(p);
  expect(c.gates.tests?.command).toBe("bun test");
  expect(c.sandbox?.mode).toBe("docker");
  expect(c.sandbox?.network).toBe("none");
  expect(c.enforcement).toBe("report-only");
  expect(c.fixLoop.maxIterations).toBe(3);
  expect(c.permissions).toEqual([]);
});

test("missing file → ConfigError", () => {
  expect(() => loadConfig(join(dir, "nope.yaml"))).toThrow(ConfigError);
});

test("non-mapping YAML → ConfigError", async () => {
  const p = await writeConfig("scalar.yaml", "just a string");
  expect(() => loadConfig(p)).toThrow(ConfigError);
});

test("unknown top-level key → ConfigError (strict: typos must not disable gates)", async () => {
  const p = await writeConfig(
    "typo.yaml",
    `gates:
  tests:
    command: "bun test"
typset:
  command: "x"
`,
  );
  expect(() => loadConfig(p)).toThrow(ConfigError);
});

test("unknown gate sub-key → ConfigError", () => {
  expect(() => validateConfig({ gates: { tests: { command: "x", commmand: "y" } } })).toThrow(ConfigError);
});

test("gate section without command → ConfigError", async () => {
  const p = await writeConfig("nocommand.yaml", "gates:\n  tests: {}\n");
  expect(() => loadConfig(p)).toThrow(ConfigError);
});

test("empty image string treated as unset", async () => {
  const p = await writeConfig("emptyimage.yaml", "sandbox:\n  mode: docker\n  image: \"\"\n");
  const c = loadConfig(p);
  expect(c.sandbox?.image).toBeUndefined();
});

test("invalid sandbox mode → ConfigError", async () => {
  const p = await writeConfig("badmode.yaml", "sandbox:\n  mode: podman\n");
  expect(() => loadConfig(p)).toThrow(ConfigError);
});

test("seatbelt mode accepted (D3)", async () => {
  const p = await writeConfig("seatbelt.yaml", "sandbox:\n  mode: seatbelt\n  network: none\n  timeoutMs: 30000\n");
  const c = loadConfig(p);
  expect(c.sandbox?.mode).toBe("seatbelt");
  expect(c.sandbox?.network).toBe("none");
  expect(c.sandbox?.timeoutMs).toBe(30000);
});

test("permissions validated, ordered preserved", async () => {
  const p = await writeConfig(
    "perms.yaml",
    `permissions:
  - action: "edit"
    effect: "allow"
  - action: "bash"
    resource: "rm -rf *"
    effect: "deny"
`,
  );
  const c = loadConfig(p);
  expect(c.permissions).toHaveLength(2);
  expect(c.permissions[0]?.action).toBe("edit");
  expect(c.permissions[1]?.resource).toBe("rm -rf *");
});

test("invalid permission effect → ConfigError", async () => {
  const p = await writeConfig("badperm.yaml", "permissions:\n  - action: \"x\"\n    effect: \"maybe\"\n");
  expect(() => loadConfig(p)).toThrow(ConfigError);
});

test("fixLoop overrides merge with defaults", async () => {
  const p = await writeConfig("fixloop.yaml", "fixLoop:\n  maxIterations: 5\n");
  const c = loadConfig(p);
  expect(c.fixLoop.maxIterations).toBe(5);
  expect(c.fixLoop.loopWindow).toBe(10); // default preserved
});

test("fanOut perTurn validated; unset means the task tool default", () => {
  // Back-pressure sizing (thesis implication 10): unset → MAX_FANOUT_PER_TURN fallback.
  expect(validateConfig({}).fanOut).toBeUndefined();
  expect(validateConfig({ fanOut: { perTurn: 2 } }).fanOut?.perTurn).toBe(2);
  expect(() => validateConfig({ fanOut: { perTurn: 2.5 } })).toThrow(ConfigError); // integer only
  expect(() => validateConfig({ fanOut: { perTurn: 0 } })).toThrow(ConfigError); // positive only
  expect(() => validateConfig({ fanOut: { extra: 1 } })).toThrow(ConfigError); // unknown key
  expect(() => validateConfig({ fanOut: "3" })).toThrow(ConfigError); // mapping only
});

test("fanOut loads from a workspace config file", async () => {
  const p = await writeConfig("fanout.yaml", "fanOut:\n  perTurn: 4\n");
  const c = loadConfig(p);
  expect(c.fanOut?.perTurn).toBe(4);
});

test("coverage + aiReview shapes validated", async () => {
  const p = await writeConfig(
    "m3.yaml",
    `gates:
  coverage:
    enabled: true
    command: "bun test --coverage"
    timeoutMs: 600000
    minOverall: 80
    minDiff: 90
  aiReview:
    enabled: true
    criteria:
      - "correctness"
`,
  );
  const c = loadConfig(p);
  expect(c.gates.coverage?.command).toBe("bun test --coverage");
  expect(c.gates.coverage?.minOverall).toBe(80);
  expect(c.gates.coverage?.minDiff).toBe(90);
  expect(c.gates.coverage?.timeoutMs).toBe(600000);
  expect(c.gates.aiReview?.criteria).toEqual(["correctness"]);
});

test("coverage.enabled must be boolean", async () => {
  const p = await writeConfig("badcov.yaml", "gates:\n  coverage:\n    enabled: \"yes\"\n");
  expect(() => loadConfig(p)).toThrow(ConfigError);
});

test("coverage enabled without command → ConfigError (strict: a gate that verifies nothing)", () => {
  expect(() =>
    validateConfig({ gates: { coverage: { enabled: true, minOverall: 80 } } }),
  ).toThrow(/command: required when coverage is enabled/);
  // Disabled coverage needs no command (it is skipped, not run).
  const off = validateConfig({ gates: { coverage: { enabled: false } } });
  expect(off.gates.coverage?.command).toBeUndefined();
});

test("coverage thresholds are 0–100 percentages", () => {
  const base = { enabled: true, command: "x" };
  expect(validateConfig({ gates: { coverage: { ...base, minOverall: 0 } } }).gates.coverage?.minOverall).toBe(0);
  expect(validateConfig({ gates: { coverage: { ...base, minDiff: 100 } } }).gates.coverage?.minDiff).toBe(100);
  expect(() => validateConfig({ gates: { coverage: { ...base, minOverall: 101 } } })).toThrow(
    /between 0 and 100/,
  );
  expect(() => validateConfig({ gates: { coverage: { ...base, minDiff: -1 } } })).toThrow(
    /between 0 and 100/,
  );
  expect(() => validateConfig({ gates: { coverage: { ...base, minOverall: "80" } } })).toThrow(ConfigError);
});

test("unknown coverage/aiReview keys → ConfigError", () => {
  expect(() => validateConfig({ gates: { coverage: { enabled: true, command: "x", minCover: 80 } } })).toThrow(
    ConfigError,
  );
  expect(() => validateConfig({ gates: { aiReview: { enabled: true, prompt: "x" } } })).toThrow(ConfigError);
});

test("aiReview provider parses and rejects non-string", async () => {
  const p = await writeConfig(
    "aireview-provider.yaml",
    `gates:
  aiReview:
    enabled: true
    provider: "anthropic"
`,
  );
  const c = loadConfig(p);
  expect(c.gates.aiReview?.provider).toBe("anthropic");
  // Absent provider → undefined (backward compatible).
  const none = await writeConfig("aireview-noprovider.yaml", "gates:\n  aiReview:\n    enabled: true\n");
  expect(loadConfig(none).gates.aiReview?.provider).toBeUndefined();
  // Non-string or empty → ConfigError naming the path.
  expect(() =>
    validateConfig({ gates: { aiReview: { enabled: true, provider: 42 } } }),
  ).toThrow(/gates\.aiReview\.provider/);
  expect(() =>
    validateConfig({ gates: { aiReview: { enabled: true, provider: "" } } }),
  ).toThrow(/gates\.aiReview\.provider/);
});

// ── A2: runtime gate config ─────────────────────────────────────────────

test("runtime gate full shape validated", () => {
  const c = validateConfig({
    gates: {
      runtime: {
        enabled: true,
        launch: "bun run serve",
        ready: { type: "http", url: "http://127.0.0.1:3000/health", expectStatus: 200 },
        probes: [
          { type: "http", url: "http://127.0.0.1:3000/api", expectBodyContains: "ok" },
          { name: "db-check", type: "command", command: "pg_isready", expectExitCode: 0 },
        ],
        forbiddenLogPatterns: ["UncaughtException"],
        timeoutMs: 120000,
        readyTimeoutMs: 30000,
      },
    },
  });
  const rt = c.gates.runtime;
  expect(rt?.enabled).toBe(true);
  expect(rt?.launch).toBe("bun run serve");
  expect(rt?.ready).toEqual({ type: "http", url: "http://127.0.0.1:3000/health", expectStatus: 200 });
  expect(rt?.probes).toHaveLength(2);
  expect(rt?.probes?.[1]?.name).toBe("db-check");
  expect(rt?.forbiddenLogPatterns).toEqual(["UncaughtException"]);
  expect(rt?.timeoutMs).toBe(120000);
  expect(rt?.readyTimeoutMs).toBe(30000);
});

test("runtime enabled requires launch and ready (strict: a gate that verifies nothing)", () => {
  expect(() => validateConfig({ gates: { runtime: { enabled: true } } })).toThrow(
    /launch: expected a non-empty string/,
  );
  expect(() => validateConfig({ gates: { runtime: { enabled: true, launch: "x" } } })).toThrow(
    /ready: required when runtime is enabled/,
  );
  // Disabled → both optional (the gate is skipped, not run).
  const off = validateConfig({ gates: { runtime: { enabled: false } } });
  expect(off.gates.runtime?.launch).toBeUndefined();
  expect(off.gates.runtime?.ready).toBeUndefined();
});

test("runtime ready/probe types strictly validated", () => {
  expect(() =>
    validateConfig({ gates: { runtime: { enabled: false, ready: { type: "ws", url: "x" } } } }),
  ).toThrow(/expected "http" or "log"/);
  expect(() =>
    validateConfig({ gates: { runtime: { enabled: false, probes: [{ type: "grpc", command: "x" }] } } }),
  ).toThrow(/expected "http" or "command"/);
});

test("runtime regexes must compile at validation time", () => {
  expect(() =>
    validateConfig({ gates: { runtime: { enabled: false, ready: { type: "log", pattern: "([" } } } }),
  ).toThrow(/invalid regex/);
  expect(() =>
    validateConfig({ gates: { runtime: { enabled: false, forbiddenLogPatterns: ["[bad"] } } }),
  ).toThrow(/invalid regex/);
});

test("expectExitCode accepts 0, rejects negatives", () => {
  const ok = validateConfig({
    gates: { runtime: { enabled: false, probes: [{ type: "command", command: "x", expectExitCode: 0 }] } },
  });
  const probe = ok.gates.runtime?.probes?.[0] as Extract<RuntimeProbe, { type: "command" }> | undefined;
  expect(probe?.expectExitCode).toBe(0);
  expect(() =>
    validateConfig({
      gates: { runtime: { enabled: false, probes: [{ type: "command", command: "x", expectExitCode: -1 }] } },
    }),
  ).toThrow(/non-negative/);
});

test("runtime unknown keys / non-boolean enabled → ConfigError", () => {
  expect(() =>
    validateConfig({
      gates: { runtime: { enabled: true, launch: "x", ready: { type: "http", url: "u" }, launchCmd: "y" } },
    }),
  ).toThrow(ConfigError);
  expect(() => validateConfig({ gates: { runtime: { enabled: "yes" } } })).toThrow(/expected a boolean/);
});

test("runtime loads from a workspace config file", async () => {
  const p = await writeConfig(
    "runtime.yaml",
    `gates:
  runtime:
    enabled: true
    launch: "bun run serve"
    ready:
      type: "http"
      url: "http://127.0.0.1:3000/health"
    probes:
      - type: "command"
        command: "pg_isready"
        expectExitCode: 0
`,
  );
  const c = loadConfig(p);
  expect(c.gates.runtime?.enabled).toBe(true);
  expect(c.gates.runtime?.launch).toBe("bun run serve");
  expect(c.gates.runtime?.ready).toEqual({ type: "http", url: "http://127.0.0.1:3000/health" });
  expect(c.gates.runtime?.probes?.[0]?.type).toBe("command");
});

test("security allowlist parsed", async () => {
  const p = await writeConfig(
    "sec.yaml",
    `gates:
  security:
    enabled: true
    allowlist:
      - "tests/fixtures/**"
`,
  );
  const c = loadConfig(p);
  expect(c.gates.security?.allowlist).toEqual(["tests/fixtures/**"]);
});

// ── M2: enforcement, fix loop, policy rails, providers ──────────────────

test("enforcement accepts only report-only or enforce", async () => {
  const bad = await writeConfig("enf-bad.yaml", "enforcement: bogus\n");
  expect(() => loadConfig(bad)).toThrow(ConfigError);
  const ok = await writeConfig("enf-ok.yaml", "enforcement: enforce\n");
  expect(loadConfig(ok).enforcement).toBe("enforce");
  expect(validateConfig({}).enforcement).toBe("report-only");
});

test("fixLoop.enabled is boolean-only and defaults true", () => {
  expect(validateConfig({}).fixLoop.enabled).toBe(true);
  expect(validateConfig({ fixLoop: { enabled: false } }).fixLoop.enabled).toBe(false);
  expect(() => validateConfig({ fixLoop: { enabled: "yes" } })).toThrow(ConfigError);
});

test("fixLoop.mutationProbe is boolean-only and defaults off", () => {
  expect(validateConfig({}).fixLoop.mutationProbe).toBeUndefined();
  expect(validateConfig({ fixLoop: { mutationProbe: true } }).fixLoop.mutationProbe).toBe(true);
  expect(validateConfig({ fixLoop: { mutationProbe: false } }).fixLoop.mutationProbe).toBe(false);
  expect(() => validateConfig({ fixLoop: { mutationProbe: "yes" } })).toThrow(ConfigError);
});

test("task defaults are always present (autonomous runner bounds)", () => {
  expect(validateConfig({}).task).toEqual({
    maxTurns: 12,
    tokenBudget: 2_000_000,
    wallClockTimeoutMs: 3_600_000,
    stallLimit: 3,
    verify: true,
  });
});

test("task overrides merge with defaults; unknown keys rejected", async () => {
  const c = validateConfig({ task: { maxTurns: 5, verify: false } });
  expect(c.task.maxTurns).toBe(5);
  expect(c.task.verify).toBe(false);
  expect(c.task.tokenBudget).toBe(2_000_000); // default preserved
  expect(() => validateConfig({ task: { bogus: 1 } })).toThrow(ConfigError);
});

test("task.verify is boolean-only", () => {
  expect(() => validateConfig({ task: { verify: "yes" } })).toThrow(ConfigError);
});

test("task.maxTurns and task.stallLimit are integer-only", () => {
  expect(() => validateConfig({ task: { maxTurns: 2.5 } })).toThrow(ConfigError);
  expect(() => validateConfig({ task: { stallLimit: 1.5 } })).toThrow(ConfigError);
  expect(validateConfig({ task: { maxTurns: 4 } }).task.maxTurns).toBe(4);
});

test("task budget values are positive numbers", () => {
  expect(() => validateConfig({ task: { tokenBudget: 0 } })).toThrow(ConfigError);
  expect(() => validateConfig({ task: { tokenBudget: "big" } })).toThrow(ConfigError);
  expect(() => validateConfig({ task: { wallClockTimeoutMs: -1 } })).toThrow(ConfigError);
  expect(validateConfig({ task: { tokenBudget: 500_000 } }).task.tokenBudget).toBe(500_000);
});

test("task section loads from a YAML file end-to-end", async () => {
  const p = await writeConfig(
    "task.yaml",
    `task:
  maxTurns: 8
  tokenBudget: 1000000
  stallLimit: 2
  verify: false
`,
  );
  const c = loadConfig(p);
  expect(c.task).toEqual({
    maxTurns: 8,
    tokenBudget: 1_000_000,
    wallClockTimeoutMs: 3_600_000, // default preserved
    stallLimit: 2,
    verify: false,
  });
});

test("blanket shell allow rules are rejected; resource prefixes are not", () => {
  expect(() => validateConfig({ permissions: [{ action: "run_command", effect: "allow" }] })).toThrow(ConfigError);
  expect(() => validateConfig({ permissions: [{ action: "*", effect: "allow" }] })).toThrow(ConfigError);
  const scoped = validateConfig({
    permissions: [{ action: "run_command", resource: "cargo test", effect: "allow" }],
  });
  expect(scoped.permissions[0]?.resource).toBe("cargo test");
});

test("allow rules may not reference banned interpreters; deny rules may", () => {
  expect(() =>
    validateConfig({ permissions: [{ action: "run_command", resource: "bash -c", effect: "allow" }] }),
  ).toThrow(/banned interpreter/);
  expect(() => validateConfig({ permissions: [{ action: "*", resource: "node", effect: "allow" }] })).toThrow(
    /banned interpreter/,
  );
  // Deny rules referencing interpreters are valid hardening, not a bypass.
  const hardened = validateConfig({ permissions: [{ action: "run_command", resource: "node", effect: "deny" }] });
  expect(hardened.permissions[0]?.effect).toBe("deny");
});

test("parsePermissionRules: config context rejects any local marker — blanket grants need an interactive choice", () => {
  expect(() =>
    parsePermissionRules([{ action: "run_command", resource: "cargo", effect: "allow", local: true }], "t.yaml"),
  ).toThrow(/config rules cannot carry them/);
  expect(() =>
    parsePermissionRules([{ action: "run_command", resource: "x", effect: "allow", local: false }], "t.yaml"),
  ).toThrow(/must be true when present/);
});

test("parsePermissionRules localStore: the marker rule is the only blanket-shell grant that persists", () => {
  const marker = parsePermissionRules(
    [{ action: "run_command", effect: "allow", local: true }],
    "p.json",
    { localStore: true },
  );
  expect(marker).toEqual([{ action: "run_command", effect: "allow", local: true }]);
  // Marker-less blanket grants still throw here — with the interactive-choice hint.
  expect(() =>
    parsePermissionRules([{ action: "run_command", effect: "allow" }], "p.json", { localStore: true }),
  ).toThrow(/blanket shell grants/);
  expect(() =>
    parsePermissionRules([{ action: "run_command", effect: "allow" }], "p.json", { localStore: true }),
  ).toThrow(/must carry the local: true marker/);
  // The marker only belongs on a resourceless run_command allow rule.
  expect(() =>
    parsePermissionRules([{ action: "run_command", resource: "cargo", effect: "allow", local: true }], "p.json", {
      localStore: true,
    }),
  ).toThrow(/only valid on a resourceless run_command allow/);
  expect(() =>
    parsePermissionRules([{ action: "*", effect: "allow", local: true }], "p.json", { localStore: true }),
  ).toThrow(ConfigError);
  expect(() =>
    parsePermissionRules([{ action: "run_command", resource: "cargo", effect: "deny", local: true }], "p.json", {
      localStore: true,
    }),
  ).toThrow(ConfigError);
  // Banned wrapper resources throw in this context too.
  expect(() =>
    parsePermissionRules([{ action: "run_command", resource: "bash -c", effect: "allow" }], "p.json", { localStore: true }),
  ).toThrow(/banned interpreter/);
});

test("defaultProvider must reference a configured provider", async () => {
  const dangling = await writeConfig("dp-dangling.yaml", "defaultProvider: anthropic\nproviders: {}\n");
  expect(() => loadConfig(dangling)).toThrow(/not present in providers/);
  const ok = await writeConfig(
    "dp-ok.yaml",
    `providers:
  anthropic:
    apiKeyEnv: MY_KEY
defaultProvider: anthropic
`,
  );
  expect(loadConfig(ok).defaultProvider).toBe("anthropic");
  expect(loadConfig(ok).providers.anthropic?.apiKeyEnv).toBe("MY_KEY");
  expect(validateConfig({}).defaultProvider).toBeUndefined();
});

test("CONFIG_TEMPLATE validates and carries the M2 defaults", () => {
  const raw = Bun.YAML.parse(CONFIG_TEMPLATE) as Record<string, unknown>;
  const c = validateConfig(raw);
  expect(c.defaultProvider).toBe("anthropic");
  expect(c.defaultModel).toBe("claude-opus-5-5");
  expect(c.fixLoop.enabled).toBe(true);
  // A9: the template states the default explicitly — auto-fix is enforce-only.
  expect(c.enforcement).toBe("report-only");
  expect(c.providers.anthropic?.apiKeyEnv).toBe("ANTHROPIC_API_KEY");
});

test(".shepherd.example.yaml loads as a valid enforce-ready config", () => {
  const c = loadConfig(join(import.meta.dir, "..", ".shepherd.example.yaml"));
  expect(c.defaultProvider).toBe("anthropic");
  expect(c.defaultModel).toBe("claude-opus-5-5");
  expect(c.enforcement).toBe("report-only");
  expect(c.fixLoop.maxIterations).toBe(3);
});

test("dogfood .shepherd.yaml loads with the local Splash provider (chat surface; fix loop stays inactive via report-only)", () => {
  const c = loadConfig(join(import.meta.dir, "..", ".shepherd.yaml"));
  expect(c.defaultProvider).toBe("splash");
  expect(c.defaultModel).toBe("local/qwen4");
  expect(c.providers.splash).toEqual({ kind: "openai", baseUrl: "http://localhost:8001/v1", reasoningEffort: "medium" });
  expect(c.enforcement).toBe("report-only");
});

// ── M4: hooks, approvers, advanced-tests gate ───────────────────────────

test("hooks validated: preGate/postGate entries with command + optional timeoutMs", async () => {
  const p = await writeConfig(
    "hooks.yaml",
    `hooks:
  preGate:
    - command: "bun run checks:policy"
      timeoutMs: 5000
  postGate:
    - command: "bun run checks:annotate"
`,
  );
  const c = loadConfig(p);
  expect(c.hooks?.preGate).toEqual([{ command: "bun run checks:policy", timeoutMs: 5000 }]);
  expect(c.hooks?.postGate).toEqual([{ command: "bun run checks:annotate" }]);
  expect(validateConfig({}).hooks).toBeUndefined();
});

test("bare hooks key (YAML null) → ConfigError, consistent with sandbox/providers", async () => {
  const p = await writeConfig("hooks-null.yaml", "gates:\n  tests:\n    command: \"x\"\nhooks:\n");
  expect(() => loadConfig(p)).toThrow(/hooks.*expected a mapping/);
});

test("unknown hooks key → ConfigError (strict: typos must not disable policy checks)", () => {
  expect(() => validateConfig({ hooks: { preGate: [{ command: "x" }], prepost: [] } })).toThrow(ConfigError);
});

test("hook entry requires command; unknown entry keys rejected", () => {
  expect(() => validateConfig({ hooks: { preGate: [{ timeoutMs: 100 }] } })).toThrow(ConfigError);
  expect(() => validateConfig({ hooks: { preGate: [{ command: "x", timeout: 5 }] } })).toThrow(ConfigError);
});

test("hooks.preGate must be an array", () => {
  expect(() => validateConfig({ hooks: { preGate: "exit 2" } })).toThrow(/expected an array/);
});

test("hooks.preToolUse/postToolUse accepted and parsed (per-tool hook substrate)", async () => {
  const p = await writeConfig(
    "hooks-tool.yaml",
    `hooks:
  preToolUse:
    - command: "check-policy"
      timeoutMs: 5000
  postToolUse:
    - command: "annotate"
`,
  );
  const c = loadConfig(p);
  expect(c.hooks?.preToolUse).toEqual([{ command: "check-policy", timeoutMs: 5000 }]);
  expect(c.hooks?.postToolUse).toEqual([{ command: "annotate" }]);
  // Same entry validation as gate hooks: command required, strict keys, array shape.
  expect(() => validateConfig({ hooks: { preToolUse: [{ command: "x", timeout: 5 }] } })).toThrow(ConfigError);
  expect(() => validateConfig({ hooks: { postToolUse: "exit 2" } })).toThrow(/expected an array/);
});

test("approvers parsed as a string array, defaulting to empty", async () => {
  const p = await writeConfig("approvers.yaml", "approvers:\n  - alice\n  - bob\n");
  expect(loadConfig(p).approvers).toEqual(["alice", "bob"]);
  expect(validateConfig({}).approvers).toEqual([]);
  const bad = await writeConfig("approvers-bad.yaml", "approvers:\n  - 42\n");
  expect(() => loadConfig(bad)).toThrow(ConfigError);
});

test("advanced gate validated as a command stage", async () => {
  const p = await writeConfig("advanced.yaml", "gates:\n  advanced:\n    command: \"bun run test:fuzz\"\n    kinds: [\"fuzz\"]\n");
  const c = loadConfig(p);
  expect(c.gates.advanced?.command).toBe("bun run test:fuzz");
  expect(c.gates.advanced?.kinds).toEqual(["fuzz"]);
  // Same strictness as tests/lint/typecheck: command required, unknown sub-keys rejected.
  expect(() => validateConfig({ gates: { advanced: { command: "x", fuzzers: 2, kinds: ["fuzz"] } } })).toThrow(ConfigError);
  expect(() => validateConfig({ gates: { advanced: {} } })).toThrow(ConfigError);
});

test("A7: command gates reject no-op commands at validation (theater guard)", async () => {
  // `tests: "echo ok"` would formally satisfy the A4 floor while proving
  // nothing — every command gate refuses bare no-ops at load.
  for (const gate of ["tests", "lint", "typecheck", "build"] as const) {
    expect(() => validateConfig({ gates: { [gate]: { command: "echo ok" } } })).toThrow(/no-op command/);
    expect(() => validateConfig({ gates: { [gate]: { command: "true" } } })).toThrow(/no-op command/);
    expect(() => validateConfig({ gates: { [gate]: { command: "  :  " } } })).toThrow(/no-op command/);
  }
  expect(() => validateConfig({ gates: { advanced: { command: "printf done", kinds: ["fuzz"] } } })).toThrow(/no-op command/);
});

test("A7: shell-structured commands are NOT trivial (conservative direction)", async () => {
  const c = validateConfig({ gates: { tests: { command: "true && bun test" } } });
  expect(c.gates.tests?.command).toBe("true && bun test");
  const c2 = validateConfig({ gates: { lint: { command: "echo linting | bunx eslint ." } } });
  expect(c2.gates.lint?.command).toBe("echo linting | bunx eslint .");
});

test("A7: advanced kinds required, validated against the known set, no duplicates", async () => {
  expect(() => validateConfig({ gates: { advanced: { command: "bun run test:fuzz" } } })).toThrow(/kinds: required/);
  expect(() => validateConfig({ gates: { advanced: { command: "bun run test:fuzz", kinds: [] } } })).toThrow(/kinds: required/);
  expect(() => validateConfig({ gates: { advanced: { command: "bun run test:fuzz", kinds: ["unit"] } } })).toThrow(/not one of/);
  expect(() => validateConfig({ gates: { advanced: { command: "bun run test:fuzz", kinds: ["fuzz", "fuzz"] } } })).toThrow(/duplicate kind/);
  const c = validateConfig({ gates: { advanced: { command: "bun run test:adv", kinds: ["property", "mutation"] } } });
  expect(c.gates.advanced?.kinds).toEqual(["property", "mutation"]);
});

test("A7: security audit slot validated (known key, string value)", async () => {
  const c = validateConfig({ gates: { security: { enabled: true, audit: "bun audit" } } });
  expect(c.gates.security?.audit).toBe("bun audit");
  expect(() => validateConfig({ gates: { security: { enabled: true, audits: "bun audit" } } })).toThrow(ConfigError);
});

// ── M6: provider model/contextWindow + mcpServers ──────────────────────

test("provider entries carry model and contextWindow; contextWindow must be an integer", async () => {
  const p = await writeConfig(
    "provider-m6.yaml",
    `providers:
  omlx:
    kind: openai
    baseUrl: "http://localhost:8000/v1"
    model: "Qwen4-35B-A3B-oQ3e-mtp"
    contextWindow: 32768
`,
  );
  const c = loadConfig(p);
  expect(c.providers.omlx?.model).toBe("Qwen4-35B-A3B-oQ3e-mtp");
  expect(c.providers.omlx?.contextWindow).toBe(32768);
  expect(() =>
    validateConfig({ providers: { x: { kind: "openai", contextWindow: 32.5 } } }),
  ).toThrow(/integer token count/);
  expect(() => validateConfig({ providers: { x: { kind: "openai", model: 42 } } })).toThrow(ConfigError);
});

test("mcpServers parse fully: command required, args/env/timeoutMs/enabled optional", async () => {
  const p = await writeConfig(
    "mcp.yaml",
    `mcpServers:
  fetch:
    command: "uvx"
    args: ["mcp-server-fetch"]
    env:
      TOKEN: "abc"
    timeoutMs: 30000
    enabled: true
  disabled-one:
    command: "node"
    enabled: false
`,
  );
  const c = loadConfig(p);
  expect(c.mcpServers?.fetch).toEqual({
    command: "uvx",
    args: ["mcp-server-fetch"],
    env: { TOKEN: "abc" },
    timeoutMs: 30000,
    enabled: true,
  });
  expect(c.mcpServers?.["disabled-one"]).toEqual({ command: "node", enabled: false });
  // validateConfig path too (no file involved).
  const v = validateConfig({ mcpServers: { s: { command: "echo" } } });
  expect(v.mcpServers?.s).toEqual({ command: "echo" });
});

test("mcpServers validation rejects bad shapes loudly", () => {
  expect(() => validateConfig({ mcpServers: { "bad name": { command: "x" } } })).toThrow(/server name/);
  expect(() => validateConfig({ mcpServers: { s: {} } })).toThrow(ConfigError); // command required
  expect(() => validateConfig({ mcpServers: { s: { command: "x", args: "not-an-array" } } })).toThrow(/array of strings/);
  expect(() => validateConfig({ mcpServers: { s: { command: "x", args: [1, 2] } } })).toThrow(/array of strings/);
  expect(() => validateConfig({ mcpServers: { s: { command: "x", env: { K: 5 } } } })).toThrow(/expected a string/);
  expect(() => validateConfig({ mcpServers: { s: { command: "x", enabled: "yes" } } })).toThrow(/expected a boolean/);
  expect(() => validateConfig({ mcpServers: { s: { command: "x", unknownKey: 1 } } })).toThrow(ConfigError);
});

// ── D2: lspServers — stdio language servers for the lsp_diagnostics tool ──

test("lspServers parse fully: extensions required, args/env/languageId/timeoutMs/enabled optional", async () => {
  const p = await writeConfig(
    "lsp.yaml",
    `lspServers:
  ts:
    command: "typescript-language-server"
    args: ["--stdio"]
    env:
      LOG: "verbose"
    extensions: [".ts", ".tsx"]
    languageId: "typescript"
    timeoutMs: 30000
    enabled: true
  disabled-one:
    command: "node"
    extensions: [".js"]
    enabled: false
  minimal:
    command: "pyright"
    extensions: [".py"]
`,
  );
  const c = loadConfig(p);
  expect(c.lspServers?.ts).toEqual({
    command: "typescript-language-server",
    args: ["--stdio"],
    env: { LOG: "verbose" },
    extensions: [".ts", ".tsx"],
    languageId: "typescript",
    timeoutMs: 30000,
    enabled: true,
  });
  expect(c.lspServers?.["disabled-one"]).toEqual({ command: "node", extensions: [".js"], enabled: false });
  // Unset optional keys are ABSENT from the entry — not merely undefined values.
  const minimal = c.lspServers?.minimal;
  expect(minimal).toEqual({ command: "pyright", extensions: [".py"] });
  if (minimal !== undefined) {
    expect("args" in minimal).toBe(false);
    expect("env" in minimal).toBe(false);
    expect("languageId" in minimal).toBe(false);
    expect("timeoutMs" in minimal).toBe(false);
    expect("enabled" in minimal).toBe(false);
  }
  // validateConfig path too (no file involved).
  const v = validateConfig({ lspServers: { s: { command: "echo", extensions: [".txt"] } } });
  expect(v.lspServers?.s).toEqual({ command: "echo", extensions: [".txt"] });
});

test("lspServers validation rejects bad shapes loudly", () => {
  // server name must match [a-zA-Z0-9_-]+
  expect(() => validateConfig({ lspServers: { "bad name": { command: "x", extensions: [".ts"] } } })).toThrow(/server name/);
  expect(() => validateConfig({ lspServers: { "bad.name": { command: "x", extensions: [".ts"] } } })).toThrow(/server name/);
  // command required
  expect(() => validateConfig({ lspServers: { s: { extensions: [".ts"] } } })).toThrow(ConfigError);
  // extensions — required, non-empty, array of strings, dot-prefixed
  expect(() => validateConfig({ lspServers: { s: { command: "x" } } })).toThrow(/extensions/);
  expect(() => validateConfig({ lspServers: { s: { command: "x", extensions: [] } } })).toThrow(/extensions/);
  expect(() => validateConfig({ lspServers: { s: { command: "x", extensions: "ts" } } })).toThrow(/extensions/);
  expect(() => validateConfig({ lspServers: { s: { command: "x", extensions: [1] } } })).toThrow(/extensions/);
  expect(() => validateConfig({ lspServers: { s: { command: "x", extensions: ["ts"] } } })).toThrow(/dot-prefixed/);
  expect(() => validateConfig({ lspServers: { s: { command: "x", extensions: ["."] } } })).toThrow(/dot-prefixed/);
  // args — array of strings
  expect(() => validateConfig({ lspServers: { s: { command: "x", extensions: [".ts"], args: "not-an-array" } } })).toThrow(/array of strings/);
  expect(() => validateConfig({ lspServers: { s: { command: "x", extensions: [".ts"], args: [1, 2] } } })).toThrow(/array of strings/);
  // env — string mapping
  expect(() => validateConfig({ lspServers: { s: { command: "x", extensions: [".ts"], env: { K: 5 } } } })).toThrow(/expected a string/);
  // languageId — string
  expect(() => validateConfig({ lspServers: { s: { command: "x", extensions: [".ts"], languageId: 42 } } })).toThrow(/expected a string/);
  // timeoutMs — positive finite number
  expect(() => validateConfig({ lspServers: { s: { command: "x", extensions: [".ts"], timeoutMs: -5 } } })).toThrow(/expected a positive number/);
  expect(() => validateConfig({ lspServers: { s: { command: "x", extensions: [".ts"], timeoutMs: Infinity } } })).toThrow(/expected a positive number/);
  expect(() => validateConfig({ lspServers: { s: { command: "x", extensions: [".ts"], timeoutMs: "30000" } } })).toThrow(/expected a positive number/);
  // enabled — boolean
  expect(() => validateConfig({ lspServers: { s: { command: "x", extensions: [".ts"], enabled: "yes" } } })).toThrow(/expected a boolean/);
  // unknown key inside the entry (closed record)
  expect(() => validateConfig({ lspServers: { s: { command: "x", extensions: [".ts"], unknownKey: 1 } } })).toThrow(ConfigError);
  // lspServers itself must be a mapping
  expect(() => validateConfig({ lspServers: "nope" })).toThrow(ConfigError);
});

test("plugins validation parses a valid record", () => {
  const v = validateConfig({ plugins: { greet: { path: "./plugins/greet.ts" } } });
  expect(v.plugins?.greet).toEqual({ path: "./plugins/greet.ts" });
  // enabled false is preserved; an absent enabled is not set on the entry
  const v2 = validateConfig({
    plugins: { a: { path: "a.ts", enabled: false }, b: { path: "b.ts" } },
  });
  expect(v2.plugins?.a).toEqual({ path: "a.ts", enabled: false });
  const b = v2.plugins?.b;
  expect(b).toEqual({ path: "b.ts" });
  if (b !== undefined) expect("enabled" in b).toBe(false);
});

test("plugins validation rejects bad shapes loudly", () => {
  // plugin name must match [a-zA-Z0-9_-]+
  expect(() => validateConfig({ plugins: { "bad name": { path: "x" } } })).toThrow(/plugin name/);
  expect(() => validateConfig({ plugins: { "bad.name": { path: "x" } } })).toThrow(/plugin name/);
  // path required — non-empty string
  expect(() => validateConfig({ plugins: { g: {} } })).toThrow(ConfigError);
  expect(() => validateConfig({ plugins: { g: { path: "" } } })).toThrow(/non-empty string/);
  expect(() => validateConfig({ plugins: { g: { path: 42 } } })).toThrow(/non-empty string/);
  // enabled — boolean
  expect(() => validateConfig({ plugins: { g: { path: "x", enabled: "yes" } } })).toThrow(/expected a boolean/);
  // unknown key inside the entry (closed record)
  expect(() => validateConfig({ plugins: { g: { path: "x", unknownKey: 1 } } })).toThrow(ConfigError);
  // plugins itself must be a mapping
  expect(() => validateConfig({ plugins: "nope" })).toThrow(ConfigError);
});

// ── Config fallback chain: explicit --config → project .shepherd.yaml → ~/.shepherd.yaml ──

/** Redirect $HOME for one test — os.homedir() honors it on POSIX, so the
 * global-fallback path can be tested without touching the real home dir. */
async function withHome<T>(homeDir: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = process.env.HOME;
  process.env.HOME = homeDir;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.HOME;
    else process.env.HOME = prev;
  }
}

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

test("globalConfigPath resolves ~/.shepherd.yaml under $HOME", async () => {
  const homeDir = await makeTempDir("shepherd-home-");
  await withHome(homeDir, () => {
    expect(globalConfigPath()).toBe(join(homeDir, ".shepherd.yaml"));
  });
  await rm(homeDir, { recursive: true, force: true });
});

test("project config wins over the global fallback", async () => {
  const projectDir = await makeTempDir("shepherd-proj-");
  const homeDir = await makeTempDir("shepherd-home-");
  await writeFile(join(projectDir, ".shepherd.yaml"), `gates:\n  tests:\n    command: "project-tests"\n`);
  await writeFile(join(homeDir, ".shepherd.yaml"), `gates:\n  tests:\n    command: "global-tests"\n`);
  await withHome(homeDir, () => {
    expect(loadConfig(undefined, projectDir).gates.tests?.command).toBe("project-tests");
  });
  await rm(projectDir, { recursive: true, force: true });
  await rm(homeDir, { recursive: true, force: true });
});

test("no project config → global ~/.shepherd.yaml fallback is used", async () => {
  const projectDir = await makeTempDir("shepherd-proj-");
  const homeDir = await makeTempDir("shepherd-home-");
  await writeFile(join(homeDir, ".shepherd.yaml"), `gates:\n  tests:\n    command: "global-tests"\n`);
  await withHome(homeDir, () => {
    expect(loadConfig(undefined, projectDir).gates.tests?.command).toBe("global-tests");
  });
  await rm(projectDir, { recursive: true, force: true });
  await rm(homeDir, { recursive: true, force: true });
});

test("explicit --config wins over both — and a missing explicit path never silently falls back", async () => {
  const projectDir = await makeTempDir("shepherd-proj-");
  const homeDir = await makeTempDir("shepherd-home-");
  const custom = join(projectDir, "custom.yaml");
  await writeFile(custom, `gates:\n  tests:\n    command: "custom-tests"\n`);
  await writeFile(join(homeDir, ".shepherd.yaml"), `gates:\n  tests:\n    command: "global-tests"\n`);
  await withHome(homeDir, () => {
    expect(loadConfig(custom, projectDir).gates.tests?.command).toBe("custom-tests");
    expect(() => loadConfig(join(projectDir, "nope.yaml"), projectDir)).toThrow(/config not found/);
  });
  await rm(projectDir, { recursive: true, force: true });
  await rm(homeDir, { recursive: true, force: true });
});

test("neither project nor global config → ConfigError pointing at both fixes", async () => {
  const projectDir = await makeTempDir("shepherd-proj-");
  const homeDir = await makeTempDir("shepherd-home-");
  await withHome(homeDir, () => {
    expect(() => loadConfig(undefined, projectDir)).toThrow(/config not found/);
    expect(() => loadConfig(undefined, projectDir)).toThrow(/shepherd init --global/);
  });
  await rm(projectDir, { recursive: true, force: true });
  await rm(homeDir, { recursive: true, force: true });
});
// ── Docs-driven development (R5): docs config section ───────────────────

const MINIMAL_GATES = `gates:\n  tests:\n    command: "exit 0"\n`;

test("docs defaults: enforcement ON, .shepherd/docs, all three kinds required", async () => {
  const p = await writeConfig("docs-defaults.yaml", MINIMAL_GATES);
  const c = loadConfig(p);
  expect(c.docs).toEqual({ enabled: true, dir: ".shepherd/docs", require: ["PRD", "DESIGN", "PLAN"] });
});

test("docs section parses: enabled false, custom dir, require subset", async () => {
  const p = await writeConfig(
    "docs-custom.yaml",
    `${MINIMAL_GATES}docs:\n  enabled: false\n  dir: "docs/design"\n  require: ["PRD", "PLAN"]\n`,
  );
  const c = loadConfig(p);
  expect(c.docs).toEqual({ enabled: false, dir: "docs/design", require: ["PRD", "PLAN"] });
});

test("docs.enabled non-boolean → ConfigError", async () => {
  const p = await writeConfig("docs-enabled.yaml", `${MINIMAL_GATES}docs:\n  enabled: "yes"\n`);
  expect(() => loadConfig(p)).toThrow(/docs\.enabled: expected a boolean/);
});

test("docs.dir absolute path → ConfigError (docset is resolved against the cwd)", async () => {
  const p = await writeConfig("docs-abs.yaml", `${MINIMAL_GATES}docs:\n  dir: "/etc/passwd.d"\n`);
  expect(() => loadConfig(p)).toThrow(/must be a repo-relative path/);
});

test("docs.dir with a '..' segment → ConfigError (an escaping dir would point enforcement elsewhere)", async () => {
  const p = await writeConfig("docs-dotdot.yaml", `${MINIMAL_GATES}docs:\n  dir: "../elsewhere"\n`);
  expect(() => loadConfig(p)).toThrow(/must not contain "\.\." segments/);
});

test("docs.dir empty → ConfigError", async () => {
  const p = await writeConfig("docs-empty.yaml", `${MINIMAL_GATES}docs:\n  dir: ""\n`);
  expect(() => loadConfig(p)).toThrow(/docs\.dir: expected a non-empty string/);
});

test("docs.require empty array → ConfigError (checking nothing would be a silent pass)", async () => {
  const p = await writeConfig("docs-require-empty.yaml", `${MINIMAL_GATES}docs:\n  require: []\n`);
  expect(() => loadConfig(p)).toThrow(/docs\.require: expected a non-empty array/);
});

test("docs.require unknown kind → ConfigError (closed set: typos fail loudly, never weaken enforcement)", async () => {
  const p = await writeConfig("docs-require-bad.yaml", `${MINIMAL_GATES}docs:\n  require: ["PRD", "README"]\n`);
  expect(() => loadConfig(p)).toThrow(/docs\.require: "README" is not one of PRD, DESIGN, PLAN/);
});

test("docs.require duplicate kind → ConfigError", async () => {
  const p = await writeConfig("docs-require-dup.yaml", `${MINIMAL_GATES}docs:\n  require: ["PRD", "PRD"]\n`);
  expect(() => loadConfig(p)).toThrow(/docs\.require: duplicate kind "PRD"/);
});

test("docs.require non-array → ConfigError", async () => {
  const p = await writeConfig("docs-require-scalar.yaml", `${MINIMAL_GATES}docs:\n  require: "PRD"\n`);
  expect(() => loadConfig(p)).toThrow(/docs\.require: expected a non-empty array/);
});

// ── TDD config (spec tdd-mode) ──────────────────────────────────────────

test("tdd section parses: enabled true", async () => {
  const p = await writeConfig("tdd-enabled.yaml", `${MINIMAL_GATES}tdd:\n  enabled: true\n`);
  const c = loadConfig(p);
  expect(c.tdd).toEqual({ enabled: true });
});

test("tdd section parses: enabled false", async () => {
  const p = await writeConfig("tdd-disabled.yaml", `${MINIMAL_GATES}tdd:\n  enabled: false\n`);
  const c = loadConfig(p);
  expect(c.tdd).toEqual({ enabled: false });
});

test("tdd.enabled non-boolean → ConfigError", async () => {
  const p = await writeConfig("tdd-enabled-bad.yaml", `${MINIMAL_GATES}tdd:\n  enabled: "yes"\n`);
  expect(() => loadConfig(p)).toThrow(/tdd\.enabled: expected a boolean/);
});

test("tdd with unknown key → ConfigError (strict config: typos must not silently disable)", async () => {
  const p = await writeConfig("tdd-unknown.yaml", `${MINIMAL_GATES}tdd:\n  enabled: true\n  bogus: "value"\n`);
  expect(() => loadConfig(p)).toThrow(/tdd: unknown key "bogus"/);
});

test("unknown docs key → ConfigError (strict: typos must not silently disable enforcement)", async () => {
  const p = await writeConfig("docs-typo.yaml", `${MINIMAL_GATES}docs:\n  enbled: true\n`);
  expect(() => loadConfig(p)).toThrow(/docs: unknown key "enbled"/);
});

// ── Property-based test generation (propertyGeneration config) ──────────

test("propertyGeneration shape validated: enabled-only leaves maxProperties unset", () => {
  const on = validateConfig({ gates: { propertyGeneration: { enabled: true } } });
  expect(on.gates.propertyGeneration?.enabled).toBe(true);
  expect(on.gates.propertyGeneration?.maxProperties).toBeUndefined();
  const capped = validateConfig({ gates: { propertyGeneration: { enabled: false, maxProperties: 5 } } });
  expect(capped.gates.propertyGeneration?.enabled).toBe(false);
  expect(capped.gates.propertyGeneration?.maxProperties).toBe(5);
});

test("propertyGeneration.enabled must be boolean", () => {
  expect(() => validateConfig({ gates: { propertyGeneration: { enabled: "yes" } } })).toThrow(
    /propertyGeneration\.enabled: expected a boolean/,
  );
});

test("propertyGeneration.maxProperties must be a positive integer", () => {
  expect(() => validateConfig({ gates: { propertyGeneration: { enabled: true, maxProperties: 0 } } })).toThrow(
    /propertyGeneration\.maxProperties: expected a positive integer/,
  );
  expect(() => validateConfig({ gates: { propertyGeneration: { enabled: true, maxProperties: 2.5 } } })).toThrow(
    /propertyGeneration\.maxProperties: expected a positive integer/,
  );
  expect(() => validateConfig({ gates: { propertyGeneration: { enabled: true, maxProperties: "5" } } })).toThrow(
    /propertyGeneration\.maxProperties: expected a positive integer/,
  );
});

test("unknown propertyGeneration key → ConfigError (strict: typos must not silently weaken the gate)", () => {
  expect(() => validateConfig({ gates: { propertyGeneration: { enabled: true, cap: 5 } } })).toThrow(
    /propertyGeneration: unknown key "cap"/,
  );
});
