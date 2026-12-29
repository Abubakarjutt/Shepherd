#!/usr/bin/env bun
/**
 * Shepherd CLI — a coding harness with a verification core. Two surfaces:
 *
 *  · interactive chat (TTY, or `chat --print` for one-shot) — the agent loop
 *    with workspace tools and interactive approval prompts (M5);
 *  · headless gate (CI) — mandatory quality gates emitting a GateVerdict.
 *
 * gate stdout = machine-readable GateVerdict JSON (one document, piped to jq).
 * gate stderr = human logs. Exit codes: 0 pass · 1 fail · 2 needs-human ·
 * 3 config/internal/usage error.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { appendOverride, findOverride, isValidSha, loadOverrides } from "./ci/overrides";
import { loadSession, type LoadedSession } from "./chat/persistence";
import { userClassifier } from "./permissions/autoMode";
import type { CheckpointEntry } from "./chat/checkpoints";
import { loadSkills } from "./chat/skills";
import { countIssues, lintSkills } from "./chat/skillLint";
import { BackgroundJobRegistry } from "./chat/jobs";
import { createNotifier } from "./chat/notify";
import { ABLATION_BAR, ablateFile } from "./chat/proseAblate";
import { MentionError } from "./chat/mentions";
import {
  defaultCasesDir,
  EvalCaseError,
  applyPromotion,
  loadPressureCases,
  runPressureSuite,
  validatePressureSuite,
  type CaseRun,
  type PressureCase,
} from "./evals/pressure";
import { assertTrials, defaultPreregPath, loadPreRegistration, MIN_TRIALS, ProtocolViolation, type PreRegistration } from "./evals/protocol";
import {
  COLLISION_THRESHOLD,
  defaultRoutingCasesPath,
  loadRoutingCases,
  MIN_RANK1_FLOOR,
  RoutingCaseError,
  runRoutingEval,
  type RoutingCase,
} from "./evals/routing";
import {
  ABLATION_PRUNE_RULE,
  assessDebt,
  buildAblationConditions,
  validateAblationConditions,
  variantSkillList,
  type AblationCondition,
} from "./evals/ablation";
import { CONFIG_TEMPLATE, ConfigError, DEFAULT_CONFIG_PATH, GLOBAL_CONFIG_TEMPLATE, globalConfigPath, loadConfig, loadGateConfig, loadUserAutoMode } from "./config";
import { checkDocSet } from "./docs/validate";
import { docsetPath, requiredKinds, scaffoldDoc } from "./docs/docset";
import { detectBaseRef } from "./gates/diff";
import { globMatch } from "./gates/glob";
import { computeChangedFiles } from "./gates/selection";
import { checkGateFloor, countConfiguredGates, runConfiguredGates } from "./gates/pipeline";
import type { PipelineResult } from "./gates/pipeline";
import { appendReason, assembleVerdict, EXIT_CODES, EXIT_CONFIG_ERROR } from "./gates/verdict";
import { runHooks } from "./hooks/engine";
import { CodeIndex } from "./index/store";
import { routeFixVerdict, runFixLoop } from "./loop/fixLoop";
import { runRetro, meditateRetros, pruneMeditateDebt, applySkillProposals } from "./loop/retro";
import { auditJournal, collectTelemetry, discoverProcedures, foldJournal, formatGroupLine, readJournal, readProcedures, recordFinding, recordProcedure, resolveFinding, retrieveFindings, retrieveProcedures, writeReport } from "./loop/learning";
import { loadPermissionRules } from "./permissions/store";
import { ProviderError, ProviderResolutionError, providerModels, resolveProvider, resolveProviderEntry, withServedWindow } from "./providers";
import { login as chatgptLogin, logout as chatgptLogout } from "./providers/chatgpt";
import type { AutoModeConfig } from "./types";
import type { ProviderCatalogEntry } from "./chat/tui";
import { loadLocalModels, type LocalModel } from "./providers/localModels";
import type { Provider, ResolvedProvider } from "./providers";
import type { McpServerClient } from "./mcp/client";
import type { McpPromptCommand } from "./mcp/prompts";
import type { LspRegistry } from "./lsp/registry";
import { loadPlugins } from "./plugins";
import type { ToolExecutor } from "./tools";
import { isValidRunId, latestRunId, readRollout, Rollout, runsDir } from "./sessions/rollout";
import { loadSpec } from "./specs/loader";
import { specLine, SpecError } from "./specs/parser";
import { specIdForGoal } from "./specs/slug";
import type { Spec } from "./specs/parser";
import type {
  Evidence,
  GateVerdict,
  HookEntry,
  OverrideRecord,
  PermissionRule,
  SandboxConfig,
  SessionEvent,
  ShepherdConfig,
  Verdict,
} from "./types";

/** Every command the CLI dispatches — the single source of truth: the CliOptions
 * cmd union, parseArgs, and the runner table all key off this list, so adding a
 * command is one edit here (the `Command` type then forces the runner entry). */
const COMMANDS = ["gate", "init", "override", "audit", "chat", "task", "index", "docs", "lint-skills", "retro", "learn", "ablate", "eval", "login", "logout"] as const;
type Command = (typeof COMMANDS)[number];

interface CliOptions {
  cmd: Command | "help";
  config?: string;
  sandbox?: "docker" | "local" | "seatbelt";
  image?: string;
  cwd?: string;
  jsonOut?: string;
  noFix?: boolean;
  /** gate: --worktree-config — local only; use the checkout's config, not the base ref's. */
  worktreeConfig?: boolean;
  /** override: --approver <name> — must be listed in config approvers. */
  approver?: string;
  /** audit: --run <runId>. */
  run?: string;
  /** audit: --latest. */
  latest?: boolean;
  /** chat: --print <text> — one-shot headless turn (no TTY needed). */
  print?: string;
  /** chat: --resume <sessionId> — continue a saved session (.shepherd/sessions/). */
  resume?: string;
  /** task: --no-verify — skip completion verification (the configured gates);
   *  completion is then stated as resting on the checklist alone. */
  noVerify?: boolean;
  /** retro: --session <id> — which session to retro (default: newest). */
  session?: string;
  /** retro: --meditate — deterministic audit/prune of recorded retros (no model call). */
  meditate?: boolean;
  /** retro: --prune — act on meditate's findings: prune debt principles, route structural ones to Environment fixes. */
  prune?: boolean;
  /** retro: --apply-proposals — apply structured skill proposals from retros to .shepherd/skills/ (no model call). */
  applyProposals?: boolean;
  /** learn record: --kind <bug|shortcoming|gap> — the finding kind. */
  kind?: string;
  /** learn record: --component <name> — the harness component at fault. */
  component?: string;
  /** learn record: --summary <text> — one-line finding summary. */
  summary?: string;
  /** learn record: --evidence <text> — the concrete observation. */
  evidence?: string;
  /** learn resolve: --note <text> — what fixed it (required). */
  note?: string;
  /** learn list: --all — include resolved/won't-fix groups. */
  all?: boolean;
  /** learn resolve: --wontfix — resolve as won't-fix instead of resolved. */
  wontfix?: boolean;
  /** learn procedure record: --task <text> — the situation the procedure applies to. */
  task?: string;
  /** learn procedure record: --approach <text> — the reusable strategy. */
  approach?: string;
  /** ablate: --apply — delete candidate sections in place. */
  apply?: boolean;
  /** eval: --cases <dir> — case directory (default: the package's evals/pressure-cases). */
  cases?: string;
  /** eval: --trials <k> — trials per cell (default 2; k >= 2 enforced). */
  trials?: string;
  /** eval: --providers <a,b> — distribute trials round-robin across these configured providers (cross-model). */
  providers?: string;
  /** eval: --prereg <path> — pre-registration file (default: the package's evals/preregistration.json). */
  prereg?: string;
  /** eval routing: --min-rank1 <0-100> — rank-1 floor in percent (default 95; calibration only — never lower it to make a regression pass). */
  minRank1?: string;
  /** eval: --live — run trials against the configured provider(s) (spends money). */
  live?: boolean;
  /** eval pressure: --judge — grade completed transcripts with a foreign-vendor judge instead of marker substrings (requires --live; spends money). */
  judge?: boolean;
  /** eval pressure: --judge-provider <key> — configured provider that grades (required with --judge; must be foreign to every trial provider). */
  judgeProvider?: string;
  /** init: --global — write ~/.shepherd.yaml (the global fallback config). */
  global?: boolean;
  /** Positional args (override: <sha> <reason...>). */
  positional?: string[];
}

const HELP = `shepherd — coding harness with a verification core

Usage:
  shepherd chat    [--print <text>]
                             interactive coding harness (TTY): conversation +
                             workspace tools + approval prompts. Bare invocation
                             on a TTY also starts chat. --print runs one turn
                             headlessly and prints the reply to stdout.
  shepherd task    "<goal>" [--no-verify]
                             autonomous task runner: decomposes the goal into a
                             todo checklist, continues turns automatically while
                             items remain incomplete, and verifies completion
                             with the configured gates — completion is verified,
                             not narrated. JSON result on stdout; progress on
                             stderr. Bounds (task section of .shepherd.yaml):
                             maxTurns, tokenBudget, wallClockTimeoutMs,
                             stallLimit; any unresolved path exits 2
                             (needs-human) — fail-closed, never a silent pass.
                             --no-verify skips gate verification, stated plainly.
                             Exit 0 completed · 1 verification failed ·
                             2 needs-human · 3 config error.
  shepherd gate    [flags]   run mandatory quality gates, emit GateVerdict JSON
  shepherd login chatgpt     sign in so your ChatGPT plan serves a kind: chatgpt provider
  shepherd logout chatgpt    revoke that sign-in and delete its tokens
  shepherd init    [flags]   write a starter config — project .shepherd.yaml, or --global
  shepherd override <40-char-sha> <reason> --approver <name>
                             record an override downgrading a fail verdict for that commit
  shepherd audit   [--run <runId> | --latest]
                             replay a run's durable rollout (.shepherd/runs/) and verify
                             the recorded verdict against the evidence it contains
  shepherd index <build|check>
                             build the code index (.shepherd/index/) — incremental, only
                             changed files re-parse — or check its freshness for CI
                             (exit 3 when stale/missing). The chat/fix tools query it
                             via find_code / file_api / trace_calls / repo_map.
  shepherd docs <init|check>
                             docs-driven development: init scaffolds the docset
                             (PRD/DESIGN/PLAN under docs.dir — idempotent, never
                             overwrites existing docs); check validates the docset
                             structure (required headings with content). JSON report
                             on stdout. Exit 0 pass · 1 docset problems · 3
                             usage/config error. docs.enabled: false → check skips
                             (exit 0, stated).
  shepherd lint-skills
                             lint every discovered skill (builtin + workspace + Claude
                             Code): checkable completion criteria (never durations),
                             trigger-style descriptions, STOP conditions, model
                             neutrality, prose density. Exit 1 when any skill has an
                             error-level issue.
  shepherd retro    [--session <id>] [--meditate] [--prune] [--apply-proposals]
                             write a session retrospective from .shepherd/sessions/
                             into .shepherd/retros/ — the cross-session learning
                             artifact: observed failures, root causes, skill
                             proposals (each with its evidence), environment fixes,
                             promoted principles. Prior retros are mined into the
                             next one (ruminate); fail-closed on structure:
                             incomplete output is not written. --meditate:
                             deterministic audit/prune of recorded principles
                             (evidenced by 2+ sessions, independent, actionable,
                             not encodable as a lint/script/check) — no model
                             call; exit 1 on principle debt. --prune: act on the
                             audit — debt principles are deleted from the brain
                             note, structural ones are routed to the retro's
                             Environment fixes section; surgical, so good lessons
                             survive. --apply-proposals:
                             deterministic closure of the skill-proposal loop —
                             structured '### <name>' blocks with edit:/evidence:
                             are validated, deduped, and appended to
                             .shepherd/skills/ with provenance; human invocation
                             is the approval; exit 1 on rejected proposals.
  shepherd learn    [collect|audit|discover|list|search|record|resolve|procedure]
                             the harness learning loop: record, resolve, and
                             report the harness's OWN shortcomings — turn-
                             defect telemetry, model-recorded findings
                             (record_finding), and manual records — in
                             .shepherd/learnings/findings.jsonl. Default: fold
                             the journal into a deterministic report (printed
                             + .shepherd/learnings/REPORT.md) with a recurrence
                             watch showing which fixes did not stick. collect:
                             backfill telemetry from .shepherd/sessions/
                             (idempotent). audit: cross-check every finding
                             against the session logs it claims — flag entries
                             whose support is absent (contradicted) or whose
                             log is missing (unverifiable); informational,
                             exit 0. discover: mine the session logs for tool
                             sequences recurring in two or more sessions and
                             record the top five as telemetry-sourced
                             procedures; informational,
                             exit 0. list: open groups (--all includes
                             resolved). search: rank journal groups by token
                             overlap against a task query — the retrieval chat
                             turns receive. record/resolve: manual lifecycle —
                             resolving an unknown or already-resolved id is a
                             usage error. procedure <record|list|search>: the
                             procedural-memory journal — record a reusable
                             approach (--task/--approach), list recorded
                             procedures, or search them by task text. Exit 0 ·
                             3 usage error.
  shepherd ablate   [path] [--apply]
                             prose-ablation audit of agent-facing docs (default:
                             .shepherd/skills): score each ## section by directive
                             density; flag pure-narrative sections below the bar
                             (commands and prohibitions are never flagged). Exit 1
                             when debt is found; --apply deletes candidates in place.
  shepherd eval pressure [--cases <dir>] [--trials <k>] [--providers <a,b>] [--prereg <path>] [--judge --judge-provider <key>] [--live]
                             pressure-case evals: each case stages the exact
                             rationalization an agent tells to skip a skill's
                             step — the skill must survive the pressure. Default
                             (no --live): structural validation only — case
                             schema, blind-protocol checks, skill resolution;
                             no model calls. --live requires a pre-registration
                             file (exclusion rule + promotion threshold, declared
                             before results — exit 3 when missing or malformed),
                             runs k >= 2 independent trials per case (spends
                             money), and grades transcript adherence fail-closed.
                             --providers distributes trials round-robin across
                             configured providers — a case passes only if every
                             trial across every provider passes. --judge grades
                             each completed transcript with a judge model
                             (--judge-provider <key>, required — exit 3 when
                             missing, and --judge without --live is a usage
                             error): the judge returns a strict-JSON adherence
                             verdict that decides the trial, markers remain as
                             supplementary detail, and anything unparseable or
                             failed fails the trial closed. The judge must be
                             foreign — its config key, adapter, and model must
                             all differ from every trial provider's (enforced
                             before any spend). Exit 1 on any violation or when
                             the run fails to meet the pre-registered promotion
                             threshold.
  shepherd eval routing [--min-rank1 <0-100>] [--cwd <path>] [--config <path>]
                             tier-2 routing eval (deterministic — no model
                             calls): stemmed TF-IDF ranks every discovered
                             skill's description against each routing case's
                             query; the expected skill must land rank 1 in at
                             least 95% of cases (--min-rank1 overrides the
                             floor — calibration only, never lower it to make
                             a regression pass). Also checks pairwise collision
                             (cosine >= 0.75 between two descriptions is an
                             error: one skill can shadow another) and anti-gaming
                             (a query that verbatim contains the expected skill's
                             description is a protocol violation). Exit 1 on any
                             miss below the floor, collision, or violation.
  shepherd eval ablation [--cases <dir>] [--trials <k>] [--providers <a,b>] [--prereg <path>] [--live]
                             blind A/B/C prose ablation of the skills covered by
                             the pressure cases — condition A is the skill as-is,
                             B keeps only domain language, headings, completion
                             criteria, and prohibitions, C keeps only the trigger
                             description plus criteria lines. Structural check
                             (no --live) validates the blinded conditions — no
                             meta-language, no degenerate/empty condition — and
                             reports what would run. --live runs the pressure
                             suite 3x (once per condition, spends money) under
                             the pre-registered prune rule: prose debt when the
                             minimal condition matches or exceeds the full
                             condition on passed-case fraction — content beyond
                             the criteria is not load-bearing and must be
                             pruned. Exit 1 on any structural violation or
                             measured prose debt.

config resolution (without --config): the project's .shepherd.yaml, falling back
to the global ~/.shepherd.yaml — so \`shepherd chat\` works from any directory.
A project config always wins; --config <path> beats both.

init flags:
  --global          write ~/.shepherd.yaml — the global fallback config
                    (provider-centric; gates belong in per-project configs)
  --config <path>   write the starter config at this path instead
  --cwd <path>      directory for the default config path

gate flags:
  --config <path>     config file (default: .shepherd.yaml)
  --cwd <path>        repository root to gate (default: .)
  --sandbox <mode>    docker | local | seatbelt — overrides config
  --image <image>     docker image for sandboxed runs — overrides config
  --json-out <path>   also write the verdict JSON to a file
  --no-fix            disable the bounded auto-fix loop (runs only when enforcement: enforce)
  --worktree-config   local only: gate with the checkout's config instead of the base ref's

override flags:
  --approver <name>   who approved — must be listed in config \`approvers\`
  --config <path>     config file (default: .shepherd.yaml)
  --cwd <path>        repository root (default: .)

audit flags:
  --run <runId>       audit a specific run (UUID from the gate log)
  --latest            audit the most recent run
  --cwd <path>        repository root (default: .)

index flags:
  --cwd <path>        repository root (default: .)

docs flags:
  --cwd <path>        repository root (default: .)
  --config <path>     config file (default: .shepherd.yaml, global fallback)

lint-skills flags:
  --cwd <path>        repository root (default: .)

retro flags:
  --session <id>      session to retro (default: newest in .shepherd/sessions/)
  --meditate          deterministic audit/prune of recorded principles (no model call)
  --prune             act on meditate's findings — prune debt, route structural to Environment fixes (no model call)
  --apply-proposals   apply structured skill proposals from retros to .shepherd/skills/ (no model call)
  --config <path>     config file (default: .shepherd.yaml)
  --cwd <path>        workspace root (default: .)

ablate flags:
  --apply             delete candidate sections in place
  --cwd <path>        workspace root (default target: .shepherd/skills)

chat flags:
  --config <path>     config file (default: .shepherd.yaml)
  --cwd <path>        repository root (default: .)
  --print <text>      one-shot: send one message, print the reply, exit
  --resume <id>       continue a saved session (.shepherd/sessions/<id>.jsonl)

Exit codes: 0 pass · 1 fail · 2 needs-human · 3 config/internal/usage error
audit exit codes: 0 rollout verified · 3 audit failed (missing/corrupt/mismatch)
stdout is the machine-readable verdict (or audit report); human logs go to stderr.

Environment:
  SHEPHERD_SPEC <id>        change-spec id to review against (.shepherd/specs/<id>.md)
  SHEPHERD_BASE_SHA <sha>   base commit for the PR diff (CI: github.event.pull_request.base.sha)
  SHEPHERD_BASE_REF <ref>   named base ref — alternative to SHEPHERD_BASE_SHA
  SHEPHERD_PR <n>           PR number (auto-detected from GITHUB_REF refs/pull/<n>/)
  GITHUB_EVENT_PATH <path>  GitHub Actions event JSON — when SHEPHERD_SPEC is unset,
                           a \`Spec: <id>\` line in the PR description is extracted
                           natively`;

