/**
 * M6 interactive TUI (ink) — the conversation surface over ChatSession.
 *
 * Layout: <Static> transcript on top (scrolls away permanently), a dynamic
 * activity area (streaming deltas, status with a braille spinner, the approval
 * prompt), then a persistent bottom rail — live context meter, provider/model,
 * cwd — and the input line last, with the hardware caret placed at the
 * insertion point (useCursor), so typing behaves like every terminal prompt.
 * Slash hints render between rail and input while typing a single-token
 * command (tab completes the first match).
 *
 * Design: semantic ANSI colors only, never a forced background — the UI adapts
 * to the user's terminal theme instead of hardcoding dark. One memorable
 * element: the rail's context meter, green → yellow → red as the window
 * approaches the compaction threshold. Motion is activity-only: the spinner and
 * elapsed seconds run while a turn is in flight, nothing ambient.
 *
 * M6 commands: /model (list + hot-swap via resolveProviderEntry catalog),
 * /resume (list saved sessions + resume by number or id), /skills and /<name>
 * invocation (skills from every source — builtin, workspace, Claude Code),
 * plus MCP server notes shown at startup.
 *
 * The ChatSession is built BEFORE render by a factory the TUI can call again
 * for /resume; both the approval and event seams delegate into a mutable
 * bridge that ChatApp installs on mount and nulls on unmount. Before mount
 * (or after unmount) the bridge defaults to deny — the safe direction.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, render, Static, Text, useApp, useCursor, useInput } from "ink";
import type { Instance } from "ink";
import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";
import type Anthropic from "@anthropic-ai/sdk";
import type { ApprovalRequest, PermissionRule, SessionEvent } from "../types";
import type { Provider } from "../providers";
import type { ToolExecutor } from "../tools";
import { ChatSession } from "./session";
import { loadSkills, buildSkillMessage } from "./skills";
import type { Skill } from "./skills";
import { listSessions, loadSession } from "./persistence";
import type { SessionSummary } from "./persistence";

/** Mutable bridge: the TUI installs approval/event handlers on mount; ChatSession delegates to them. */
export interface ChatBridge {
  approval: ((request: ApprovalRequest) => Promise<boolean>) | null;
  onEvent: ((event: SessionEvent) => void) | null;
}

/** One configured provider for /model — resolution failure carries a note instead of a provider. */
export interface ProviderCatalogEntry {
  name: string;
  provider?: Provider;
  note?: string;
}

export interface ChatLaunchOptions {
  provider: Provider;
  providerName: string;
  model: string;
  cwd: string;
  permissions: readonly PermissionRule[];
  /** M6: persist the conversation to .shepherd/sessions/ for /resume. */
  persist?: boolean;
  /** M6: start from a saved session instead of a fresh one. */
  resumeFrom?: { sessionId: string; messages: Anthropic.Beta.BetaMessageParam[] };
  /** M6: context window for compaction (tokens). */
  contextWindow?: number;
  /** M6: MCP server tools merged with the workspace tools. */
  extraTools?: ToolExecutor[];
  /** M6: /model catalog — every configured provider, resolvable or not. */
  catalog?: ProviderCatalogEntry[];
  /** M6: startup notes (MCP servers that failed, tool counts…). */
  mcpNotes?: string[];
}

type ViewItem = {
  id: number;
  kind: "brand" | "user" | "assistant" | "tool" | "system" | "error";
  text: string;
  /** Tool verdict — set when the result arrives; rendered as a colored ✓/✗. */
  ok?: boolean;
};

let itemCounter = 0;
const nextItem = (kind: ViewItem["kind"], text: string): ViewItem => ({ id: ++itemCounter, kind, text });

/** Braille spinner frames — the only ambient motion, and only while busy. */
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Built-in slash commands for the typing hints (discovered skills are appended live). */
const BUILTIN_HINTS: ReadonlyArray<[string, string]> = [
  ["/help", "show commands"],
  ["/model", "list or switch providers"],
  ["/resume", "list saved sessions"],
  ["/skills", "list available skills"],
  ["/clear", "start a new conversation"],
  ["/exit", "leave shepherd"],
];

