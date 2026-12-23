/**
 * C11 notifications — terminal bell and/or an external command, fired when
 * approval is needed, a turn completes, or a background job finishes.
 *
 * Model: `createNotifier` builds a `NotifyFn` from the `notifications:` config
 * section — undefined when the section is absent or carries neither bell nor
 * command (inactive BY ABSENCE: sessions hold no notifier at all). The bell
 * writes `\x07` through an injectable `write` seam; the command spawns `sh -c`
 * detached (own process group) with hooks-shaped JSON `{event, cwd, ...payload}`
 * on stdin — the `event` key at top level, the same shape family the hooks
 * engine uses (`JSON.stringify({ ...context, event })`).
 *
 * Notifications INFORM, they never decide: exit codes are never interpreted
 * and never awaited (the opposite of hooks — fire-and-forget), stdout/stderr
 * are ignored, and failures surface through the injectable `log` seam. Neither
 * `createNotifier` nor the returned `NotifyFn` ever throws: a notification
 * failure can never kill a turn, a job, or the chat process.
 */

/** The three notify events — payload shape mirrors what the seams carry. */
export type NotifyEvent =
  | { event: "approval-needed"; tool: string; resource: string }
  | { event: "turn-complete"; status: string }
  | { event: "job-complete"; id: number; command: string; status: string; exitCode: number | null };

/** The notifier surface sessions and the job registry hold. */
export type NotifyFn = (event: NotifyEvent) => void;

/** Host wiring for the notifier — cwd for spawns, log for failures, write seam for the bell. */
export interface NotifierHost {
  /** Workspace root — notification commands spawn here (same cwd as the chat). */
  cwd: string;
  /** Failure sink — spawn/write failures surface here; never throws. */
  log: (msg: string) => void;
  /** Bell output seam — defaults to `process.stdout.write` (tests inject a sink). */
  write?: (data: string) => void;
}

/** The `notifications:` config section shape (typed on ShepherdConfig.notifications). */
export interface NotificationsSection {
  bell?: boolean;
  command?: string;
}

/** Minimal structural view of a piped stdin sink (mirrors runner.ts's StdinSink). */
interface StdinSink {
  write(chunk: string): void;
  end(): void;
}

/**
 * Build the notifier for a config section. Returns undefined when the section
 * is absent or carries neither bell nor command — inactive by absence, so no
 * session or registry ever holds a dead notifier. The returned function never
 * throws; spawn/write failures go through the host's log seam (which is itself
 * guarded — a throwing log can never escape either).
 */
export function createNotifier(
  section: NotificationsSection | undefined,
  host: NotifierHost,
): NotifyFn | undefined {
  if (section === undefined) return undefined;
  const bell = section.bell === true;
  const command = section.command;
  if (!bell && command === undefined) return undefined; // inactive by absence
  const write = host.write ?? ((data: string) => { process.stdout.write(data); });
  const safeLog = (msg: string): void => {
    try {
      host.log(msg);
    } catch {
      /* a throwing log seam is the host's problem — never escape the notifier */
    }
  };
  return (event: NotifyEvent): void => {
    try {
      if (bell) {
        write("\x07");
      }
      if (command !== undefined) {
        // Hooks-shaped stdin: the event key at top level, plus cwd. Spread order
        // keeps the event's own keys (tool/resource/status/...) alongside it.
        const stdinData = JSON.stringify({ ...event, cwd: host.cwd });
        const proc = Bun.spawn(["sh", "-c", command], {
          cwd: host.cwd,
          stdin: "pipe",
          stdout: "ignore",
          stderr: "ignore",
          detached: true, // own process group — fire-and-forget, never tracked
        });
        const sink = proc.stdin as Partial<StdinSink> | null | undefined;
        if (typeof sink?.write === "function") {
          sink.write(stdinData);
          sink.end?.();
        }
        // Never awaited, never interpreted: the exit code is not read and the
        // process is not tracked. Notifications inform; they do not decide.
      }
    } catch (err) {
      safeLog(`notification failed (${event.event}): ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}