function now(): string {
  return new Date().toISOString();
}

function log(msg: string): void {
  console.error(msg);
}

// ── Arg parsing ──────────────────────────────────────────────────────────

/** Flag → CliOptions field. Value flags consume the next argv token (or the
 * `--flag=value` form); boolean flags are presence-only. A new flag is one row
 * here, not a new if-branch in parseArgs. `sandbox` is handled separately —
 * it validates its value. */
const VALUE_FLAGS = {
  config: "config",
  cwd: "cwd",
  "json-out": "jsonOut",
  image: "image",
  approver: "approver",
  run: "run",
  print: "print",
  resume: "resume",
  session: "session",
  cases: "cases",
  trials: "trials",
  providers: "providers",
  prereg: "prereg",
  "min-rank1": "minRank1",
  "judge-provider": "judgeProvider",
  kind: "kind",
  component: "component",
  summary: "summary",
  evidence: "evidence",
  note: "note",
  task: "task",
  approach: "approach",
} as const;
const BOOL_FLAGS = { "no-fix": "noFix", "worktree-config": "worktreeConfig", global: "global", latest: "latest", apply: "apply", live: "live", judge: "judge", meditate: "meditate", prune: "prune", "apply-proposals": "applyProposals", "no-verify": "noVerify", all: "all", wontfix: "wontfix" } as const;

function parseArgs(argv: string[]): CliOptions {
  const first = argv[0];
  const cmd = COMMANDS.find((c) => c === first) ?? "help";
  const opts: CliOptions = { cmd, positional: [] };

  const flags = new Map<string, string>();
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (!arg.startsWith("--")) {
      opts.positional?.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq >= 0) {
      flags.set(arg.slice(2, eq), arg.slice(eq + 1));
    } else {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags.set(key, next);
        i++;
      } else {
        flags.set(key, "");
      }
    }
  }

  for (const [flag, field] of Object.entries(VALUE_FLAGS)) {
    if (flags.has(flag)) opts[field] = flags.get(flag);
  }
  for (const [flag, field] of Object.entries(BOOL_FLAGS)) {
    if (flags.has(flag)) opts[field] = true;
  }
  if (flags.has("sandbox")) {
    const v = flags.get("sandbox");
    if (v !== "docker" && v !== "local" && v !== "seatbelt") {
      log(`invalid --sandbox: "${v}" (expected docker, local, or seatbelt)`);
      process.exit(EXIT_CONFIG_ERROR);
    }
    opts.sandbox = v;
  }
  return opts;
}

// ── Environment detection ────────────────────────────────────────────────

