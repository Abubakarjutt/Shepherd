/**
 * macOS Seatbelt sandbox profile generation for the runCommand seam.
 *
 * `sandbox-exec` ships with every macOS at /usr/bin/sandbox-exec; the
 * profile is generated inline (no profile-file mode) as a single argv
 * element — no shell interpolation hazard. Seatbelt is last-match-wins
 * (verified empirically), so rule ORDER in the generated profile is
 * load-bearing; the pure tests pin it.
 *
 * Limitations (documented): reads and exec stay allowed (toolchains need
 * system + cache reads — docker remains the strong filesystem isolation);
 * `network: none` cuts ALL network operations including loopback bind/
 * connect and AF_UNIX sockets (Seatbelt cannot separate TCP bind from
 * unix listen — both are `network-bind`), so loopback-server workloads
 * need `network: allow` or docker.
 */

import type { SandboxNetwork } from "../types";

/** Temp paths allowed for writes. Both symlink forms are listed because
 *  Seatbelt resolves symlinks before path matching (verified): /tmp →
 *  /private/tmp and /var → /private/var, so the realpath'd workspace
 *  matches either access form. */
const TEMP_SUBPATHS = ["/tmp", "/private/tmp", "/private/var/folders", "/var/folders"] as const;

/**
 * Generate a Seatbelt profile confining writes to `root` (embedded
 * verbatim — the runner realpath's the cwd before calling) plus temp
 * dirs, and cutting all network operations when `network === "none"`.
 * Pure and deterministic: same input always yields the identical string.
 *
 * Rule order (last-match-wins — load-bearing):
 *  1. (version 1)
 *  2. (allow default) — baseline: reads, exec, mach IPC stay allowed
 *  3. (deny network*) — ONLY when network=none
 *  4. write confinement: deny file-write* outside root + temp dirs
 *  5. (allow file-write* /dev/null /dev/tty) — LAST so it wins over 4
 */
export function seatbeltProfile(root: string, network: SandboxNetwork): string {
  const lines: string[] = [
    "(version 1)",
    "(allow default)",
  ];
  if (network === "none") {
    lines.push("(deny network*)");
  }
  const temp = TEMP_SUBPATHS.map((p) => `"${p}"`).join(" ");
  lines.push(`(deny file-write* (require-not (subpath "${root}" ${temp})))`);
  lines.push('(allow file-write* (literal "/dev/null") (literal "/dev/tty"))');
  return lines.join("\n");
}

/** sandbox-exec argv: the profile rides as one argv element; the command
 *  goes through `sh -c` exactly like local mode. */
export function seatbeltArgv(profile: string, command: string): string[] {
  return ["sandbox-exec", "-p", profile, "sh", "-c", command];
}

/** sandbox-exec is macOS-only; the platform check is the availability check. */
export function seatbeltAvailable(): boolean {
  return process.platform === "darwin";
}