/**
 * M6 interactive TUI (ink) — the conversation surface over ChatSession.
 *
 * Layout: <Static> conversation history (scrolls up permanently), then a
 * dynamic area with the live streaming region (assistant text deltas as the
 * provider emits them), the status line, the approval prompt (when the policy
 * asks), and the input line. Input is a hand-rolled line editor on useInput —
 * ink 8 ships no TextInput component.
 *
 * M6 commands: /model (list + hot-swap via resolveProviderEntry catalog),
 * /resume (list saved sessions + resume by number or id), /skills and /<name>
 * invocation (.shepherd/skills/*.md), plus MCP server notes shown at startup.
 *
 * The ChatSession is built BEFORE render by a factory the TUI can call again
 * for /resume; both the approval and event seams delegate into a mutable
 * bridge that ChatApp installs on mount and nulls on unmount. Before mount
 * (or after unmount) the bridge defaults to deny — the safe direction.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Box, render, Static, Text, useApp, useInput } from "ink";
import type { Instance } from "ink";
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
  kind: "user" | "assistant" | "tool" | "system";
  text: string;
};

let itemCounter = 0;
const nextItem = (kind: ViewItem["kind"], text: string): ViewItem => ({ id: ++itemCounter, kind, text });

const HELP_TEXT =
  "slash commands:\n" +
  "  /help            show this help\n" +
  "  /model           list configured providers\n" +
  "  /model <name>    switch provider mid-conversation\n" +
  "  /resume          list saved sessions\n" +
  "  /resume <n|id>   resume a saved session (number from /resume, or session id)\n" +
  "  /skills          list workspace skills (.shepherd/skills/*.md)\n" +
  "  /<skill> [args]  invoke a skill with your request\n" +
  "  /clear           start a new conversation\n" +
  "  /exit            leave shepherd (also: ctrl+c)\n" +
  "\n" +
  "anything else is sent to the model. approval prompts: y = allow, n = deny.\n" +
  "read-only commands and the repo's own test/typecheck commands are auto-approved; everything else asks.";

function truncate(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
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
  const [session, setSession] = useState(initialSession);
  // Config key of the active provider (provider.name is the protocol, e.g. "openai").
  const [currentKey, setCurrentKey] = useState(providerName);
  const [items, setItems] = useState<ViewItem[]>(() => {
    const welcome =
      "shepherd chat · the model proposes, the verifier decides\n" +
      `session ${initialSession.sessionId} · ${persisted ? "history saved (.shepherd/sessions/)" : "history not saved"}\n` +
      "type a message to begin · /help for commands";
    const out: ViewItem[] = [nextItem("system", welcome)];
    for (const note of mcpNotes) out.push(nextItem("system", note));
    return out;
  });
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [streamText, setStreamText] = useState("");
  const [pending, setPending] = useState<ApprovalRequest | null>(null);
  const pendingResolve = useRef<((ok: boolean) => void) | null>(null);
  const turnEvents = useRef<SessionEvent[]>([]);
  const resumeList = useRef<SessionSummary[]>([]);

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
        setStatus(`⚙ ${event.tool}${event.inputSummary !== undefined ? `: ${truncate(event.inputSummary, 70)}` : ""}`);
      } else if (event.type === "tool.result") setStatus(`· ${event.tool} ${event.ok ? "✓" : "✗"}`);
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
              `⚙ ${event.tool}${event.inputSummary !== undefined ? `: ${event.inputSummary}` : ""}`,
            );
            additions.push(openTool);
          } else if (event.type === "tool.result" && openTool !== null) {
            openTool.text += event.ok ? " ✓" : " ✗";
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
          nextItem("system", `error: ${err instanceof Error ? err.message : String(err)}`),
        ]);
      } finally {
        setBusy(false);
        setStatus(null);
        setStreamText("");
      }
    },
    [session],
  );

  const submit = useCallback(async () => {
    const text = value.trim();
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
      setItems([nextItem("system", "· conversation cleared")]);
      return;
    }

    // /model — list or hot-swap
    if (text === "/model" || text.startsWith("/model ")) {
      const arg = text.slice("/model".length).trim();
      if (arg === "") {
        const lines = catalog.map((e) => {
          const current = e.name === currentKey ? "  (current)" : "";
          const note = e.note !== undefined ? `  — ${e.note}` : e.provider !== undefined ? `  · ${e.provider.model}` : "";
          return `  ${e.name}${current}${note}`;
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
        setItems((prev) => [...prev, nextItem("system", `· switched to ${entry.name} (${prov.model})`)]);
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
        nextItem("system", `· resumed session ${loaded.sessionId} (${loaded.messages.length} messages)`),
      ]);
      return;
    }

    // /skills — list workspace skills
    if (text === "/skills") {
      if (skills.length === 0) {
        setItems((prev) => [
          ...prev,
          nextItem("system", "no skills — add markdown files to .shepherd/skills/ (optional name/description frontmatter)"),
        ]);
      } else {
        const lines = skills.map((s) => `  /${s.name} — ${s.description}`);
        setItems((prev) => [...prev, nextItem("system", `workspace skills:\n${lines.join("\n")}`)]);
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

  useInput((input, key) => {
    // Approval prompt swallows all input until decided.
    if (pending !== null) {
      if (input === "y" || input === "Y" || key.return) resolvePending(true);
      else if (input === "n" || input === "N" || key.escape) resolvePending(false);
      return;
    }
    if (busy) return; // the turn owns the screen; ignore input while it runs
    if (key.return) {
      void submit();
      return;
    }
    if (key.backspace || key.delete) {
      setValue((prev) => prev.slice(0, -1));
      return;
    }
    if (input !== "" && !key.ctrl && !key.meta) setValue((prev) => prev + input);
  });

  return (
    <Box flexDirection="column">
      <Box justifyContent="space-between" paddingX={1} borderStyle="round" borderColor="gray">
        <Text bold color="cyan">
          shepherd
        </Text>
        <Text dimColor>
          {currentKey} · {session.model} · {cwd} · {session.sessionId}
        </Text>
      </Box>
      <Static items={items}>
        {(item) => (
          <Box key={item.id} paddingX={1}>
            {item.kind === "user" && (
              <Text color="blue" bold>
                ❯ {item.text}
              </Text>
            )}
            {item.kind === "assistant" && <Text>{item.text}</Text>}
            {item.kind === "tool" && <Text dimColor>{item.text}</Text>}
            {item.kind === "system" && <Text dimColor>{item.text}</Text>}
          </Box>
        )}
      </Static>
      {pending !== null && (
        <Box flexDirection="column" borderStyle="round" borderColor="yellow" margin={1} paddingX={1}>
          <Text bold color="yellow">
            approval required
          </Text>
          <Text>
            {pending.tool}: {truncate(pending.resource, 200)}
          </Text>
          <Text dimColor>{pending.reason}</Text>
          <Text>[y] allow   [n] deny</Text>
        </Box>
      )}
      {busy && (
        <Box flexDirection="column" paddingX={1}>
          {streamText !== "" && <Text>{streamText}</Text>}
          <Text color="cyan">{status ?? "working…"}</Text>
        </Box>
      )}
      {!busy && pending === null && (
        <Box paddingX={1}>
          <Text color="blue" bold>
            ❯{" "}
          </Text>
          <Text>{value}</Text>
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
      skills={loadSkills(options.cwd)}
      mcpNotes={options.mcpNotes ?? []}
      onProviderSwitch={(entry) => {
        if (entry.provider !== undefined) currentProvider = entry.provider;
      }}
    />,
  );
  return instance;
}