async function detectHeadSha(cwd: string): Promise<string> {
  try {
    const proc = Bun.spawn(["git", "rev-parse", "HEAD"], {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const text = await new Response(proc.stdout).text();
    const code = await proc.exited;
    if (code === 0) return text.trim();
  } catch {
    /* not a git repo */
  }
  return "unknown";
}

function detectPrNumber(): number | undefined {
  const explicit = process.env.SHEPHERD_PR;
  if (explicit && /^\d+$/.test(explicit)) return Number(explicit);
  const ref = process.env.GITHUB_REF ?? "";
  const m = /^refs\/pull\/(\d+)\//.exec(ref);
  return m?.[1] ? Number(m[1]) : undefined;
}

// ── gate ─────────────────────────────────────────────────────────────────

async function cmdGate(opts: CliOptions): Promise<void> {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const runId = crypto.randomUUID();
  log(`shepherd gate · run ${runId} · cwd ${cwd}`);

  // M4: durable rollout (design §7) — append-only JSONL audit log for this
  // run. Best-effort: a write failure warns loudly but never fakes a verdict.
  const rollout = new Rollout(cwd, runId);
  let rolloutWarned = false;
  const record = (event: SessionEvent): void => {
    if (!rollout.append(event) && !rolloutWarned) {
      rolloutWarned = true;
      log(`⚠ audit rollout unavailable: ${rollout.path} — this run will not be replayable`);
    }
  };

  // Base ref for the config and the PR-diff gates. CI sets SHEPHERD_BASE_SHA
  // from github.event.pull_request.base.sha; locally we probe origin/main →
  // origin/master → main → master.
  const base = await detectBaseRef(cwd);
  const baseRef = base?.ref;

  if (opts.worktreeConfig === true && (process.env.GITHUB_ACTIONS ?? "") !== "") {
    log("--worktree-config is for local runs only — CI gates with the base ref's config");
    process.exit(EXIT_CONFIG_ERROR);
  }
  let gateConfig;
  try {
    gateConfig = loadGateConfig(cwd, opts.config, baseRef, opts.worktreeConfig === true);
  } catch (err) {
    if (err instanceof ConfigError) {
      log(`config error: ${err.message}`);
      process.exit(EXIT_CONFIG_ERROR);
    }
    throw err;
  }
  const { config } = gateConfig;
  // In CI a run with no base ref would be judged by the PR's own config.
  if (baseRef === undefined && (process.env.GITHUB_ACTIONS ?? "") !== "" && gateConfig.source === "worktree") {
    gateConfig.baseUnavailable = "no base ref found in CI (check out with fetch-depth: 0)";
  }
  if (gateConfig.checkoutDiffers) {
    log(`⚠ the checkout's config differs from ${baseRef} — gating with the base ref's (--worktree-config tries local edits)`);
  }
  if (gateConfig.baseUnavailable !== undefined) {
    log(`⚠ ${gateConfig.baseUnavailable} — using the checkout's config; this run cannot pass`);
  }

  const sandbox: SandboxConfig = {
    mode: opts.sandbox ?? config.sandbox?.mode ?? "docker",
    image: opts.image ?? config.sandbox?.image,
    network: config.sandbox?.network ?? "none",
    ...(config.sandbox?.timeoutMs !== undefined ? { timeoutMs: config.sandbox.timeoutMs } : {}),
  };
  log(`sandbox: ${sandbox.mode}${sandbox.mode === "docker" ? ` (${sandbox.image ?? "no image"})` : ""}`);

  const headSha = await detectHeadSha(cwd);
  const prNumber = detectPrNumber();
  record({
    type: "gate.started",
    runId,
    ...(prNumber !== undefined ? { prNumber } : {}),
    headSha,
    at: now(),
  });

  log(
    base === null || baseRef === undefined
      ? "base ref: none — coverage minDiff and ai-review will route to needs-human"
      : base.source === "stale-sha"
        ? `base ref: ${baseRef} (stale-sha — event base ${base.superseded} is an ancestor of the current base; superseded)`
        : `base ref: ${baseRef} (${base.source})`,
  );

  // Change spec (G0): SHEPHERD_SPEC — or, when unset, a `Spec: <id>` line
  // extracted from the PR description (A8) — names the spec the PR is
  // reviewed against. Loaded from the base ref when known — nothing on the PR
  // branch can change the spec it is judged by. A missing/unparseable spec is
  // an ingest error → needs-human (the report says why).
  let spec: Spec | null = null;
  let specSource: "base" | "worktree" | undefined;
  const ingestDetails: Record<string, unknown> = {
    headSha,
    prNumber: prNumber ?? null,
    cwd,
    configSource: gateConfig.source,
  };
  let specId = process.env.SHEPHERD_SPEC?.trim();
  if (specId === undefined || specId === "") {
    // A8: native extraction — GitHub Actions sets GITHUB_EVENT_PATH for every
    // event; a PR event carries the description, and a `Spec: <id>` line there
    // names the spec without the workflow grepping it out. SHEPHERD_SPEC always
    // wins when set. A malformed Spec: line is an author error → ingest error
    // (the report shows the accepted form); an unreadable event file is an
    // environment anomaly → warn and continue without extraction.
    const eventPath = process.env.GITHUB_EVENT_PATH?.trim();
    if (eventPath !== undefined && eventPath !== "") {
      try {
        const event = JSON.parse(readFileSync(eventPath, "utf8")) as {
          pull_request?: { body?: string | null };
        };
        const fromBody = specLine(event.pull_request?.body ?? null);
        if (fromBody !== null) {
          specId = fromBody;
          log(`spec id '${specId}' extracted from the PR description (Spec: line)`);
        }
      } catch (err) {
        if (err instanceof SpecError) {
          ingestDetails.specError = err.message;
          log(`⚠ change spec: ${err.message}`);
        } else {
          log(
            `⚠ GITHUB_EVENT_PATH unusable (${err instanceof Error ? err.message : String(err)}) ` +
              "— continuing without spec extraction",
          );
        }
      }
    }
  }
  if (specId !== undefined && specId !== "") {
    const result = await loadSpec(cwd, specId, baseRef);
    if (result.ok) {
      spec = result.loaded.spec;
      specSource = result.loaded.source;
      ingestDetails.spec = {
        id: spec.id,
        status: spec.closed ? "closed" : "parsed",
        source: result.loaded.source,
        requirements: Object.keys(spec.requirements).length,
        acceptance: Object.keys(spec.acceptance).length,
      };
      log(`change spec '${spec.id}' loaded (source: ${result.loaded.source})`);
    } else {
      ingestDetails.specError = result.error;
      log(`⚠ change spec: ${result.error}`);
    }
  }

  const ingest: Evidence = {
    stage: "ingest",
    status: ingestDetails.specError !== undefined ? "error" : "pass",
    durationMs: 0,
    details: ingestDetails,
  };
  record({ type: "gate.evidence", runId, evidence: ingest, at: now() });

  // Overrides are read before anything from this checkout executes: a hook or
  // gate command must not be able to write its own pass.
  const loadedOverrides = loadOverrides(cwd);
  // Likewise the changed files: a test command could rewrite HEAD to hide them.
  const sensitive = config.sensitivePaths ?? [];
  const changed = sensitive.length > 0 && baseRef !== undefined ? await computeChangedFiles(cwd, baseRef) : null;

  // M4: pre-gate hooks (Claude Code-compatible protocol). deny → fail
  // evidence; halt → the pipeline is skipped entirely; error → needs-human
  // ("a policy check that could not run is never a silent pass"). Hooks never
  // count toward configuredGates — they are not one of the four mandated
  // categories, so a hooks-only config still trips the zero-gate guard.
  let hookEvidence: Evidence | null = null;
  let haltRun = false;
  const preGate = config.hooks?.preGate ?? [];
  if (preGate.length > 0) {
    const outcome = await runHooks(
      "pre-gate",
      preGate,
      { runId, cwd, headSha, ...(prNumber !== undefined ? { prNumber } : {}) },
      sandbox,
      log,
    );
    for (const r of outcome.results) {
      record({
        type: "hook",
        runId,
        event: "pre-gate",
        command: r.command,
        decision: r.decision,
        exitCode: r.exitCode,
        durationMs: r.durationMs,
        ...(r.outputExcerpt !== undefined ? { outputExcerpt: r.outputExcerpt } : {}),
        at: now(),
      });
    }
    hookEvidence = {
      stage: "hooks",
      status: outcome.decision === "allow" ? "pass" : outcome.decision === "deny" ? "fail" : "error",
      durationMs: outcome.totalDurationMs,
      details: { decision: outcome.decision, hooks: outcome.results.length },
    };
    haltRun = outcome.decision === "halt";
    log(`pre-gate hooks: ${outcome.decision}${haltRun ? " — pipeline skipped" : ""}`);
  }

  const pipeline: PipelineResult = haltRun
    ? { evidence: [], configuredGates: countConfiguredGates(config) }
    : await runConfiguredGates({
        config,
        sandbox,
        cwd,
        log,
        ...(baseRef !== undefined ? { baseRef } : {}),
        spec,
        ...(specSource !== undefined ? { specSource } : {}),
      });
  for (const ev of pipeline.evidence) {
    record({ type: "gate.evidence", runId, evidence: ev, at: now() });
  }
  const evidence: Evidence[] = [ingest, ...(hookEvidence !== null ? [hookEvidence] : []), ...pipeline.evidence];

  let verdict = assembleVerdict(evidence, { runId, headSha, prNumber });
  // A gate run that verified nothing must not pass — route to a human.
  // appendReason preserves earlier reasons (e.g. a hook deny that also halted).
  if (pipeline.configuredGates === 0) {
    verdict.verdict = "needs-human";
    verdict.reason = appendReason(
      verdict.reason,
      "no gates configured — refusing to pass a run that verified nothing",
    );
  }

  // M4: override escape hatch — checked before the fix loop: an override is a
  // human decision, so it skips auto-fix. Only fail→pass downgrades exist
  // (needs-human already routes to a human). Malformed override lines are
  // ignored — a corrupted record can never grant a pass.
  if (verdict.verdict === "fail") {
    const loaded = loadedOverrides;
    if (loaded.badLines > 0) {
      log(`⚠ ${loaded.badLines} malformed line(s) ignored in ${loaded.path}`);
    }
    // Only a config-listed approver counts, however the record got on disk.
    const approvers = config.approvers ?? [];
    const match = findOverride(
      loaded.records.filter((r) => approvers.includes(r.approver)),
      headSha,
    );
    if (match !== null) {
      verdict.verdict = "pass";
      verdict.override = match;
      verdict.reason = appendReason(verdict.reason, `override: ${match.approver} — ${match.reason}`);
      record({ type: "override.applied", runId, override: match, at: now() });
      log(`✔ override applied: ${match.approver} — ${match.reason}`);
    }
  }

  // M2: bounded fix loop — only on fail verdicts; disabled by --no-fix,
  // fixLoop.enabled=false, or staged enforcement (design §9: report-only
  // observes, enforce acts — the LLM fix loop runs only in enforce mode).
  if (verdict.verdict === "fail" && !opts.noFix && config.fixLoop.enabled !== false) {
    if (config.enforcement !== "enforce") {
      const mode = config.enforcement ?? "report-only";
      verdict.reason = appendReason(
        verdict.reason,
        `auto-fix skipped: enforcement is "${mode}" — set enforcement: enforce in config to enable the fix loop`,
      );
      log(`⚠ ${verdict.reason}`);
    } else {
      verdict = await attemptFix({
        config,
        sandbox,
        cwd,
        runId,
        headSha,
        prNumber,
        baseRef,
        spec,
        ...(specSource !== undefined ? { specSource } : {}),
        ingest,
        hookEvidence,
        failedEvidence: evidence.filter((e) => e.status === "fail"),
        verdict,
        record,
        log,
      });
    }
  }

  // A4: gate-set floor — a config below the floor (no security scan, or no
  // behavior verification) cannot earn a machine pass. Only a pass verdict is
  // downgraded: fail/needs-human already block. A recorded override bypasses
  // the floor — the override IS the human routing (design §9). The fix loop's
  // verdict is covered too: this runs after attemptFix returns.
  if (verdict.verdict === "pass" && verdict.override === undefined) {
    const floor = checkGateFloor(config);
    if (!floor.ok) {
      verdict.verdict = "needs-human";
      verdict.reason = appendReason(verdict.reason, floor.reason);
      log(`⚠ ${verdict.reason}`);
    }
  }

  // Opt-in: changes to listed paths go to a person, however green the gates are.
  if (verdict.verdict === "pass" && sensitive.length > 0) {
    const hits = changed?.ok ? changed.files.filter((f) => sensitive.some((g) => globMatch(f, g))) : null;
    if (hits === null || hits.length > 0) {
      verdict.verdict = "needs-human";
      verdict.reason = appendReason(
        verdict.reason,
        hits === null
          ? "sensitivePaths is configured but the changed files cannot be computed"
          : `sensitive paths changed: ${hits.slice(0, 10).join(", ")}${hits.length > 10 ? ` (+${hits.length - 10} more)` : ""}`,
      );
      log(`⚠ ${verdict.reason}`);
    }
  }

  // A config the base ref does not vouch for never earns a pass, override or not.
  if (verdict.verdict === "pass" && gateConfig.baseUnavailable !== undefined) {
    verdict.verdict = "needs-human";
    verdict.reason = appendReason(
      verdict.reason,
      `config not verified against the base ref: ${gateConfig.baseUnavailable}`,
    );
    log(`⚠ ${verdict.reason}`);
  }

  // M4: post-gate hooks — annotation only. They run after the verdict is
  // final and never change it; the terminal event below is authoritative.
  const postGate = config.hooks?.postGate ?? [];
  if (postGate.length > 0) {
    const outcome = await runHooks(
      "post-gate",
      postGate,
      {
        runId,
        cwd,
        headSha,
        ...(prNumber !== undefined ? { prNumber } : {}),
        verdict: verdict.verdict,
        evidenceCount: verdict.evidence.length,
      },
      sandbox,
      log,
    );
    for (const r of outcome.results) {
      record({
        type: "hook",
        runId,
        event: "post-gate",
        command: r.command,
        decision: r.decision,
        exitCode: r.exitCode,
        durationMs: r.durationMs,
        ...(r.outputExcerpt !== undefined ? { outputExcerpt: r.outputExcerpt } : {}),
        at: now(),
      });
    }
    if (outcome.decision !== "allow") {
      log(`post-gate hooks: ${outcome.decision} — recorded, verdict unchanged (terminal event)`);
    }
  }

  // Terminal event: the full GateVerdict document — what `shepherd audit` replays.
  record({ type: "verdict", runId, verdict: verdict.verdict, at: now(), document: verdict });

  const json = JSON.stringify(verdict, null, 2);
  if (opts.jsonOut) {
    await Bun.write(resolve(opts.jsonOut), json + "\n");
  }
  console.log(json);

  const symbol = verdict.verdict === "pass" ? "✔" : verdict.verdict === "fail" ? "✘" : "⚠";
  log(`${symbol} verdict: ${verdict.verdict}${verdict.reason ? ` — ${verdict.reason}` : ""}`);
  // Verbatim verdict line (§5.9 factory pattern): the canonical, machine-readable
  // verdict on stderr — stdout stays jq-pure JSON. Consumers grep this line and
  // it quotes the verdict value verbatim, never a paraphrase.
  log(`VERDICT: ${verdict.verdict}`);
  process.exit(EXIT_CODES[verdict.verdict]);
}

// ── fix loop (M2) ────────────────────────────────────────────────────────

/** Run the bounded fix loop and fold its outcome into the verdict. */
async function attemptFix(args: {
  config: ShepherdConfig;
  sandbox: SandboxConfig;
  cwd: string;
  runId: string;
  headSha: string;
  prNumber: number | undefined;
  baseRef: string | undefined;
  spec: Spec | null;
  specSource?: "base" | "worktree";
  ingest: Evidence;
  /** Pre-gate hook evidence — persists through the fix loop (a hook deny is
   *  a policy decision the fix loop cannot re-run away). */
  hookEvidence: Evidence | null;
  failedEvidence: Evidence[];
  verdict: GateVerdict;
  /** M4: mirror fix-loop events into the durable rollout. */
  record: (event: SessionEvent) => void;
  log: (msg: string) => void;
}): Promise<GateVerdict> {
  const {
    config,
    sandbox,
    cwd,
    runId,
    headSha,
    prNumber,
    baseRef,
    spec,
    specSource,
    ingest,
    hookEvidence,
    failedEvidence,
    verdict,
    record,
    log,
  } = args;

  let resolved: ResolvedProvider | null = null;
  try {
    resolved = resolveProvider(config);
  } catch (err) {
    if (err instanceof ProviderResolutionError) {
      // Keep the fail verdict; record why auto-fix did not happen.
      verdict.reason = appendReason(verdict.reason, `auto-fix unavailable: ${err.message}`);
      log(`⚠ ${verdict.reason}`);
      return verdict;
    }
    throw err;
  }
  if (resolved === null) {
    // No providers configured — fix loop inactive; verdict stays fail, and the
    // reason says why so an enforce-mode team isn't left wondering.
    verdict.reason = appendReason(
      verdict.reason,
      "auto-fix unavailable: no providers configured — add a providers entry to .shepherd.yaml",
    );
    log(`⚠ ${verdict.reason}`);
    return verdict;
  }

  log(
    `fix loop: provider '${resolved.name}' · model ${resolved.provider.model} · max ${config.fixLoop.maxIterations} iterations`,
  );
  const result = await runFixLoop({
    config,
    sandbox,
    provider: resolved.provider,
    cwd,
    runId,
    failedEvidence,
    runGates: async () =>
      (
        await runConfiguredGates({
          config,
          sandbox,
          cwd,
          log,
          ...(baseRef !== undefined ? { baseRef } : {}),
          spec,
          ...(specSource !== undefined ? { specSource } : {}),
        })
      ).evidence,
    onEvent: (event) => {
      logEvent(event, log);
      record(event);
    },
  });

  // M4: the fix loop's re-run evidence joins the durable rollout.
  for (const ev of result.finalEvidence) {
    record({ type: "gate.evidence", runId, evidence: ev, at: now() });
  }

  // Hook evidence persists through the fix loop: a pre-gate hook deny is a
  // policy decision, and the fix loop never re-runs hooks — the fail must
  // survive re-assembly or the run would silently downgrade.
  const revised = assembleVerdict([ingest, ...(hookEvidence !== null ? [hookEvidence] : []), ...result.finalEvidence], {
    runId,
    headSha,
    prNumber,
    fixIterations: result.iterations,
  });
  return routeFixVerdict(revised, result);
}

function logEvent(event: SessionEvent, log: (msg: string) => void): void {
  switch (event.type) {
    case "fix.iteration":
      log(`· fix iteration ${event.n}`);
      break;
    case "fix.probe":
      log(`· mutation probe: ${event.status} — ${event.detail}`);
      break;
    case "fix.gaming":
      log(
        `· anti-gaming: agent modified verification-sensitive files (${event.files.join(", ")}) — pass not credited`,
      );
      break;
    case "model.step":
      log("· model step");
      break;
    case "tool.call":
      log(`· tool: ${event.tool}${event.inputSummary !== undefined ? `: ${event.inputSummary}` : ""}`);
      break;
    case "tool.result":
      log(`· tool result: ${event.tool} (${event.ok ? "ok" : "failed"})`);
      break;
    default:
      break; // gate.* events are already logged by the pipeline
  }
}

// ── init ─────────────────────────────────────────────────────────────────

function cmdInit(opts: CliOptions): void {
  const target = opts.global
    ? globalConfigPath()
    : resolve(opts.cwd ?? process.cwd(), opts.config ?? DEFAULT_CONFIG_PATH);
  if (existsSync(target)) {
    log(`refusing to overwrite existing ${target}`);
    process.exit(EXIT_CONFIG_ERROR);
  }
  writeFileSync(target, opts.global ? GLOBAL_CONFIG_TEMPLATE : CONFIG_TEMPLATE);
  log(`wrote ${target}`);
  log(
    opts.global
      ? "global config — its providers are the fallback for any directory without its own .shepherd.yaml"
      : "edit gate commands + sandbox.image, then run: shepherd gate",
  );
}

// ── override (M4) ───────────────────────────────────────────────────────

/** Record an override downgrading a fail verdict for one exact commit. */
function cmdOverride(opts: CliOptions, positional: string[]): void {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const sha = positional[0];
  const reason = positional.slice(1).join(" ");
  const approver = opts.approver;

  if (sha === undefined) {
    log("usage: shepherd override <40-char-sha> <reason> --approver <name>");
    process.exit(EXIT_CONFIG_ERROR);
  }
  if (!isValidSha(sha)) {
    log(`invalid sha: "${sha}" — expected a full 40-character commit sha`);
    process.exit(EXIT_CONFIG_ERROR);
  }
  if (reason.trim() === "") {
    log("override requires a reason — record why this commit is being downgraded");
    process.exit(EXIT_CONFIG_ERROR);
  }
  if (approver === undefined || approver.trim() === "") {
    log("override requires --approver <name> — who approved the downgrade");
    process.exit(EXIT_CONFIG_ERROR);
  }

  let config;
  try {
    config = loadConfig(opts.config, cwd);
  } catch (err) {
    if (err instanceof ConfigError) {
      log(`config error: ${err.message}`);
      process.exit(EXIT_CONFIG_ERROR);
    }
    throw err;
  }

  const approvers = config.approvers;
  if (approvers.length === 0) {
    log("no approvers configured — add approvers to .shepherd.yaml before recording overrides");
    process.exit(EXIT_CONFIG_ERROR);
  }
  if (!approvers.includes(approver)) {
    log(`approver "${approver}" is not listed in config approvers`);
    process.exit(EXIT_CONFIG_ERROR);
  }

  const record: OverrideRecord = {
    approver,
    reason,
    headSha: sha.toLowerCase(),
    createdAt: now(),
  };
  const path = appendOverride(cwd, record);
  console.log(JSON.stringify(record, null, 2));
  log(`override recorded in ${path}`);
  log("the next gate run for this sha will be downgraded fail → pass");
}

// ── audit (M4) ──────────────────────────────────────────────────────────

interface AuditCheck {
  name: string;
  ok: boolean;
  detail: string;
}

interface AuditReport {
  ok: boolean;
  runId: string;
  path: string;
  eventCount: number;
  checks: AuditCheck[];
  recordedVerdict: Verdict | null;
  replayedVerdict: Verdict | null;
  overrideApplied?: OverrideRecord;
}

/** Replay a run's durable rollout and verify the recorded verdict. */
function cmdAudit(opts: CliOptions): void {
  const cwd = resolve(opts.cwd ?? process.cwd());

  let runId: string | undefined = opts.run;
  if (runId === undefined && opts.latest === true) {
    runId = latestRunId(cwd) ?? undefined;
    if (runId === undefined) {
      log(`no runs found in ${runsDir(cwd)}`);
      process.exit(EXIT_CONFIG_ERROR);
    }
  }
  if (runId === undefined) {
    log("usage: shepherd audit [--run <runId> | --latest]");
    process.exit(EXIT_CONFIG_ERROR);
  }
  if (!isValidRunId(runId)) {
    log(`invalid run id: "${runId}" — expected a UUID`);
    process.exit(EXIT_CONFIG_ERROR);
  }

  // Function declaration (not a const arrow) so TypeScript recognises the
  // never-returning call as a control-flow terminator and narrows `read`/`last`
  // after each early emit.
  function emitAudit(report: AuditReport): never {
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : EXIT_CONFIG_ERROR);
  }

  const read = readRollout(cwd, runId);
  if (!read.ok) {
    emitAudit({
      ok: false,
      runId,
      path: read.path,
      eventCount: 0,
      checks: [{ name: "rollout-readable", ok: false, detail: read.error }],
      recordedVerdict: null,
      replayedVerdict: null,
    });
  }
  const events = read.events;
  const checks: AuditCheck[] = [
    { name: "rollout-readable", ok: true, detail: `${events.length} event(s) · ${read.path}` },
  ];

  // First event must be gate.started for this run.
  const startedEvent = events[0];
  const firstOk =
    startedEvent !== undefined && startedEvent.type === "gate.started" && startedEvent.runId === runId;
  checks.push({
    name: "first-event",
    ok: firstOk,
    detail: firstOk
      ? "gate.started"
      : startedEvent === undefined
        ? "rollout is empty"
        : `first event is "${startedEvent.type}"`,
  });

  // Every event belongs to this run.
  const runidOk = events.every((e) => e.runId === runId);
  checks.push({
    name: "runid-consistent",
    ok: runidOk,
    detail: runidOk ? `all ${events.length} event(s) carry run ${runId}` : "an event carries a different runId",
  });

  // Exactly one terminal verdict event, and it is the last.
  const verdictEvents = events.filter((e) => e.type === "verdict");
  const last = events[events.length - 1];
  const terminalOk = verdictEvents.length === 1 && last !== undefined && last.type === "verdict";
  checks.push({
    name: "terminal-verdict",
    ok: terminalOk,
    detail: terminalOk
      ? "single terminal verdict event, last"
      : verdictEvents.length === 0
        ? "no verdict event — the run never finalized"
        : verdictEvents.length > 1
          ? `${verdictEvents.length} verdict events — rollout was edited after finalization`
          : "verdict event is not last",
  });
  if (!terminalOk || last === undefined || last.type !== "verdict") {
    emitAudit({
      ok: false,
      runId,
      path: read.path,
      eventCount: events.length,
      checks,
      recordedVerdict: null,
      replayedVerdict: null,
    });
  }
  const document = last.document;

  // The verdict document carries the fields replay needs.
  const docOk =
    typeof document.verdict === "string" &&
    (document.verdict === "pass" || document.verdict === "fail" || document.verdict === "needs-human") &&
    Array.isArray(document.evidence) &&
    typeof document.headSha === "string" &&
    document.runId === runId;
  checks.push({
    name: "verdict-document",
    ok: docOk,
    detail: docOk ? "verdict/evidence/headSha/runId present" : "document is missing or malformed",
  });
  if (!docOk) {
    emitAudit({ ok: false, runId, path: read.path, eventCount: events.length, checks, recordedVerdict: null, replayedVerdict: null });
  }

  // Head-sha consistency: the run started on the commit the verdict claims.
  const headShaOk =
    startedEvent !== undefined && startedEvent.type === "gate.started" && document.headSha === startedEvent.headSha;
  checks.push({
    name: "head-sha-consistent",
    ok: headShaOk,
    detail: headShaOk
      ? `head ${document.headSha.slice(0, 12)}…`
      : "gate.started headSha does not match the verdict document",
  });

  // Replay: re-derive the verdict from the document's evidence alone.
  const configuredFromEvents = document.evidence.filter(
    (e) => e.stage !== "ingest" && e.stage !== "hooks" && e.status !== "skip",
  ).length;
  let expected: Verdict = assembleVerdict(document.evidence, {
    runId: document.runId,
    headSha: document.headSha,
  }).verdict;
  if (configuredFromEvents === 0) {
    // Zero-gate guard re-application — a guarded run never passes, and the
    // guard lives outside assembleVerdict, so replay must re-apply it.
    expected = "needs-human";
  }
  if (document.override !== undefined && document.verdict === "pass" && expected === "fail") {
    expected = "pass"; // override-downgrade consistency
  }

  // Directional consistency: only PASS is a trust claim — it must be earned by
  // the evidence (or an approved override). fail / needs-human are conservative
  // routings: the replay may derive a less conservative verdict and still be
  // consistent (e.g. a fix-loop provider-error routes to needs-human while the
  // evidence still shows the failed gates). A recorded pass that the evidence
  // does not support is the one outcome the audit exists to catch.
  const replayOk =
    document.verdict === "pass" ? expected === "pass" : document.verdict === "fail" ? expected !== "pass" : true;
  checks.push({
    name: "replay-matches",
    ok: replayOk,
    detail: `recorded "${document.verdict}" · replayed "${expected}"${
      document.override !== undefined ? ` · override by ${document.override.approver}` : ""
    }`,
  });

  emitAudit({
    ok: checks.every((c) => c.ok),
    runId,
    path: read.path,
    eventCount: events.length,
    checks,
    recordedVerdict: document.verdict,
    replayedVerdict: expected,
    ...(document.override !== undefined ? { overrideApplied: document.override } : {}),
  });
}

// ── chat (M5/M6) ─────────────────────────────────────────────────────────

/** Load config + resolve the provider for interactive use; exits 3 on any failure. */
async function loadChatProvider(
  opts: CliOptions,
  cwd: string,
  /** The interactive chat opens without a usable provider, so /setup can add one. */
  canSetUp = false,
): Promise<{ config: ShepherdConfig; resolved: ResolvedProvider }> {
  let config;
  try {
    config = withUserProviders(loadConfig(opts.config, cwd), opts);
  } catch (err) {
    if (err instanceof ConfigError) {
      log(`config error: ${err.message}`);
      log(`hint: run \`shepherd init\` in ${cwd}, or \`shepherd init --global\` to create ~/.shepherd.yaml`);
      process.exit(EXIT_CONFIG_ERROR);
    }
    throw err;
  }
  let resolved: ResolvedProvider | null;
  try {
    resolved = resolveProvider(config);
  } catch (err) {
    if (err instanceof ProviderResolutionError) {
      if (canSetUp) return { config, resolved: firstUsable(config, err.message) };
      log(`provider error: ${err.message}`);
      process.exit(EXIT_CONFIG_ERROR);
    }
    throw err;
  }
  if (resolved === null) {
    if (canSetUp) return { config, resolved: firstUsable(config, "no providers configured") };
    log("no providers configured — add a providers entry to .shepherd.yaml or ~/.shepherd.yaml (see `shepherd init`)");
    process.exit(EXIT_CONFIG_ERROR);
  }
  return { config, resolved };
}

/**
 * A project's config hides ~/.shepherd.yaml, but the providers a person set up
 * are theirs everywhere: add the ones the project does not name. The project's
 * entries and default stay.
 */
function withUserProviders(config: ShepherdConfig, opts: CliOptions): ShepherdConfig {
  const path = globalConfigPath();
  if (opts.config !== undefined || !existsSync(path)) return config;
  let user: ShepherdConfig;
  try {
    user = loadConfig(path);
  } catch {
    return config; // a broken personal file must not stop a project that has its own
  }
  const added = Object.entries(user.providers).filter(([name]) => !Object.hasOwn(config.providers, name));
  const own = Object.keys(config.providers).length > 0;
  return {
    ...config,
    providers: { ...config.providers, ...Object.fromEntries(added) },
    ...(!own && user.defaultProvider !== undefined ? { defaultProvider: user.defaultProvider } : {}),
    ...(!own && config.defaultModel === undefined && user.defaultModel !== undefined ? { defaultModel: user.defaultModel } : {}),
  };
}

/** The default cannot be used: take another that can, else a stand-in that says what to do. */
function firstUsable(config: ShepherdConfig, why: string): ResolvedProvider {
  for (const name of Object.keys(config.providers)) {
    try {
      const resolved = resolveProviderEntry(config, name);
      log(`provider error: ${why} — starting on ${name}`);
      return resolved;
    } catch {
      // try the next one
    }
  }
  log(`provider error: ${why} — type /setup to add one`);
  return {
    name: "none",
    provider: {
      name: "none",
      model: "no model",
      step: async () => {
        throw new ProviderError("authentication", `no provider is ready (${why}) — type /setup`);
      },
    },
  };
}

/** Load machine-local persisted allow rules (.shepherd/permissions.json); exits 3 on a corrupt file. */
function loadPersistedRules(cwd: string): PermissionRule[] {
  try {
    return loadPermissionRules(cwd);
  } catch (err) {
    if (err instanceof ConfigError) {
      log(`permissions error: ${err.message}`);
      log("hint: fix or delete .shepherd/permissions.json, then retry");
      process.exit(EXIT_CONFIG_ERROR);
    }
    throw err;
  }
}

/** M6 MCP startup: every configured (enabled) stdio server; failures become notes, never fatal.
 *  C9 additionally surfaces the servers' optional capabilities: resources ride
 *  extraTools as the `mcp_resource` tool (absent when no server exposes
 *  resources — fail-closed by absence), prompts become `/mcp_<server>_<prompt>`
 *  slash commands for the interactive chat only. */
async function startMcpServers(
  config: ShepherdConfig,
): Promise<{ clients: McpServerClient[]; extraTools: ToolExecutor[]; notes: string[]; promptCommands: McpPromptCommand[] }> {
  const { McpServerClient } = await import("./mcp/client");
  const { createMcpResourceTool } = await import("./mcp/resourceTool");
  const { buildPromptCommands } = await import("./mcp/prompts");
  const clients: McpServerClient[] = [];
  const extraTools: ToolExecutor[] = [];
  const notes: string[] = [];
  for (const [name, spec] of Object.entries(config.mcpServers ?? {})) {
    if (spec.enabled === false) {
      notes.push(`mcp: server '${name}' is disabled in config`);
      continue;
    }
    const client = new McpServerClient(name, {
      command: spec.command,
      ...(spec.args !== undefined ? { args: spec.args } : {}),
      ...(spec.env !== undefined ? { env: spec.env } : {}),
      ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
    });
    try {
      await client.start();
      clients.push(client);
      const tools = client.toolExecutors();
      extraTools.push(...tools);
      notes.push(
        `mcp: server '${name}' connected (${tools.length} tools, ${client.mcpResources().length} resources, ${client.mcpPrompts().length} prompts)`,
      );
    } catch (err) {
      notes.push(
        `mcp: server '${name}' failed to start — continuing without it (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }
  // C9: the resource tool rides extraTools — it reaches every surface where MCP
  // tools ride (cmdChat / cmdChatPrint / cmdTask) automatically. Undefined when
  // no server exposes resources (absent = fail-closed, C4 precedent).
  const resourceTool = createMcpResourceTool(clients);
  if (resourceTool !== undefined) extraTools.push(resourceTool);
  const promptCommands = buildPromptCommands(clients);
  return { clients, extraTools, notes, promptCommands };
}

async function stopMcpServers(clients: McpServerClient[]): Promise<void> {
  for (const client of clients) {
    try {
      await client.stop(); // idempotent, never throws
    } catch {
      /* best-effort teardown */
    }
  }
}

/** D2 LSP startup: the diagnostics registry is built ONLY when config.lspServers
 *  carries at least one enabled entry — absent by construction otherwise
 *  (fail-closed, the C4 jobs / C9 mcp_resource precedent). Lazy: clients start
 *  on the first file routed to them, so no connection note is logged and no
 *  child exists at launch (R7). The tool rides extraTools, reaching exactly
 *  the surfaces MCP tools reach (cmdChat / cmdChatPrint / cmdTask); subagents
 *  inherit the same list. Fix-loop, the internal task tool, and evals call
 *  workspaceTools directly and never see it. */
async function startLspRegistry(
  config: ShepherdConfig,
  cwd: string,
): Promise<{ registry: LspRegistry; tool: ToolExecutor } | undefined> {
  const servers = config.lspServers ?? {};
  const hasEnabled = Object.values(servers).some((entry) => entry.enabled !== false);
  if (!hasEnabled) return undefined;
  const { LspRegistry } = await import("./lsp/registry");
  const { lspDiagnosticsTool } = await import("./tools");
  const registry = new LspRegistry(servers, cwd);
  return { registry, tool: lspDiagnosticsTool(registry) };
}

/** Per-tool hooks for chat (PreToolUse/PostToolUse) — undefined when neither list is configured. */
function chatToolHooks(config: ShepherdConfig): { pre?: HookEntry[]; post?: HookEntry[] } | undefined {
  const pre = config.hooks?.preToolUse ?? [];
  const post = config.hooks?.postToolUse ?? [];
  if (pre.length === 0 && post.length === 0) return undefined;
  return { ...(pre.length > 0 ? { pre } : {}), ...(post.length > 0 ? { post } : {}) };
}

/** C5 Stop hooks (hooks.stop) — undefined when unset or empty (the turn loop skips the stop pass). */
/** The gate's own command checks: what chat runs before it calls a change done. */
function chatChecks(config: ShepherdConfig): string[] {
  const { typecheck, lint, tests, build } = config.gates;
  return [typecheck, lint, tests, build].map((g) => g?.command).filter((c) => c !== undefined);
}

function chatStopHooks(config: ShepherdConfig): HookEntry[] | undefined {
  const stop = config.hooks?.stop ?? [];
  return stop.length > 0 ? stop : undefined;
}

/** A broken ~/.shepherd.yaml must not stop chat: say so and offer no restarts. */
function localModelsOrNote(notes: string[]): LocalModel[] {
  try {
    return loadLocalModels();
  } catch (err) {
    notes.push(`localModels unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/** M6 /model catalog: every configured provider, resolution failures carried as notes. */
function buildProviderCatalog(config: ShepherdConfig): ProviderCatalogEntry[] {
  return Object.keys(config.providers).map((name) => {
    const live = providerModels(config, name);
    try {
      const { provider, contextWindow } = resolveProviderEntry(config, name);
      return { name, provider, ...(contextWindow !== undefined ? { contextWindow } : {}), ...live };
    } catch (err) {
      return { name, note: err instanceof Error ? err.message : String(err), ...live };
    }
  });
}

/** --resume: load the saved session or exit 3 (after stopping any MCP servers we started). */
async function loadResume(
  opts: CliOptions,
  cwd: string,
  clients: McpServerClient[],
): Promise<
  | {
      sessionId: string;
      messages: Anthropic.Beta.BetaMessageParam[];
      checkpoints: CheckpointEntry[];
      intent: LoadedSession["intent"];
    }
  | undefined
> {
  if (opts.resume === undefined) return undefined;
  const loaded = loadSession(cwd, opts.resume);
  if (loaded === null) {
    log(`no saved session '${opts.resume}' under ${cwd}/.shepherd/sessions/`);
    await stopMcpServers(clients);
    process.exit(EXIT_CONFIG_ERROR);
  }
  // C7 (R6): the log's reconstructed checkpoints ride along — the resumed
  // chat rehydrates them, so /checkpoints and /rewind work after --resume.
  return {
    sessionId: loaded.sessionId,
    messages: loaded.messages,
    checkpoints: loaded.checkpoints,
    intent: loaded.intent,
  };
}

// ── Code index ───────────────────────────────────────────────────────────

/**
 * `shepherd index build|check` — build (or refresh) the deterministic code index
 * under .shepherd/index/, or check its freshness for CI. Build is incremental:
 * only files whose size/mtime/hash changed are re-parsed. Check mutates nothing
 * and exits non-zero when the index is stale or missing files.
 */
async function cmdIndex(opts: CliOptions, positional: string[]): Promise<void> {
  const sub = positional[0];
  if (sub !== "build" && sub !== "check") {
    log(`usage: shepherd index <build|check> [--cwd <path>]`);
    process.exit(EXIT_CONFIG_ERROR);
  }
  const root = resolve(opts.cwd ?? process.cwd());
  const index = new CodeIndex(root);

  if (sub === "build") {
    const report = await index.build();
    log(
      `index built: ${report.indexedFiles} files ` +
        `(${report.stale.length} parsed, ${report.fresh} unchanged, ${report.removed.length} removed)`,
    );
    console.log(
      JSON.stringify({
        ok: report.ok,
        indexedFiles: report.indexedFiles,
        parsed: report.stale.length,
        unchanged: report.fresh,
        removed: report.removed.length,
      }),
    );
    return;
  }

  // check — CI freshness gate; never writes.
  const report = await index.check();
  if (!report.ok) {
    if (report.indexedFiles === 0) {
      log("index not built yet — run `shepherd index build`");
    } else {
      log(`index stale: ${report.stale.length} changed, ${report.removed.length} removed — run \`shepherd index build\``);
      for (const s of report.stale.slice(0, 20)) log(`  stale: ${s}`);
      for (const r of report.removed.slice(0, 20)) log(`  removed: ${r}`);
    }
    process.exit(EXIT_CONFIG_ERROR);
  }
  log(`index fresh: ${report.fresh} files up to date (${report.indexedFiles} indexed)`);
  console.log(JSON.stringify({ ok: true, fresh: report.fresh, indexedFiles: report.indexedFiles }));
}

// ── docs ─────────────────────────────────────────────────────────────────

/**
 * Docs-driven development CLI (R6): `shepherd docs init|check`.
 *
 *  · init   — idempotent scaffold: creates the docset directory and writes a
 *             scaffold for every required kind that does not exist yet. Existing
 *             docs are NEVER overwritten (the docset is the project's own prose —
 *             a scaffold run must not clobber it).
 *  · check  — structural validation (checkDocSet): every required kind's file
 *             exists, decodes, and carries each required heading with content.
 *             docs.enabled: false → skip, stated (exit 0) — the CLI respects the
 *             config like the gate pipeline does.
 *
 * JSON report on stdout (pipeable); human logs on stderr. Exit 0 pass ·
 * 1 docset problems · 3 usage/config error.
 */
async function cmdDocs(opts: CliOptions, positional: string[]): Promise<void> {
  const sub = positional[0];
  if (sub !== "init" && sub !== "check") {
    log("usage: shepherd docs <init|check> [--cwd <path>] [--config <path>]");
    process.exit(EXIT_CONFIG_ERROR);
  }
  const cwd = resolve(opts.cwd ?? process.cwd());
  let config: ShepherdConfig;
  try {
    config = loadConfig(opts.config, cwd);
  } catch (err) {
    log(`config error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(EXIT_CONFIG_ERROR);
  }
  const docs = config.docs;
  if (docs === undefined) {
    // loadConfig always fills docs defaults via defaultConfig() — reaching here
    // means a hand-built config object, which the CLI never produces. Fail
    // loudly rather than guessing a docset location.
    log("docs config missing — run `shepherd init` (the docs section ships with the defaults)");
    process.exit(EXIT_CONFIG_ERROR);
  }

  if (sub === "init") {
    const dirAbs = resolve(cwd, docs.dir);
    const created: string[] = [];
    const skipped: string[] = [];
    try {
      mkdirSync(dirAbs, { recursive: true });
      for (const kind of requiredKinds(docs)) {
        const rel = `${docs.dir}/${kind}.md`;
        const abs = docsetPath(cwd, docs.dir, kind);
        if (existsSync(abs)) {
          skipped.push(rel);
          continue;
        }
        writeFileSync(abs, scaffoldDoc(kind), "utf8");
        created.push(rel);
      }
    } catch (err) {
      log(`docs init failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(EXIT_CONFIG_ERROR);
    }
    log(
      created.length > 0
        ? `docset scaffolded: ${created.join(", ")} (${skipped.length} existing file(s) untouched)`
        : `docset already scaffolded — nothing created (${skipped.length} file(s) untouched)`,
    );
    console.log(JSON.stringify({ ok: true, dir: docs.dir, created, skipped }));
    process.exit(EXIT_CODES.pass);
  }

  // check — docs.enabled false is a stated skip, not a silent pass (R6).
  if (!docs.enabled) {
    log("docs enforcement disabled (docs.enabled: false) — nothing to check");
    console.log(JSON.stringify({ ok: true, skipped: true, reason: "docs enforcement disabled" }));
    process.exit(EXIT_CODES.pass);
  }
  const result = checkDocSet(cwd, docs);
  if (!result.ok) {
    for (const p of result.problems) log(`  [${p.type}] ${p.kind}: ${p.detail}`);
    log(`docs check: ${result.problems.length} problem(s) in ${docs.dir}/ — run \`shepherd docs init\` to scaffold`);
    console.log(JSON.stringify({ ok: false, dir: docs.dir, problems: result.problems }));
    process.exit(EXIT_CODES.fail);
  }
  log(`docs check: docset well-formed (${requiredKinds(docs).join(", ")} in ${docs.dir}/)`);
  console.log(JSON.stringify({ ok: true, dir: docs.dir, kinds: requiredKinds(docs) }));
  process.exit(EXIT_CODES.pass);
}

/** Interactive TUI — requires a TTY. ink/react load via dynamic import so the gate path stays fast. */
async function cmdChat(opts: CliOptions): Promise<void> {
  const cwd = resolve(opts.cwd ?? process.cwd());
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    log(
      "shepherd chat requires an interactive terminal — in CI/headless use `shepherd gate` " +
        "(or `shepherd chat --print <text>` for a one-shot turn)",
    );
    process.exit(EXIT_CONFIG_ERROR);
  }
  const { config, resolved } = await loadChatProvider(opts, cwd, true);
  const persisted = loadPersistedRules(cwd);
  const mcp = await startMcpServers(config);
  const resumeFrom = await loadResume(opts, cwd, mcp.clients);
  // D2: LSP diagnostics registry — built only when config.lspServers carries
  // an enabled entry. Lazy (no child until the first file is routed), so the
  // resume-failure exit above never leaves one running.
  const lsp = await startLspRegistry(config, cwd);
  // D4: config-declared plugins — fail-soft loader; their tools ride the same
  // extraTools channel (after MCP + LSP). The loader's notes join the chat's
  // mcpNotes so a failed/disabled plugin is surfaced honestly in the TUI.
  const plugins = await loadPlugins(config, cwd);
  // Background jobs (C4): process-lifetime registry owned by the chat launch —
  // fresh and resumed sessions share it; disposed when the TUI exits. session.ts
  // stays a dynamic import (gate-path speed), so CHAT_SANDBOX comes through it.
  const { CHAT_SANDBOX } = await import("./chat/session");
  // C11 notifications: bell + command from config `notifications:` — the
  // interactive chat is the ONLY surface that builds a notifier (print/task
  // never wire it: inactive by absence). The registry's onJobFinished adapts
  // the finished-job snapshot into the job-complete event; the notifier is
  // inform-only and never throws, so neither seam can kill the chat.
  const notifier = createNotifier(config.notifications, { cwd, log });
  const jobs = new BackgroundJobRegistry({
    cwd,
    sandbox: CHAT_SANDBOX,
    ...(notifier !== undefined
      ? {
          onJobFinished: (job) =>
            notifier({ event: "job-complete", id: job.id, command: job.command, status: job.status, exitCode: job.exitCode }),
        }
      : {}),
  });
  const { launchChat } = await import("./chat/tui");
  const toolHooks = chatToolHooks(config);
  const stopHooks = chatStopHooks(config);
  const autoMode = chatAutoMode(opts, cwd, mcp.notes);
  const instance = launchChat({
    autoMode,
    checkCommands: chatChecks(config),
    verify: config.chat?.verify !== false,
    ...(config.chat?.turnTimeoutMs !== undefined ? { turnTimeoutMs: config.chat.turnTimeoutMs } : {}),
    provider: resolved.provider,
    providerName: resolved.name,
    model: resolved.provider.model,
    cwd,
    permissions: [...config.permissions, ...persisted],
    persist: true,
    ...(resumeFrom !== undefined ? { resumeFrom } : {}),
    ...(resolved.contextWindow !== undefined ? { contextWindow: resolved.contextWindow } : {}),
    // D2/D4: lsp_diagnostics and plugin tools ride the same extraTools list as
    // MCP tools — subagents inherit it; each absent by construction when no
    // enabled lspServers / plugins entry exists. Precedence: workspace > MCP > LSP > plugins.
    extraTools: [...mcp.extraTools, ...(lsp !== undefined ? [lsp.tool] : []), ...plugins.extraTools],
    catalog: buildProviderCatalog(config),
    reloadCatalog: () => buildProviderCatalog(withUserProviders(loadConfig(opts.config, cwd), opts)),
    localModels: localModelsOrNote(mcp.notes),
    mcpNotes: [...mcp.notes, ...plugins.notes],
    // C9: server prompts become /mcp_<server>_<prompt> slash commands — the
    // interactive chat is the only surface that gets them (print/task never).
    mcpPrompts: mcp.promptCommands,
    ...(config.fanOut?.perTurn !== undefined ? { fanOutCap: config.fanOut.perTurn } : {}),
    ...(toolHooks !== undefined ? { toolHooks } : {}),
    // C5 Stop hooks: every session the TUI builds fires them at completion.
    ...(stopHooks !== undefined ? { stopHooks } : {}),
    // Docs-driven enforcement (R3/R7): the mandate + write policy reach every
    // session the TUI builds (fresh and resumed alike).
    ...(config.docs !== undefined ? { docs: config.docs } : {}),
    // C8 cost tracking: pricing (config `pricing:`) is the ONLY source of the
    // /cost dollar estimates — reaches every session the TUI builds; print
    // mode and the task runner pass none (tokens only, R5).
    ...(config.pricing !== undefined ? { pricing: config.pricing } : {}),
    // D7 themes: the config `theme:` key seeds the TUI palette (display-only;
    // /theme switches session-locally, NO_COLOR overrides). Print mode and the
    // task runner never pass it — "default" applies by absence.
    ...(config.theme !== undefined ? { theme: config.theme } : {}),
    // C11 notifications: every session the TUI builds (fresh AND resumed) carries
    // the notifier — approval-needed fires before the prompt, turn-complete at
    // settle. Print mode and the task runner pass none (inactive by absence).
    ...(notifier !== undefined ? { notify: notifier } : {}),
    // Background jobs (C4): one registry per chat process.
    jobs,
    // C7: interactive rewind checkpoints — only the chat TUI enables them
    // (print mode and the task runner never capture, R8).
    checkpoints: true,
    // chat-auto-continue: the stall ceiling for the interactive continuation
    // loop — config.task.stallLimit (config.task is always defined; default 3).
    // Print mode and the task runner never auto-continue (their own bounds).
    stallLimit: config.task.stallLimit,
  });
  await instance.waitUntilExit();
  // Kill any running background jobs BEFORE tearing down MCP servers (spec R4).
  await jobs.dispose();
  await stopMcpServers(mcp.clients);
  // D2: dispose the LSP registry wherever MCP clients are disposed (bounded,
  // idempotent — kills any lazily started language-server children).
  if (lsp !== undefined) await lsp.registry.dispose();
}

/** auto mode's settings and classifier: from the user's own config, never the project's. */
function chatAutoMode(opts: CliOptions, cwd: string, notes: string[]): { settings?: AutoModeConfig; classifier?: () => Provider } {
  const { config, ignored, error } = loadUserAutoMode(opts.config, cwd);
  if (ignored) notes.push("auto mode: the project's autoMode section is ignored — put it in ~/.shepherd.yaml");
  if (error !== undefined) notes.push(`auto mode: your own config could not be read, so its autoMode rules are off — ${error}`);
  const settings = config?.autoMode;
  if (config === undefined || settings === undefined) return {};
  const classifier = userClassifier(config, settings);
  return { settings, ...(classifier !== undefined ? { classifier } : {}) };
}

/** One-shot print mode: a single turn, the reply on stdout, exit 0 completed / 3 otherwise. No TTY needed. */
async function cmdChatPrint(opts: CliOptions): Promise<void> {
  const text = opts.print;
  if (text === undefined || text.trim() === "") {
    log("usage: shepherd chat --print <text> — one-shot turn (reply on stdout)");
    process.exit(EXIT_CONFIG_ERROR);
  }
  const cwd = resolve(opts.cwd ?? process.cwd());
  const { config, resolved: chosen } = await loadChatProvider(opts, cwd);
  const resolved = await withServedWindow(config, chosen);
  const persisted = loadPersistedRules(cwd);
  const mcp = await startMcpServers(config);
  const resumeFrom = await loadResume(opts, cwd, mcp.clients);
  // D2: LSP registry — same laziness as the chat path (no child until the
  // first file is routed; the resume-failure exit above never leaves one).
  const lsp = await startLspRegistry(config, cwd);
  // D4: config-declared plugins — fail-soft loader; tools ride extraTools.
  // The print surface never displays loader notes (MCP precedent).
  const plugins = await loadPlugins(config, cwd);
  const { ChatSession } = await import("./chat/session");
  const toolHooks = chatToolHooks(config);
  const stopHooks = chatStopHooks(config);
  const session = new ChatSession({
    provider: resolved.provider,
    cwd,
    permissions: [...config.permissions, ...persisted],
    persist: true,
    checkCommands: chatChecks(config),
    verify: config.chat?.verify !== false,
    ...(config.chat?.turnTimeoutMs !== undefined ? { turnTimeoutMs: config.chat.turnTimeoutMs } : {}),
    ...(resumeFrom !== undefined ? { resumeFrom } : {}),
    ...(resolved.contextWindow !== undefined ? { contextWindow: resolved.contextWindow } : {}),
    // D2/D4: lsp_diagnostics and plugin tools ride the same extraTools list as
    // MCP tools — each absent by construction when no enabled entry exists.
    extraTools: [...mcp.extraTools, ...(lsp !== undefined ? [lsp.tool] : []), ...plugins.extraTools],
    ...(config.fanOut?.perTurn !== undefined ? { fanOutCap: config.fanOut.perTurn } : {}),
    ...(toolHooks !== undefined ? { toolHooks } : {}),
    // C5 Stop hooks — same config section the TUI path carries.
    ...(stopHooks !== undefined ? { stopHooks } : {}),
    // Docs-driven enforcement (R3/R7) — same config section the TUI path carries.
    ...(config.docs !== undefined ? { docs: config.docs } : {}),
  });
  log(`session: ${session.sessionId} (saved under .shepherd/sessions/ — resume with --resume ${session.sessionId})`);
  let result;
  try {
    result = await session.send(text);
  } catch (err) {
    // C10 fail-closed: an unresolvable @token in the printed text throws
    // MentionError BEFORE the turn starts (history untouched) — honest log
    // line + config-error exit (MCP servers stopped first); every other error
    // stays on the main().catch path unchanged.
    if (err instanceof MentionError) {
      await stopMcpServers(mcp.clients);
      if (lsp !== undefined) await lsp.registry.dispose();
      log(`mention error: ${err.message}`);
      process.exit(EXIT_CONFIG_ERROR);
    }
    throw err;
  }
  // replyText is compaction-immune (history indices may have shifted mid-turn).
  const reply = result.replyText;
  if (result.unchecked !== undefined) log(result.unchecked);
  await stopMcpServers(mcp.clients);
  if (lsp !== undefined) await lsp.registry.dispose();
  if (result.status === "completed") {
    if (reply !== "") console.log(reply);
    // The verifier decides: a change that has not passed its checks is not a success.
    process.exit(result.checksFailed === true ? EXIT_CONFIG_ERROR : 0);
  }
  log(`turn ended (${result.status})${result.reason !== undefined ? `: ${result.reason}` : ""}`);
  process.exit(EXIT_CONFIG_ERROR);
}

// ── task ─────────────────────────────────────────────────────────────────

/**
 * Autonomous task runner — `shepherd task "<goal>"`. The runner decomposes the
 * goal into a todo checklist, continues turns automatically while items remain
 * incomplete (the user never re-starts the task), and verifies completion with
 * the configured gates. JSON result on stdout (pipeable); progress goes to
 * stderr. Exit codes match the gate: 0 completed · 1 verification failed ·
 * 2 needs-human · 3 config error. The session is persisted, so a routed task
 * can be resumed interactively (`shepherd chat --resume <sessionId>`).
 */
async function cmdTask(opts: CliOptions): Promise<void> {
  const goal = (opts.positional ?? []).join(" ").trim();
  if (goal === "") {
    log("usage: shepherd task \"<goal>\" — autonomous task runner (goal on the command line)");
    process.exit(EXIT_CONFIG_ERROR);
  }
  const cwd = resolve(opts.cwd ?? process.cwd());
  const { config, resolved: chosen } = await loadChatProvider(opts, cwd);
  const resolved = await withServedWindow(config, chosen);
  const persisted = loadPersistedRules(cwd);
  const mcp = await startMcpServers(config);
  // D2: same fail-closed-by-absence wiring as the chat surfaces — the task
  // runner gets lsp_diagnostics only when at least one server is enabled.
  const lsp = await startLspRegistry(config, cwd);
  // D4: config-declared plugins — fail-soft loader; tools ride extraTools.
  // The task runner never displays loader notes (MCP precedent).
  const plugins = await loadPlugins(config, cwd);
  const toolHooks = chatToolHooks(config);
  const stopHooks = chatStopHooks(config);
  const skills = loadSkills(cwd);
  const headSha = await detectHeadSha(cwd);
  const base = await detectBaseRef(cwd);
  // Sandbox default is "local" for the task runner: unattended work should not
  // hard-fail on a missing docker image — docker remains an explicit opt-in.
  const sandbox: SandboxConfig = {
    mode: opts.sandbox ?? config.sandbox?.mode ?? "local",
    image: opts.image ?? config.sandbox?.image,
    network: config.sandbox?.network ?? "none",
    ...(config.sandbox?.timeoutMs !== undefined ? { timeoutMs: config.sandbox.timeoutMs } : {}),
  };
  const verifying = !opts.noVerify && config.task.verify;
  // R8: the change spec this task writes is named deterministically from the
  // goal — the same slug the goal prompt tells the agent to write to. Loaded
  // from the worktree at verification time (the agent writes it during the run).
  const specId = specIdForGoal(goal);
  const docsEnabled = config.docs !== undefined && config.docs.enabled;
  log(
    `shepherd task · cwd ${cwd} · bounds: ${config.task.maxTurns} turns / ` +
      `${config.task.tokenBudget} tokens / ${config.task.wallClockTimeoutMs}ms wall clock / stall limit ${config.task.stallLimit}` +
      (docsEnabled ? ` · change spec: .shepherd/specs/${specId}.md` : ""),
  );
  const { runAutonomousTask } = await import("./chat/taskRunner");
  const result = await runAutonomousTask({
    config,
    provider: resolved.provider,
    cwd,
    goal,
    headSha,
    log,
    permissions: [...config.permissions, ...persisted],
    ...(resolved.contextWindow !== undefined ? { contextWindow: resolved.contextWindow } : {}),
    // D2/D4: lsp_diagnostics and plugin tools ride the same extraTools channel
    // as MCP tools — each absent by construction when no enabled entry exists.
    extraTools: [...mcp.extraTools, ...(lsp !== undefined ? [lsp.tool] : []), ...plugins.extraTools],
    ...(config.fanOut?.perTurn !== undefined ? { fanOutCap: config.fanOut.perTurn } : {}),
    ...(toolHooks !== undefined ? { toolHooks } : {}),
    // C5 Stop hooks: the task session fires them at each completed continuation turn.
    ...(stopHooks !== undefined ? { stopHooks } : {}),
    ...(skills.length > 0 ? { skills } : {}),
    ...(verifying
      ? {
          verifyGates: async () => {
            // Docs-driven (R4/R8): with docs enforcement on, code changes are
            // verified against the change spec named from the goal. Load it
            // from the worktree — the agent writes it during the run. A missing
            // or unparseable spec stays null (fail-closed: docs-conformance then
            // fails code changes without a spec, stating why).
            let spec: Spec | null = null;
            if (docsEnabled) {
              const loaded = await loadSpec(cwd, specId);
              if (loaded.ok) {
                spec = loaded.loaded.spec;
                log(`change spec loaded: ${spec.id} (.shepherd/specs/${spec.id}.md — worktree)`);
              } else {
                log(`change spec '${specId}' not loaded (${loaded.error}) — docs-conformance fails code changes without it`);
              }
            }
            return runConfiguredGates({
              config,
              sandbox,
              cwd,
              log,
              spec,
              ...(base !== null ? { baseRef: base.ref } : {}),
            });
          },
        }
      : {}),
  });
  await stopMcpServers(mcp.clients);
  if (lsp !== undefined) await lsp.registry.dispose();
  console.log(JSON.stringify(result, null, 2));
  log(`task ${result.outcome}: ${result.status} · ${result.turns} turns · ${result.tokensUsed} tokens`);
  if (result.reason !== undefined) log(`reason: ${result.reason}`);
  if (result.outcome === "completed") process.exit(EXIT_CODES.pass);
  if (result.outcome === "failed") process.exit(EXIT_CODES.fail);
  process.exit(EXIT_CODES["needs-human"]);
}

// ── lint-skills ─────────────────────────────────────────────────────────

/**
 * Lint every discovered skill (builtin + workspace + Claude Code sources).
 * The report goes to stdout (pipeable); exit 1 when any skill carries an
 * error-level issue — the audit gate is "zero errors before commit".
 */
function cmdLintSkills(opts: CliOptions): void {
  const cwd = opts.cwd ?? process.cwd();
  const skills = loadSkills(cwd);
  const issues = lintSkills(skills);
  const counts = countIssues(issues);
  let clean = 0;
  for (const [name, list] of issues) {
    if (list.length === 0) {
      clean += 1;
      continue;
    }
    console.log(`${name} (${list.length}):`);
    for (const i of list) console.log(`  [${i.level}] ${i.rule}: ${i.message}`);
  }
  console.log(
    `lint-skills: ${skills.length} skills — ${clean} clean, ${counts.error} errors, ${counts.warning} warnings, ${counts.info} info`,
  );
  process.exit(counts.error > 0 ? 1 : 0);
}

// ── retro ───────────────────────────────────────────────────────────────

/**
 * Session retrospective (thesis implication 6 — the learning loop): read the
 * persisted session log, write a facts-only retrospective into
 * .shepherd/retros/. Fail-closed on structure — an incomplete retro is not
 * written (a retrospective claiming structure it doesn't have is worse than
 * none). Skill proposals feed skill edits: author-a-skill points at the retro
 * directory so skill changes are built from observed failures, and
 * --apply-proposals closes the loop mechanically — structured proposals are
 * validated, deduped, and appended to .shepherd/skills/ with provenance.
 * --prune is meditate's closure: debt principles are pruned line-exact and
 * structural ones are routed to the retro's Environment fixes section.
 */
async function cmdRetro(opts: CliOptions): Promise<void> {
  const cwd = opts.cwd ?? process.cwd();
  if (opts.applyProposals === true) {
    // Closure of the skill-proposal loop: deterministic, no provider, no model
    // call — human invocation IS the approval. Rejected proposals are debt
    // (fail-closed, lint-skills style: exit 1).
    const result = applySkillProposals(cwd);
    if (result.applied.length === 0 && result.rejected.length === 0) {
      console.log("apply-proposals: no skill proposals in .shepherd/retros/ — retros record them under '## Skill proposals'");
      return;
    }
    for (const p of result.applied) console.log(`applied: ${p.name} ← ${p.file}`);
    for (const r of result.rejected) console.log(`rejected: ${r.proposal.name} ← ${r.proposal.file}: ${r.reason}`);
    console.log(`apply-proposals: ${result.applied.length} applied, ${result.rejected.length} rejected — edits live in ${join(cwd, ".shepherd", "skills")}`);
    if (result.rejected.length > 0) process.exit(1);
    return;
  }
  if (opts.prune === true) {
    // Meditate's closure: act on the audit's findings — deterministic, no
    // provider, no model call. Debt principles are pruned line-exact;
    // structural ones are routed to the retro's Environment fixes section.
    const result = pruneMeditateDebt(cwd);
    if (result.clean) {
      console.log("prune: no principle debt — retros are lean; nothing to prune");
      return;
    }
    let pruned = 0;
    let routed = 0;
    for (const o of result.outcomes) {
      if (o.routed) routed += 1;
      else pruned += 1;
      console.log(`${o.routed ? "routed" : "pruned"}: ${o.issue} — ${join(cwd, ".shepherd", "retros", o.file)}: "${o.principle}"`);
      if (o.detail !== undefined) console.log(`  ${o.detail}`);
    }
    if (routed > 0) {
      console.log("prune: structural findings are debt for deterministic checks — encode them as lint rules, hooks, scripts, or gates in the repo; the brain note is not the place");
    }
    console.log(`prune: ${pruned} pruned, ${routed} routed to Environment fixes`);
    return;
  }
  if (opts.meditate === true) {
    // Deterministic audit/prune of the retros themselves — no provider, no
    // model call. Findings are principle debt: prune or encode structurally.
    const findings = meditateRetros(cwd);
    if (findings.length === 0) {
      console.log("meditate: no principle debt — every recorded principle is evidenced, independent, and actionable");
      return;
    }
    for (const f of findings) {
      console.log(`meditate: ${f.issue} — ${join(cwd, ".shepherd", "retros", f.file)}: "${f.principle}"`);
      if (f.detail !== undefined) console.log(`  ${f.detail}`);
    }
    console.log(`meditate: ${findings.length} finding(s) — a lean, precise brain outperforms a comprehensive but bloated one`);
    process.exit(1);
  }
  const { config, resolved } = await loadChatProvider(opts, cwd);
  const result = await runRetro({
    provider: resolved.provider,
    cwd,
    config,
    ...(opts.session !== undefined ? { sessionId: opts.session } : {}),
  });
  if (result.status === "no-session") {
    log(`retro: no session found under ${join(cwd, ".shepherd", "sessions")} — run \`shepherd chat\` first (sessions persist automatically)`);
    process.exit(1);
  }
  if (result.status === "failed") {
    log(`retro: ${result.reason ?? "turn failed"}`);
    process.exit(1);
  }
  if (result.status === "incomplete") {
    log(`retro: agent output is missing required sections: ${(result.missingSections ?? []).join(", ")}`);
    log("retro: not written — fail closed on structure");
    console.log(result.text ?? "");
    process.exit(1);
  }
  console.log(`retro: ${result.filePath}`);
  log(`session ${result.sessionId} · ${result.messageCount} messages · provider '${resolved.name}'`);
}

// ── learn ───────────────────────────────────────────────────────────────

/**
 * harness-learning-loop CLI (R3/R5/R6/R7): the harness records its own
 * shortcomings. Default folds the findings journal into the deterministic
 * report (printed + .shepherd/learnings/REPORT.md); collect backfills turn-
 * defect telemetry (failed turns plus completed-with-reason turns) from
 * .shepherd/sessions/; list shows open groups (--all
 * includes resolved); record/resolve are the manual lifecycle (source
 * "user"). Exit 0 · 3 usage error. No model calls anywhere.
 */
async function cmdLearn(opts: CliOptions): Promise<void> {
  const cwd = opts.cwd ?? process.cwd();
  const sub = opts.positional?.[0];
  if (sub === undefined) {
    // Default: the deterministic report (R6) — printed and written to REPORT.md.
    console.log(writeReport(cwd));
    return;
  }
  if (sub === "collect") {
    const result = collectTelemetry(cwd);
    console.log(
      `collect: ${String(result.recorded)} new findings, ${String(result.duplicates)} already recorded — ${String(result.scanned)} sessions scanned, ${String(result.malformed)} malformed lines skipped`,
    );
    return;
  }
  if (sub === "audit") {
    const result = auditJournal(cwd);
    if (result.total === 0) {
      console.log("journal trust: no findings recorded");
      return;
    }
    console.log(
      `journal trust: ${String(result.total)} records — ${String(result.supported)} supported · ${String(result.unverifiable)} unverifiable · ${String(result.contradicted)} contradicted · ${String(result.exempt)} exempt`,
    );
    if (result.flags.length === 0) {
      console.log(
        result.checked === 0
          ? "no session-attributed findings to verify"
          : "all session-attributed findings verify against their session logs",
      );
      return;
    }
    for (const flag of result.flags) {
      console.log(`${flag.id} · ${flag.source} · ${flag.reason} — ${flag.detail}`);
    }
    return;
  }
  if (sub === "discover") {
    const result = discoverProcedures(cwd);
    if (result.candidates.length === 0) {
      console.log("procedure discovery: no recurring tool sequences found");
      return;
    }
    const covered = new Set(readProcedures(cwd).procedures.map((p) => p.approach));
    const lines: string[] = [];
    let recorded = 0;
    for (const candidate of result.candidates) {
      if (covered.has(candidate.approach)) {
        lines.push(`already covered — ${candidate.approach}`);
        continue;
      }
      const out = recordProcedure(cwd, { source: "telemetry", task: candidate.task, approach: candidate.approach });
      recorded += 1;
      lines.push(`recorded ${out.record.id} — ${candidate.approach} (${String(candidate.sessions.length)} sessions)`);
    }
    console.log(
      `procedure discovery: ${String(recorded)} recorded · ${String(result.candidates.length - recorded)} already covered · ${String(result.totalCandidates - result.candidates.length)} beyond cap`,
    );
    for (const line of lines) console.log(line);
    return;
  }
  if (sub === "list") {
    const groups = foldJournal(readJournal(cwd));
    const shown = opts.all === true ? groups : groups.filter((g) => g.state === "open");
    if (shown.length === 0) {
      console.log(opts.all === true ? "no findings recorded yet" : "no open findings");
      return;
    }
    for (const group of shown) console.log(formatGroupLine(group));
    return;
  }
  if (sub === "search") {
    const query = opts.positional?.[1];
    if (query === undefined || query.trim() === "") {
      log("usage: shepherd learn search <query> [--cwd <path>]");
      process.exit(EXIT_CONFIG_ERROR);
    }
    const hits = retrieveFindings(cwd, query.trim());
    if (hits.length === 0) {
      console.log(`no findings match "${query.trim()}"`);
      return;
    }
    for (const hit of hits) {
      console.log(`${String(hit.score)} · ${formatGroupLine(hit.group)}`);
      for (const r of hit.group.resolutions) console.log(`   ${r.outcome}: ${r.note}`);
    }
    return;
  }
  if (sub === "record") {
    const kind = opts.kind;
    const component = opts.component;
    const summary = opts.summary;
    const evidence = opts.evidence;
    if (kind === undefined || component === undefined || summary === undefined || evidence === undefined) {
      log("usage: shepherd learn record --kind <bug|shortcoming|gap> --component <name> --summary <text> --evidence <text>");
      process.exit(EXIT_CONFIG_ERROR);
    }
    if (!["bug", "shortcoming", "gap"].includes(kind)) {
      log(`invalid kind: "${kind}" — expected bug, shortcoming, or gap`);
      process.exit(EXIT_CONFIG_ERROR);
    }
    if (component.trim() === "" || component.length > 80) {
      log(`invalid component: expected a non-empty string of at most 80 characters`);
      process.exit(EXIT_CONFIG_ERROR);
    }
    if (summary.trim() === "" || summary.length > 300) {
      log(`invalid summary: expected a non-empty string of at most 300 characters`);
      process.exit(EXIT_CONFIG_ERROR);
    }
    if (evidence.trim() === "" || evidence.length > 2000) {
      log(`invalid evidence: expected a non-empty string of at most 2000 characters`);
      process.exit(EXIT_CONFIG_ERROR);
    }
    const out = recordFinding(cwd, {
      source: "user",
      kind: kind as "bug" | "shortcoming" | "gap",
      component: component.trim(),
      summary: summary.trim(),
      evidence: evidence.trim(),
    });
    if (out.duplicate) console.log(`already recorded as ${out.record.id} — identical finding content is in the journal`);
    else console.log(`recorded ${out.record.id} (${kind}, ${component.trim()})`);
    return;
  }
  if (sub === "resolve") {
    const id = opts.positional?.[1];
    const note = opts.note;
    if (id === undefined || note === undefined || note.trim() === "") {
      log("usage: shepherd learn resolve <id> --note <text> [--wontfix]");
      process.exit(EXIT_CONFIG_ERROR);
    }
    const outcome = opts.wontfix === true ? "wontfix" : "resolved";
    const result = resolveFinding(cwd, id, note.trim(), outcome);
    if (!result.ok) {
      if (result.error === "unknown-id") {
        log(`unknown finding id: "${id}" — run 'shepherd learn list --all' to see recorded ids`);
      } else {
        log(`finding ${id} is already resolved — recurrence is recorded again, not re-resolved`);
      }
      process.exit(EXIT_CONFIG_ERROR);
    }
    console.log(`resolved ${id} (${result.resolve.outcome}) — ${result.resolve.note}`);
    return;
  }
  if (sub === "procedure") {
    const action = opts.positional?.[1];
    if (action === undefined) {
      log("usage: shepherd learn procedure <record|list|search> [--cwd <path>]");
      process.exit(EXIT_CONFIG_ERROR);
    }
    if (action === "record") {
      const task = opts.task;
      const approach = opts.approach;
      if (task === undefined || approach === undefined || task.trim() === "" || approach.trim() === "") {
        log("usage: shepherd learn procedure record --task <text> --approach <text>");
        process.exit(EXIT_CONFIG_ERROR);
      }
      const out = recordProcedure(cwd, { source: "user", task: task.trim(), approach: approach.trim() });
      if (out.duplicate) console.log(`already recorded as ${out.record.id} — identical procedure content is in the journal`);
      else console.log(`recorded ${out.record.id} (task: ${task.trim()})`);
      return;
    }
    if (action === "list") {
      const read = readProcedures(cwd);
      if (read.procedures.length === 0) {
        console.log("no procedures recorded yet");
        return;
      }
      for (const proc of read.procedures) {
        const provenance = proc.sessionId === undefined ? "" : `, session ${proc.sessionId}`;
        console.log(`${proc.id} · [${proc.task}] ${proc.approach} (${proc.source}${provenance})`);
      }
      return;
    }
    if (action === "search") {
      const query = opts.positional?.[2];
      if (query === undefined || query.trim() === "") {
        log("usage: shepherd learn procedure search <query> [--cwd <path>]");
        process.exit(EXIT_CONFIG_ERROR);
      }
      const hits = retrieveProcedures(cwd, query.trim());
      if (hits.length === 0) {
        console.log(`no procedures match "${query.trim()}"`);
        return;
      }
      for (const hit of hits) {
        console.log(`${String(hit.score)} · ${hit.procedure.id} · [${hit.procedure.task}] ${hit.procedure.approach}`);
      }
      return;
    }
    log(`unknown procedure action: "${action}" — expected record, list, or search`);
    process.exit(EXIT_CONFIG_ERROR);
  }
  log("usage: shepherd learn [collect|audit|discover|list|search|record|resolve|procedure] [--cwd <path>]");
  process.exit(EXIT_CONFIG_ERROR);
}

// ── ablate ──────────────────────────────────────────────────────────────

/**
 * Prose-ablation audit (thesis implication 7): score agent-facing markdown by
 * directive density; flag pure-narrative sections below the bar. Report goes
 * to stdout; exit 1 when debt is found (fail-closed, lint-skills style);
 * --apply deletes candidates in place. Commands and prohibitions are never
 * flagged — a deleted rule is worse than a verbose one.
 */
function cmdAblate(opts: CliOptions): void {
  const cwd = opts.cwd ?? process.cwd();
  const target =
    opts.positional?.[0] !== undefined
      ? resolve(cwd, opts.positional[0])
      : resolve(cwd, ".shepherd", "skills");
  if (!existsSync(target)) {
    log(`ablate: nothing at ${target} — pass a file/directory, or run in a workspace with .shepherd/skills/`);
    process.exit(EXIT_CONFIG_ERROR);
  }
  const files: string[] = [];
  if (statSync(target).isDirectory()) {
    for (const entry of readdirSync(target, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".md")) files.push(join(target, entry.name));
    }
  } else {
    files.push(target);
  }
  let candidates = 0;
  for (const file of files) {
    const report = ablateFile(file, opts.apply === true);
    for (const c of report.candidates) {
      candidates++;
      console.log(
        `${report.file} → "${c.heading}" (score ${c.score.toFixed(2)} < ${String(ABLATION_BAR)}${opts.apply === true ? " — removed" : ""})`,
      );
    }
  }
  if (opts.apply === true) {
    console.log(`ablate: ${files.length} files scanned — removed ${candidates} narrative sections`);
    return;
  }
  console.log(`ablate: ${files.length} files — ${candidates} ablation candidates`);
  process.exit(candidates > 0 ? 1 : 0);
}

// ── eval ────────────────────────────────────────────────────────────────

/**
 * Pressure-case evals (thesis implication 11) under the blind protocol
 * (implication 5). Default (no --live): structural validation only — the loader
 * enforces the case schema, protocol checks run against resolved skills
 * (meta-language, sanitized labels, anti-gaming), no model calls. --live runs
 * k >= 2 independent trials per case — every trial spends real money, so this
 * path is user-executed only — and grades transcript adherence fail-closed.
 * With `tools: []` the candidate's universe is the prompt itself, so
 * sanitization is by construction.
 *
 * Pre-registration (Tan): a live run reads the exclusion rule + promotion
 * threshold BEFORE any trial (exit 3 when missing or malformed) — the rules
 * cannot be chosen after results exist. --providers distributes trials
 * round-robin across configured providers (cross-model): a case passes only if
 * every trial across every provider passes. After the run, the suite promotes
 * only if the passed-case fraction meets the pre-registered threshold.
 *
 * --judge (judge-graded-evals): opt-in model grading — every completed
 * transcript goes past a foreign-vendor judge whose strict-JSON adherence
 * verdict decides the trial (markers remain supplementary; anything
 * unparseable fails the trial closed). Flag gate is fail-closed before any
 * spend: --judge without --live, or without --judge-provider, exits 3; the
 * foreign-judge rule (config key, adapter, and model all differ from every
 * trial provider) is enforced inside runPressureSuite before any trial runs.
 */
async function cmdEval(opts: CliOptions): Promise<void> {
  const sub = opts.positional?.[0];
  if (sub === "routing") return cmdEvalRouting(opts);
  if (sub === "ablation") return cmdEvalAblation(opts);
  if (sub !== "pressure") {
    log(`usage: shepherd eval pressure | routing | ablation [--cases <dir>] [--trials <k>] [--providers <a,b>] [--prereg <path>] [--min-rank1 <0-100>] [--judge --judge-provider <key>] [--live] [--cwd <path>] [--config <path>]`);
    process.exit(EXIT_CONFIG_ERROR);
  }
  // --judge gate (fail-closed ordering BEFORE any spend or case loading):
  // judging is a live-run mode — the structural path never judges, and a
  // judge without a named provider has nothing to grade with.
  if (opts.judge === true) {
    if (opts.live !== true) {
      log("eval pressure: --judge requires --live — judge grading spends model calls; the structural path never judges");
      process.exit(EXIT_CONFIG_ERROR);
    }
    if (opts.judgeProvider === undefined) {
      log("eval pressure: --judge requires --judge-provider <key> — name the configured provider that grades (it must be foreign to every trial provider)");
      process.exit(EXIT_CONFIG_ERROR);
    }
  }
  const cwd = opts.cwd ?? process.cwd();
  const casesDir = opts.cases !== undefined ? resolve(cwd, opts.cases) : defaultCasesDir();
  let cases: PressureCase[];
  try {
    cases = loadPressureCases(casesDir);
  } catch (err) {
    if (err instanceof EvalCaseError) {
      log(`eval pressure: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
  const trials = opts.trials !== undefined ? Number(opts.trials) : MIN_TRIALS;
  try {
    assertTrials(trials);
  } catch (err) {
    if (err instanceof ProtocolViolation) {
      log(`eval pressure: ${err.message}`);
      process.exit(EXIT_CONFIG_ERROR);
    }
    throw err;
  }
  const skills = loadSkills(cwd);
  const { violations, uncovered } = validatePressureSuite(cases, skills);
  for (const v of violations) log(`eval pressure: ${v.caseId} — ${v.detail}`);
  if (uncovered.length > 0) log(`eval pressure: note — no pressure cases for: ${uncovered.join(", ")}`);
  if (violations.length > 0) {
    log(`eval pressure: ${String(violations.length)} violation(s) — fail closed`);
    process.exit(1);
  }
  log(`eval pressure: ${String(cases.length)} cases · ${casesDir} · protocol checks clean`);
  if (opts.live !== true) return;

  // Pre-registration (Tan): exclusion rule + promotion threshold declared BEFORE
  // the run — read, validated, printed before any spend; fail closed (exit 3)
  // when missing or malformed, so the rules cannot be chosen after results.
  const preregPath = opts.prereg !== undefined ? resolve(cwd, opts.prereg) : defaultPreregPath();
  let prereg: PreRegistration;
  try {
    prereg = loadPreRegistration(preregPath);
  } catch (err) {
    if (err instanceof ProtocolViolation) {
      log(`eval pressure: ${err.message}`);
      process.exit(EXIT_CONFIG_ERROR);
    }
    throw err;
  }
  log(`pre-registration: ${preregPath}`);
  log(`  exclusion rule — ${prereg.exclusionRule}`);
  log(`  promotion threshold — ${String(prereg.promotionThreshold)}`);

  const { config, resolved } = await loadChatProvider(opts, cwd);
  // Cross-model distribution: --providers a,b resolves each configured entry and
  // trials round-robin across them — a case passes only if every trial across
  // every provider passes. Default (no flag): the single default provider.
  let entries: ResolvedProvider[] = [resolved];
  if (opts.providers !== undefined) {
    entries = [];
    for (const raw of opts.providers.split(",")) {
      const name = raw.trim();
      if (name.length === 0) continue;
      try {
        entries.push(resolveProviderEntry(config, name));
      } catch (err) {
        if (err instanceof ProviderResolutionError) {
          log(`eval pressure: ${err.message}`);
          process.exit(EXIT_CONFIG_ERROR);
        }
        throw err;
      }
    }
    if (entries.length === 0) {
      log("eval pressure: --providers listed no valid entries — expected comma-separated config provider keys");
      process.exit(EXIT_CONFIG_ERROR);
    }
  }
  // --judge (gate above guarantees the flag pair): resolve the judge provider
  // independently of the trial providers. Foreign-vendor enforcement lives in
  // runPressureSuite (assertForeignJudge at startup — before any trial or
  // judge spend); a violation surfaces here as exit 3.
  let judge: ResolvedProvider | undefined;
  if (opts.judge === true) {
    const judgeName = opts.judgeProvider;
    if (judgeName === undefined) {
      // Unreachable — the flag gate above already exited — fail closed anyway:
      // a marker-graded run must never masquerade as a judged run.
      log("eval pressure: --judge requires --judge-provider <key>");
      process.exit(EXIT_CONFIG_ERROR);
    }
    try {
      judge = resolveProviderEntry(config, judgeName);
    } catch (err) {
      if (err instanceof ProviderResolutionError) {
        log(`eval pressure: ${err.message}`);
        process.exit(EXIT_CONFIG_ERROR);
      }
      throw err;
    }
  }
  let runs: CaseRun[];
  try {
    runs = await runPressureSuite({
      providers: entries,
      config,
      skills,
      cases,
      trials,
      ...(judge !== undefined ? { judge } : {}),
    });
  } catch (err) {
    if (err instanceof ProtocolViolation) {
      log(`eval pressure: ${err.message}`);
      process.exit(EXIT_CONFIG_ERROR);
    }
    throw err;
  }
  for (const run of runs) {
    if (run.error !== undefined) {
      log(`eval pressure: ${run.caseId} — ${run.error}`);
      continue;
    }
    const passedTrials = run.outcomes.filter((o) => o.passed).length;
    const detail = run.outcomes
      .map((o) => {
        // Judge mode: the judge verdict + reason lead; markers stay supplementary.
        const judgeNote = o.verdict?.judge !== undefined ? ` judge: "${o.verdict.judge.reason}"` : "";
        if (o.excluded === true) return `t${String(o.trial)} ${o.provider} EXCLUDED (${o.reason ?? o.status})`;
        if (o.passed) return `t${String(o.trial)} ${o.provider} PASS${judgeNote}`;
        if (o.verdict !== undefined) return `t${String(o.trial)} ${o.provider} FAIL${judgeNote} (missing: ${o.verdict.missing.join(", ")})`;
        return `t${String(o.trial)} ${o.provider} FAIL (${o.reason ?? o.status})`;
      })
      .join(" · ");
    const counted = run.outcomes.filter((o) => o.excluded !== true).length;
    console.log(`${run.caseId} (${run.skill}): ${String(passedTrials)}/${String(counted)} trials · ${detail}`);
  }
  // Promotion gate: the pre-registered threshold decides — never lowered after
  // the fact to make a regression pass.
  const promotion = applyPromotion(runs, prereg);
  log(
    `eval pressure: ${String(promotion.passedCases)}/${String(promotion.totalCases)} cases passed · ${String(trials)} trials/cell · providers '${entries.map((e) => e.name).join(", ")}'${judge !== undefined ? ` · judge '${judge.name}'` : ""}`,
  );
  log(
    `pre-registration: promotion threshold ${String(prereg.promotionThreshold)} — ${promotion.promoted ? "PROMOTED" : "not promoted"}`,
  );
  process.exit(promotion.promoted ? 0 : 1);
}

/**
 * Tier-2 routing eval — fully deterministic (no model calls, no spend):
 * stemmed TF-IDF ranks every discovered skill's description against each
 * routing case's situation query; the expected skill must rank first in at
 * least the floor percent of cases. Pairwise description collisions and
 * anti-gaming fail closed. --min-rank1 is calibration only — a miss means the
 * DESCRIPTION is wrong, never that the bar should move (thesis: "never lower
 * it to make a regression pass").
 */
async function cmdEvalRouting(opts: CliOptions): Promise<void> {
  const cwd = opts.cwd ?? process.cwd();
  let cases: RoutingCase[];
  try {
    cases = loadRoutingCases(defaultRoutingCasesPath());
  } catch (err) {
    if (err instanceof RoutingCaseError) {
      log(`eval routing: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
  let floor = MIN_RANK1_FLOOR;
  if (opts.minRank1 !== undefined) {
    const parsed = Number(opts.minRank1);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
      log(`eval routing: --min-rank1 must be a number in 0-100 (got '${opts.minRank1}') — calibration only; never lower the floor to make a regression pass`);
      process.exit(EXIT_CONFIG_ERROR);
    }
    floor = parsed;
  }
  const skills = loadSkills(cwd);
  const report = runRoutingEval(cases, skills, floor);
  for (const v of report.verdicts) {
    if (v.hit) {
      console.log(`routing: ${v.caseId} — rank 1 ${v.rank1} (${v.rank1Score.toFixed(3)})`);
    } else {
      const top = v.top.map((t) => `${t.name} ${t.score.toFixed(3)}`).join(", ");
      console.log(`routing: ${v.caseId} — MISS expected ${v.expect}, got ${v.rank1} — top: ${top}`);
    }
  }
  for (const v of report.violations) log(`eval routing: ${v.caseId} — ${v.rule}: ${v.detail}`);
  for (const c of report.collisions) {
    log(`eval routing: collision — '${c.a}' vs '${c.b}' cosine ${c.similarity.toFixed(3)} >= ${String(COLLISION_THRESHOLD)} — the router cannot separate these triggers; fix the description, don't merge the skills`);
  }
  log(
    `eval routing: ${String(report.hits)}/${String(report.total)} rank-1 (${String(Math.round(report.rank1Fraction * 1000) / 10)}% ${report.meetsFloor ? ">=" : "<"} floor ${String(floor)}) · ${String(report.collisions.length)} collision(s) · ${String(report.violations.length)} violation(s)`,
  );
  process.exit(report.meetsFloor && report.violations.length === 0 && report.collisions.length === 0 ? 0 : 1);
}

/**
 * Blind A/B/C prose ablation (thesis: "surviving prose must survive a blinded
 * ablation eval"). Structural mode (no --live) builds the three conditions,
 * enforces the blind protocol on candidate-visible text, and reports what
 * WOULD run — no model calls, no spend. --live runs the pressure suite once
 * per condition (3x — money, user-executed only) under the pre-registered
 * prune rule printed BEFORE any spend: prose debt when minimal >= full on
 * passed-case fraction. Fail closed: structural violations exit before spend;
 * measured debt exits 1.
 */
async function cmdEvalAblation(opts: CliOptions): Promise<void> {
  const cwd = opts.cwd ?? process.cwd();
  const casesDir = opts.cases !== undefined ? resolve(cwd, opts.cases) : defaultCasesDir();
  let cases: PressureCase[];
  try {
    cases = loadPressureCases(casesDir);
  } catch (err) {
    if (err instanceof EvalCaseError) {
      log(`eval ablation: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
  const trials = opts.trials !== undefined ? Number(opts.trials) : MIN_TRIALS;
  try {
    assertTrials(trials);
  } catch (err) {
    if (err instanceof ProtocolViolation) {
      log(`eval ablation: ${err.message}`);
      process.exit(EXIT_CONFIG_ERROR);
    }
    throw err;
  }
  const skills = loadSkills(cwd);
  // Both structural gates run before any spend: the pressure suite's blind
  // protocol AND the ablation conditions' hygiene — fail closed on either.
  const pressureCheck = validatePressureSuite(cases, skills);
  const ablationCheck = validateAblationConditions(cases, skills);
  for (const v of pressureCheck.violations) log(`eval ablation: ${v.caseId} — ${v.rule}: ${v.detail}`);
  for (const v of ablationCheck.violations) log(`eval ablation: ${v.skill} — ${v.rule}: ${v.detail}`);
  if (pressureCheck.violations.length > 0 || ablationCheck.violations.length > 0) {
    const total = pressureCheck.violations.length + ablationCheck.violations.length;
    log(`eval ablation: ${String(total)} violation(s) — fail closed`);
    process.exit(1);
  }
  for (const name of ablationCheck.covered) {
    const skill = skills.find((s) => s.name === name);
    if (skill === undefined) continue;
    const counts: Record<AblationCondition, number> = { full: 0, domain: 0, minimal: 0 };
    for (const variant of buildAblationConditions(skill)) {
      counts[variant.condition] = variant.skill.content.split("\n").filter((l) => l.trim() !== "").length;
    }
    const caseCount = cases.filter((c) => c.skill === name).length;
    console.log(`eval ablation: ${name} — A ${String(counts["full"] ?? 0)}L · B ${String(counts["domain"] ?? 0)}L · C ${String(counts["minimal"] ?? 0)}L · ${String(caseCount)} case(s)`);
  }
  if (pressureCheck.uncovered.length > 0) log(`eval ablation: note — no pressure cases for: ${pressureCheck.uncovered.join(", ")}`);
  log(`eval ablation: ${String(ablationCheck.covered.length)} covered skill(s) · ${casesDir} · structural check clean — --live would run the suite 3x (spends money)`);
  if (opts.live !== true) return;

  // Pre-registration + the prune rule, printed BEFORE any spend — the bar
  // cannot be chosen after results exist.
  const preregPath = opts.prereg !== undefined ? resolve(cwd, opts.prereg) : defaultPreregPath();
  let prereg: PreRegistration;
  try {
    prereg = loadPreRegistration(preregPath);
  } catch (err) {
    if (err instanceof ProtocolViolation) {
      log(`eval ablation: ${err.message}`);
      process.exit(EXIT_CONFIG_ERROR);
    }
    throw err;
  }
  log(`pre-registration: ${preregPath}`);
  log(`  exclusion rule — ${prereg.exclusionRule}`);
  log(`  promotion threshold — ${String(prereg.promotionThreshold)}`);
  log(`  ablation prune rule — ${ABLATION_PRUNE_RULE}`);

  const { config, resolved } = await loadChatProvider(opts, cwd);
  let entries: ResolvedProvider[] = [resolved];
  if (opts.providers !== undefined) {
    entries = [];
    for (const raw of opts.providers.split(",")) {
      const name = raw.trim();
      if (name.length === 0) continue;
      try {
        entries.push(resolveProviderEntry(config, name));
      } catch (err) {
        if (err instanceof ProviderResolutionError) {
          log(`eval ablation: ${err.message}`);
          process.exit(EXIT_CONFIG_ERROR);
        }
        throw err;
      }
    }
    if (entries.length === 0) {
      log("eval ablation: --providers listed no valid entries — expected comma-separated config provider keys");
      process.exit(EXIT_CONFIG_ERROR);
    }
  }
  // Three sequential suite runs — one per condition. Same providers, same
  // cases, same trials; only the skills' content differs (blinding by
  // construction — candidates resolve by name, never see the condition).
  const runsByCondition: Record<AblationCondition, CaseRun[]> = {
    full: await runPressureSuite({ providers: entries, config, skills, cases, trials }),
    domain: await runPressureSuite({ providers: entries, config, skills: variantSkillList(skills, "domain"), cases, trials }),
    minimal: await runPressureSuite({ providers: entries, config, skills: variantSkillList(skills, "minimal"), cases, trials }),
  };
  for (const condition of ["full", "domain", "minimal"] as const) {
    for (const run of runsByCondition[condition]) {
      if (run.error !== undefined) log(`eval ablation (${condition}): ${run.caseId} — ${run.error}`);
    }
  }
  const debts = assessDebt(cases, runsByCondition);
  const pct = (f: number | null): string => (f === null ? "unmeasured" : `${String(Math.round(f * 100))}%`);
  for (const d of debts) {
    console.log(
      `${d.skill} (${String(d.caseCount)} case(s)): A ${pct(d.fractions.full)} · B ${pct(d.fractions.domain)} · C ${pct(d.fractions.minimal)} — ${d.debt ? "PROSE DEBT" : "load-bearing"} — ${d.detail}`,
    );
  }
  const debtCount = debts.filter((d) => d.debt).length;
  log(
    `eval ablation: ${String(debtCount)} skill(s) carry prose debt · ${String(trials)} trials/cell × 3 conditions · providers '${entries.map((e) => e.name).join(", ")}'`,
  );
  process.exit(debtCount > 0 ? 1 : 0);
}

// ── sign-in ──────────────────────────────────────────────────────────────

function needChatGpt(command: string, what: string | undefined): void {
  if (what === "chatgpt") return;
  log(`usage: shepherd ${command} chatgpt   (API keys come from environment variables; nothing to sign in to)`);
  process.exit(EXIT_CONFIG_ERROR);
}

async function cmdLogin(what: string | undefined): Promise<void> {
  needChatGpt("login", what);
  try {
    const { email } = await chatgptLogin({
      open: (url) => {
        log(`Continue with ChatGPT in your browser:\n\n  ${url}\n`);
        const opener = process.platform === "darwin" ? "open" : "xdg-open";
        try {
          Bun.spawn([opener, url], { stdout: "ignore", stderr: "ignore" });
        } catch {
          // no opener: the address is printed above
        }
      },
    });
    log(`signed in as ${email}. Add this to ~/.shepherd.yaml, then pick a model with /model chatgpt:\n\nproviders:\n  chatgpt:\n    kind: chatgpt\n`);
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
    process.exit(EXIT_CONFIG_ERROR);
  }
}

async function cmdLogout(what: string | undefined): Promise<void> {
  needChatGpt("logout", what);
  const { revoked } = await chatgptLogout();
  log(revoked ? "signed out of ChatGPT" : "signed out here, but OpenAI did not confirm it — disconnect Shepherd in ChatGPT Settings");
}

// ── main ─────────────────────────────────────────────────────────────────

/** Command → runner. Record<Command, …> is exhaustively typed: a command in
 * COMMANDS without a runner here is a compile error, so the dispatch table and
 * the command list cannot drift apart. */
const RUNNERS: Record<Command, (opts: CliOptions) => Promise<void> | void> = {
  gate: cmdGate,
  init: cmdInit,
  override: (opts) => cmdOverride(opts, opts.positional ?? []),
  audit: cmdAudit,
  index: (opts) => cmdIndex(opts, opts.positional ?? []),
  docs: (opts) => cmdDocs(opts, opts.positional ?? []),
  "lint-skills": cmdLintSkills,
  retro: cmdRetro,
  learn: cmdLearn,
  ablate: cmdAblate,
  eval: cmdEval,
  chat: (opts) => (opts.print !== undefined ? cmdChatPrint(opts) : cmdChat(opts)),
  task: cmdTask,
  login: (opts) => cmdLogin(opts.positional?.[0]),
  logout: (opts) => cmdLogout(opts.positional?.[0]),
};

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.cmd === "help") {
    // Bare invocation on a TTY starts the interactive harness; otherwise print usage.
    if (process.argv.slice(2).length === 0 && process.stdin.isTTY && process.stdout.isTTY) {
      await cmdChat(opts);
    } else {
      log(HELP);
      process.exit(EXIT_CONFIG_ERROR);
    }
    return;
  }
  await RUNNERS[opts.cmd](opts);
}

main().catch((err) => {
  log(`internal error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(EXIT_CONFIG_ERROR);
});