const HELP_TEXT =
  "slash commands:\n" +
  "  /help            show this help\n" +
  "  /model           list configured providers\n" +
  "  /model <name>    switch provider mid-conversation\n" +
  "  /resume          list saved sessions\n" +
  "  /resume <n|id>   resume a saved session (number from /resume, or session id)\n" +
  "  /skills          list skills (builtin, workspace, Claude Code ~/.claude/skills)\n" +
  "  /<skill> [args]  invoke a skill with your request\n" +
  "  /clear           start a new conversation\n" +
  "  /exit            leave shepherd (also: ctrl+c)\n" +
  "\n" +
  "tab completes a command while typing. anything else is sent to the model.\n" +
  "approval prompts: y = allow, n = deny (esc also denies — enter never allows).\n" +
  "read-only commands and the repo's own test/typecheck commands are auto-approved; everything else asks.";

function truncate(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/** Meter hue by context pressure — red at the compaction threshold (session.ts COMPACT_THRESHOLD_FRACTION). */
function meterColor(fraction: number): "green" | "yellow" | "red" {
  if (fraction >= 0.85) return "red";
  if (fraction >= 0.6) return "yellow";
  return "green";
}

/** The input prompt — width is measured at runtime; the caret math must use the same value. */
const PROMPT = "❯ ";
const PROMPT_WIDTH = stringWidth(PROMPT);

/**
 * Where the hardware caret sits while typing: just past the last character of
 * the input line. The input is the LAST element of the dynamic frame, so rows
 * are counted from the frame top — separator (row 0), context rail (row 1),
 * slash hints (the next rows), then the value itself. The value wraps exactly
 * the way ink wraps a Text inside the fixed-width Box around it: same wrapAnsi
 * call, same maxWidth — so the caret lands on the final wrapped row, not row 0.
 */
export function caretPosition(
  value: string,
  cols: number,
  hintCount: number,
): { x: number; y: number } {
  const maxWidth = Math.max(1, cols - 2 - PROMPT_WIDTH);
  const lines = wrapAnsi(value, maxWidth, { trim: false, hard: true }).split("\n");
  const lastLine = lines.at(-1) ?? "";
  return {
    x: 1 + PROMPT_WIDTH + stringWidth(lastLine),
    y: 2 + hintCount + lines.length - 1,
  };
}

export interface ChatAppProps {
  initialSession: ChatSession;
  /** Builds a fresh session (same seams/options); /resume calls it with the loaded history. */
  makeSession: (resumeFrom?: { sessionId: string; messages: Anthropic.Beta.BetaMessageParam[] }) => ChatSession;
  bridge: ChatBridge;
  cwd: string;
  persisted: boolean;
  /** Config key of the launch provider — /model marks the current entry. */
  providerName: string;
  catalog: ProviderCatalogEntry[];
  skills: Skill[];
  mcpNotes: string[];
  /** Notifies the launcher when /model hot-swaps, so resumed sessions inherit the choice. */
  onProviderSwitch?: (entry: ProviderCatalogEntry) => void;
}

export function ChatApp({
  initialSession,
  makeSession,
  bridge,
  cwd,
  persisted,
  providerName,
  catalog,
  skills,
  mcpNotes,
  onProviderSwitch,
}: ChatAppProps) {
  const { exit } = useApp();
  const { setCursorPosition } = useCursor();
  const [session, setSession] = useState(initialSession);
  // Config key of the active provider (provider.name is the protocol, e.g. "openai").
  const [currentKey, setCurrentKey] = useState(providerName);
  const [items, setItems] = useState<ViewItem[]>(() => {
    const out: ViewItem[] = [
      nextItem("brand", "the model proposes, the verifier decides"),
      nextItem("system", `session ${initialSession.sessionId} · ${persisted ? "history saved (.shepherd/sessions/)" : "history not saved"}`),
      nextItem("system", "type a message to begin · /help for commands"),
    ];
    for (const note of mcpNotes) out.push(nextItem("system", note));
    return out;
  });
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [streamText, setStreamText] = useState("");
  const [pending, setPending] = useState<ApprovalRequest | null>(null);
  const [spin, setSpin] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const pendingResolve = useRef<((ok: boolean) => void) | null>(null);
  const turnEvents = useRef<SessionEvent[]>([]);
  const resumeList = useRef<SessionSummary[]>([]);
  const busyStart = useRef(0);

  // Spinner + elapsed clock — runs only while a turn is in flight.
  useEffect(() => {
    if (!busy) return;
    busyStart.current = Date.now();
    setSpin(0);
    setElapsed(0);
    const id = setInterval(() => {
      setSpin((s) => (s + 1) % SPINNER.length);
      setElapsed(Math.max(0, Math.floor((Date.now() - busyStart.current) / 1000)));
    }, 100);
    return () => clearInterval(id);
  }, [busy]);

  // Install the session's approval/event seams; remove them on unmount.
  useEffect(() => {
    bridge.approval = (request) =>
      new Promise<boolean>((resolve) => {
        pendingResolve.current = resolve;
        setPending(request);
      });
    bridge.onEvent = (event) => {
      turnEvents.current.push(event);
      if (event.type === "model.step") setStatus("thinking…");
      else if (event.type === "tool.call") {
        setStatus(`▸ ${event.tool}${event.inputSummary !== undefined ? `(${truncate(event.inputSummary, 60)})` : ""}`);
      } else if (event.type === "tool.result") setStatus(`▸ ${event.tool} ${event.ok ? "✓" : "✗"}`);
      else if (event.type === "session.compact") setStatus("compacting context…");
    };
    return () => {
      bridge.approval = null;
      bridge.onEvent = null;
    };
  }, [bridge]);

  const resolvePending = useCallback((ok: boolean) => {
    pendingResolve.current?.(ok);
    pendingResolve.current = null;
    setPending(null);
  }, []);

  // Live context usage for the rail. Streaming deltas don't touch history, so
  // keying the memo on the history length keeps per-frame renders cheap.
  const usage = useMemo(() => session.contextUsage(), [session, session.messages.length]);

  /** One agent turn: display text (what the user typed), sent text (possibly skill-wrapped). */
  const runTurn = useCallback(
    async (displayText: string, sendText: string) => {
      setBusy(true);
      setStatus("thinking…");
      setStreamText("");
      turnEvents.current = [];
      // Mark includes the user message send() is about to append.
      const mark = session.messages.length;
      setItems((prev) => [...prev, nextItem("user", displayText)]);
      try {
        const result = await session.send(sendText, (t) => setStreamText((prev) => prev + t));
        const additions: ViewItem[] = [];
        // Tool attempts made during the turn (call + result pairs), separated by blank lines.
        let openTool: ViewItem | null = null;
        for (const event of turnEvents.current) {
          if (event.type === "tool.call") {
            if (additions.length > 0) additions.push(nextItem("system", ""));
            openTool = nextItem(
              "tool",
              `${event.tool}${event.inputSummary !== undefined ? `(${truncate(event.inputSummary, 80)})` : ""}`,
            );
            additions.push(openTool);
          } else if (event.type === "tool.result" && openTool !== null) {
            openTool.ok = event.ok;
            openTool = null;
          }
        }
        const reply = session.textSince(mark);
        if (reply !== "") additions.push(nextItem("assistant", reply));
        if (result.status !== "completed") {
          additions.push(
            nextItem("system", `turn ended (${result.status})${result.reason !== undefined ? `: ${result.reason}` : ""}`),
          );
        }
        if (additions.length > 0) setItems((prev) => [...prev, ...additions]);
      } catch (err) {
        setItems((prev) => [
          ...prev,
          nextItem("error", `error: ${err instanceof Error ? err.message : String(err)}`),
        ]);
      } finally {
        setBusy(false);
        setStatus(null);
        setStreamText("");
      }
    },
    [session],
  );

  const submit = useCallback(async (typed?: string) => {
    const text = (typed ?? value).trim();
    if (text === "" || busy || pending !== null) return;
    setValue("");

    if (text === "/exit" || text === "/quit") {
      exit();
      return;
    }
    if (text === "/help") {
      setItems((prev) => [...prev, nextItem("system", HELP_TEXT)]);
      return;
    }
    if (text === "/clear") {
      session.reset();
      turnEvents.current = [];
      setItems([nextItem("system", "conversation cleared")]);
      return;
    }

    // /model — list or hot-swap
    if (text === "/model" || text.startsWith("/model ")) {
      const arg = text.slice("/model".length).trim();
      if (arg === "") {
        const lines = catalog.map((e) => {
          const current = e.name === currentKey ? "(current)" : "";
          const tail = e.note !== undefined ? e.note : e.provider !== undefined ? e.provider.model : "";
          return `  ${e.name.padEnd(14)}${current}${current !== "" && tail !== "" ? " " : ""}${tail}`;
        });
        setItems((prev) => [
          ...prev,
          nextItem("system", `configured providers:\n${lines.join("\n")}\nswitch with: /model <name>`),
        ]);
        return;
      }
      const entry = catalog.find((e) => e.name === arg);
      if (entry === undefined) {
        setItems((prev) => [...prev, nextItem("system", `unknown provider "${arg}" — /model to list`)]);
      } else if (entry.provider === undefined) {
        setItems((prev) => [...prev, nextItem("system", `provider "${arg}" unavailable: ${entry.note ?? "resolution failed"}`)]);
      } else {
        const prov = entry.provider;
        session.setProvider(prov);
        setCurrentKey(entry.name);
        onProviderSwitch?.(entry);
        setItems((prev) => [...prev, nextItem("system", `switched to ${entry.name} (${prov.model})`)]);
      }
      return;
    }

    // /resume — list saved sessions or resume one by number/id
    if (text === "/resume" || text.startsWith("/resume ")) {
      const arg = text.slice("/resume".length).trim();
      if (arg === "") {
        const summaries = listSessions(cwd);
        if (summaries.length === 0) {
          setItems((prev) => [
            ...prev,
            nextItem("system", "no saved sessions yet — conversations persist under .shepherd/sessions/ when saving is on"),
          ]);
          return;
        }
        resumeList.current = summaries;
        const lines = summaries.map(
          (s, i) => `  ${i + 1}. ${s.sessionId} · ${s.provider}/${s.model} · ${s.messageCount} msgs · ${s.updatedAt}`,
        );
        setItems((prev) => [
          ...prev,
          nextItem("system", `saved sessions (resume with /resume <n>):\n${lines.join("\n")}`),
        ]);
        return;
      }
      const summaries = resumeList.current.length > 0 ? resumeList.current : listSessions(cwd);
      let target: SessionSummary | undefined;
      if (/^\d+$/.test(arg)) target = summaries[Number(arg) - 1];
      else target = summaries.find((s) => s.sessionId === arg);
      if (target === undefined) {
        setItems((prev) => [...prev, nextItem("system", `no saved session matching "${arg}" — /resume to list`)]);
        return;
      }
      const loaded = loadSession(cwd, target.sessionId);
      if (loaded === null) {
        setItems((prev) => [...prev, nextItem("system", `session '${target.sessionId}' could not be loaded`)]);
        return;
      }
      const next = makeSession({ sessionId: loaded.sessionId, messages: loaded.messages });
      setSession(next);
      setItems((prev) => [
        ...prev,
        nextItem("system", `resumed session ${loaded.sessionId} (${loaded.messages.length} messages)`),
      ]);
      return;
    }

    // /skills — list skills from every source (builtin, workspace, Claude Code)
    if (text === "/skills") {
      if (skills.length === 0) {
        setItems((prev) => [
          ...prev,
          nextItem("system", "no skills found — add markdown to .shepherd/skills/ or install Claude Code skills"),
        ]);
      } else {
        const lines = skills.map(
          (s) => `  ${`/${s.name}`.padEnd(16)}[${s.source}] ${truncate(s.description, 52)}`,
        );
        setItems((prev) => [
          ...prev,
          nextItem(
            "system",
            `${skills.length} skills — invoke with /<name> args, or the agent loads relevant ones via use_skill:\n${lines.join("\n")}`,
          ),
        ]);
      }
      return;
    }

    if (text.startsWith("/")) {
      // Skill invocation: /<name> [args]
      const m = /^\/([a-z0-9-]+)(?:\s([\s\S]*))?$/.exec(text);
      const skill = m !== null ? skills.find((s) => s.name === m[1]) : undefined;
      if (m !== null && skill !== undefined) {
        void runTurn(text, buildSkillMessage(skill, m[2] ?? ""));
        return;
      }
      setItems((prev) => [...prev, nextItem("system", `unknown command "${text}" — /help for commands`)]);
      return;
    }

    void runTurn(text, text);
  }, [value, busy, pending, session, currentKey, catalog, skills, cwd, makeSession, runTurn, exit, onProviderSwitch]);

  // Slash hints while typing a single-token command: built-ins + skills, prefix-matched.
  const hints: Array<[string, string]> = [];
  if (value.startsWith("/") && !value.includes(" ") && value.length >= 2) {
    const word = value.toLowerCase();
    for (const [cmd, desc] of BUILTIN_HINTS) if (cmd.startsWith(word)) hints.push([cmd, desc]);
    for (const s of skills) {
      const cmd = `/${s.name}`;
      if (cmd.startsWith(word)) hints.push([cmd, truncate(s.description, 48)]);
    }
    if (hints.length > 6) hints.length = 6;
  }

  // Tab completion: the first command matching a single-token slash prefix.
  const completePrefix = (text: string): string | null => {
    if (!text.startsWith("/") || text.includes(" ") || text.length < 2) return null;
    const word = text.toLowerCase();
    for (const [cmd] of BUILTIN_HINTS) if (cmd.startsWith(word)) return `${cmd} `;
    for (const s of skills) {
      const cmd = `/${s.name}`;
      if (cmd.startsWith(word)) return `${cmd} `;
    }
    return null;
  };

  useInput((input, key) => {
    // Approval prompt swallows all input until decided. Enter deliberately does
    // nothing — an accidental return must never allow an action.
    if (pending !== null) {
      if (input === "y" || input === "Y" || input === "1") resolvePending(true);
      else if (input === "n" || input === "N" || input === "2" || key.escape) resolvePending(false);
      return;
    }
    if (busy) return; // the turn owns the screen; ignore input while it runs
    if (key.return) {
      void submit();
      return;
    }
    if (key.tab && hints.length > 0) {
      const first = hints[0];
      if (first !== undefined) setValue(`${first[0]} `);
      return;
    }
    if (key.backspace || key.delete) {
      setValue((prev) => prev.slice(0, -1));
      return;
    }
    if (input !== "" && !key.ctrl && !key.meta) {
      // Coalesced chunks (fast typing, paste) can carry control characters:
      // ink only names a LONE '\r'/'\t' chunk as return/tab, so embedded ones
      // would otherwise land in the input verbatim and never fire their
      // action. An embedded tab completes the slash prefix formed by
      // everything typed so far; newlines flatten to spaces and submit.
      const hasReturn = /[\r\n]/.test(input);
      const tabAt = input.indexOf("\t");
      if (tabAt !== -1) {
        const head = input.slice(0, tabAt).replace(/[\r\n]+/g, " ").trim();
        const done = completePrefix(`${value}${head}`);
        if (done !== null) {
          const tail = input.slice(tabAt + 1).replace(/[\r\n]+/g, " ").trim();
          const next = `${done}${tail}`;
          if (hasReturn) void submit(next.trim());
          else setValue(next);
          return;
        }
        if (!hasReturn) {
          setValue((prev) => prev + input); // no match: keep the tab as literal text
          return;
        }
        // No match but the chunk carries a newline: fall through to flatten+submit.
      }
      if (hasReturn) {
        const flat = input.replace(/[\r\n]+/g, " ").trim();
        void submit(value === "" ? flat : `${value} ${flat}`);
        return;
      }
      setValue((prev) => prev + input);
    }
  });

  // Piped stdout / unset winsize report columns 0 — match ink's own fallback
  // (getWindowSize treats 0 as "unknown") so the separator stays aligned.
  const rawCols = process.stdout.columns ?? 0;
  const cols = rawCols > 0 ? rawCols : 80;
  const filled = Math.min(10, Math.max(0, Math.round(usage.fraction * 10)));
  const pct = Math.round(usage.fraction * 100);
  const home = process.env.HOME ?? "";
  const shortCwd = home !== "" && cwd.startsWith(home) ? `~${cwd.slice(home.length)}` : cwd;

  // Put the hardware cursor at the insertion point. Writing the position during
  // render makes ink's useCursor insertion effect apply it in the SAME commit,
  // so the caret tracks every keystroke — a passive effect would lag one render
  // behind and the caret would trail the text by a character. While a turn runs
  // or an approval waits, the input is hidden: nothing to type into, hide the
  // cursor (ink restores the shell cursor automatically on unmount).
  if (!busy && pending === null) {
    setCursorPosition(caretPosition(value, cols, hints.length));
  } else {
    setCursorPosition(undefined);
  }

  return (
    <Box flexDirection="column">
      <Static items={items}>
        {(item) => (
          <Box key={item.id} paddingX={1}>
            {item.kind === "brand" && (
              <Text>
                <Text bold color="cyan">
                  shepherd
                </Text>
                <Text dimColor> · {item.text}</Text>
              </Text>
            )}
            {item.kind === "user" && (
              <Text>
                <Text color="cyan" bold>
                  ❯{" "}
                </Text>
                <Text>{item.text}</Text>
              </Text>
            )}
            {item.kind === "assistant" && <Text>{item.text}</Text>}
            {item.kind === "tool" && (
              <Text dimColor>
                ▸ {item.text}
                {item.ok === true && <Text color="green"> ✓</Text>}
                {item.ok === false && <Text color="red"> ✗</Text>}
              </Text>
            )}
            {item.kind === "system" && <Text dimColor>{item.text}</Text>}
            {item.kind === "error" && <Text color="red">{item.text}</Text>}
          </Box>
        )}
      </Static>
      {pending !== null && (
        <Box flexDirection="column" borderStyle="round" borderColor="yellow" margin={1} paddingX={1}>
          <Text bold color="yellow">
            approval
          </Text>
          <Text>
            <Text bold>{pending.tool}</Text>
            <Text> · {truncate(pending.resource, 200)}</Text>
          </Text>
          <Text dimColor>{pending.reason}</Text>
          <Box gap={2}>
            <Text>
              [<Text color="green" bold>y</Text>] allow
            </Text>
            <Text>
              [<Text color="red" bold>n</Text>] deny
            </Text>
            <Text dimColor>esc denies</Text>
          </Box>
        </Box>
      )}
      {busy && (
        <Box flexDirection="column" paddingX={1}>
          {streamText !== "" && <Text>{streamText}</Text>}
          <Text>
            <Text color="cyan">{SPINNER[spin] ?? "⠋"}</Text>
            <Text dimColor>
              {" "}
              {status ?? "working…"}
              {elapsed > 0 ? ` ${elapsed}s` : ""}
            </Text>
          </Text>
        </Box>
      )}
      <Box paddingX={1}>
        <Text dimColor>{"─".repeat(Math.max(0, cols - 2))}</Text>
      </Box>
      <Box paddingX={1} justifyContent="space-between">
        <Text>
          <Text dimColor>ctx </Text>
          <Text color={meterColor(usage.fraction)}>{"█".repeat(filled)}</Text>
          <Text dimColor>
            {"░".repeat(10 - filled)} {pct}%
          </Text>
        </Text>
        <Text dimColor>
          {currentKey} · {truncate(session.model, 28)}
        </Text>
        <Text dimColor>{shortCwd}</Text>
      </Box>
      {hints.length > 0 && (
        <Box flexDirection="column" paddingLeft={2} paddingRight={1}>
          {hints.map(([cmd, desc]) => (
            <Text key={cmd} dimColor>
              {cmd.padEnd(12)}
              {desc}
            </Text>
          ))}
        </Box>
      )}
      {!busy && pending === null && (
        <Box paddingX={1}>
          <Text color="cyan" bold>
            {PROMPT}
          </Text>
          {/* Fixed width makes the wrap point deterministic: prompt + this Box
              fills the row exactly (cols - 2), so Yoga never shrinks the prompt
              and the value wraps at the width caretPosition computes. */}
          <Box width={Math.max(1, cols - 2 - PROMPT_WIDTH)}>
            <Text>{value}</Text>
          </Box>
        </Box>
      )}
    </Box>
  );
}

/**
 * Launch the interactive TUI. Returns the ink instance — callers await
 * `instance.waitUntilExit()` before tearing down side resources (MCP servers).
 */
export function launchChat(options: ChatLaunchOptions): Instance {
  const bridge: ChatBridge = { approval: null, onEvent: null };
  // /model hot-swaps update this, so resumed sessions inherit the chosen provider.
  let currentProvider = options.provider;
  // Skills are discovered once at launch (builtin + workspace + Claude Code dirs)
  // and shared by the session (catalog + use_skill tool) and the /skills listing.
  const skills = loadSkills(options.cwd);
  const makeSession = (
    resumeFrom?: { sessionId: string; messages: Anthropic.Beta.BetaMessageParam[] },
  ): ChatSession =>
    new ChatSession({
      provider: currentProvider,
      cwd: options.cwd,
      permissions: options.permissions,
      approval: async (request) => (bridge.approval !== null ? bridge.approval(request) : false),
      onEvent: (event) => {
        bridge.onEvent?.(event);
      },
      persist: options.persist === true,
      skills,
      ...(resumeFrom !== undefined ? { resumeFrom } : {}),
      ...(options.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
      ...(options.extraTools !== undefined ? { extraTools: options.extraTools } : {}),
    });
  const instance = render(
    <ChatApp
      initialSession={makeSession(options.resumeFrom)}
      makeSession={makeSession}
      bridge={bridge}
      cwd={options.cwd}
      persisted={options.persist === true}
      providerName={options.providerName}
      catalog={options.catalog ?? [{ name: options.providerName, provider: options.provider }]}
      skills={skills}
      mcpNotes={options.mcpNotes ?? []}
      onProviderSwitch={(entry) => {
        if (entry.provider !== undefined) currentProvider = entry.provider;
      }}
    />,
  );
  return instance;
}