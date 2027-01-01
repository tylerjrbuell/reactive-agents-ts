/**
 * Host-process execution for `shell-execute`: minimal environment, confined
 * HOME/TMPDIR, timeout kill. The policy checks run before this in
 * `shell-execution.ts`; this module only spawns an already-allowed command.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { runProcessGroup } from "./process-group.js";
import { prepareGitShellFiles, readOnlyGitEnv } from "./shell-git-env.js";
import { sanitizeShellEnv } from "./shell-run-config.js";

// git config discovery and the minimal per-call config live in ./shell-git-env.ts.
export { realGitGlobalConfig } from "./shell-git-env.js";

/** Commit identity variables forwarded when git config is inherited. */
const GIT_IDENTITY_VARS = [
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
] as const;

/** stdout and stderr capped at the shell's output limit. */
export interface CappedShellOutput {
  readonly output: string;
  readonly truncated: boolean;
  readonly stderr: string;
  readonly stderrTruncated: boolean;
}

/** Cap stdout and stderr at `maxChars` each, flagging which one was cut. */
export function capShellOutput(stdout: string, stderr: string, maxChars: number): CappedShellOutput {
  return {
    output: stdout.length > maxChars ? stdout.slice(0, maxChars) : stdout,
    truncated: stdout.length > maxChars,
    stderr: stderr.length > maxChars ? stderr.slice(0, maxChars) : stderr,
    stderrTruncated: stderr.length > maxChars,
  };
}

/** One host shell invocation. */
export interface HostShellRequest {
  /** Validated command, run as `sh -c <command>`. */
  readonly command: string;
  /** Working directory of the process. */
  readonly cwd: string;
  /** `PATH` for the process. */
  readonly path: string;
  /** Kill the process after this many milliseconds. */
  readonly timeoutMs: number;
  /**
   * `true` when `cwd` is the handler's own throwaway sandbox: HOME and TMPDIR
   * point at it. `false` when `cwd` belongs to the caller (a workspace): HOME
   * and TMPDIR point at a fresh scratch dir outside it, removed after the call,
   * so `~`, dotfiles and tool caches never land in the user's project.
   */
  readonly homeInCwd: boolean;
  /**
   * `true`: git's global config is a per-call file with only the real user's
   * `user.name` / `user.email` (skills/shell-git-env.ts), plus the
   * GIT_AUTHOR_* / GIT_COMMITTER_* variables. Aliases, credential helpers and
   * URL rewrites are not passed. The file lives in its own temporary
   * directory (not HOME) and is removed after the call, so
   * `git config --global` never writes the user's real file.
   */
  readonly gitConfig?: boolean;
  /**
   * `true` (read-only git/gh preset, with `gitConfig`): no system config,
   * hooks pointed at an empty directory and fsmonitor off, overriding the
   * repository's own config.
   */
  readonly gitReadOnly?: boolean;
  /** Commands the shell may run; gh / gws credentials are forwarded only if granted. */
  readonly granted?: ReadonlyArray<string>;
  /** Extra child environment from `ShellRunConfig.env`; filtered by `sanitizeShellEnv`. */
  readonly env?: Readonly<Record<string, string>>;
  /** Tool-call cancellation: abort kills the shell's process group at once. */
  readonly signal?: AbortSignal;
}

/** Raw process outcome, before truncation. */
export interface HostShellResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  /** `true` when the timeout fired and the process group was killed. */
  readonly timedOut: boolean;
}

/** Forward the D-Bus session address and runtime dir (non-empty only) for keyring-backed CLI logins. */
function forwardKeyringBus(env: Record<string, string>): void {
  for (const key of ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"] as const) {
    const val = process.env[key];
    if (val) env[key] = val;
  }
}

/**
 * Build the minimal environment. HOME is always `home` (never the real home
 * directory), so shell expansion and `~` cannot reach real user files. Only
 * explicit token env vars are forwarded — never HOME, XDG dirs, or any other
 * path that could let the subprocess read real user files.
 *
 * For authenticated CLIs (gh, stripe, etc.) that store credentials under
 * $HOME/.config/<app>, we resolve the real config path once here and inject it
 * as the vendor-specific override variable (GH_CONFIG_DIR,
 * GOOGLE_WORKSPACE_CLI_CONFIG_DIR). This gives the CLI
 * access to its own credential store without exposing $HOME to shell expansion.
 *
 * `granted` is the set of commands the shell may run: gh and gws credentials
 * (tokens, config dirs) are forwarded only when `gh` / `gws` is in it.
 *
 * `git` is set only when git config is inherited ({@link HostShellRequest.gitConfig}):
 * `globalConfig` is the per-call minimal config git reads as its global
 * config; `hooksPath` (read-only preset) adds {@link readOnlyGitEnv}.
 */
export function buildHostShellEnv(
  path: string,
  home: string,
  git?: { readonly globalConfig?: string; readonly hooksPath?: string },
  granted: ReadonlyArray<string> = [],
  extra?: Readonly<Record<string, string>>,
): Record<string, string> {
  const inheritedEnv: Record<string, string> = {};
  const grantsGh = granted.includes("gh");
  const grantsGws = granted.includes("gws");

  // Pass auth tokens directly — these are scalars with no path-traversal risk.
  // Only to a shell that was granted `gh`: any allow-listed command (`jq env`,
  // `awk ENVIRON`) can print the environment, so an ungranted token stays out.
  for (const key of grantsGh ? (["GH_TOKEN", "GITHUB_TOKEN", "GH_HOST"] as const) : []) {
    const val = process.env[key];
    if (val) inheritedEnv[key] = val;
  }

  const realHome = process.env.HOME || homedir();

  // Resolve the real gh config dir and inject it as GH_CONFIG_DIR so the
  // CLI can read stored credentials while HOME stays confined. With no token,
  // gh may read its login from the Secret Service keyring over D-Bus, so the
  // session bus address and runtime dir are forwarded too (granted gh only).
  if (grantsGh && !process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) {
    const realGhConfigDir =
      process.env.GH_CONFIG_DIR ??
      (process.env.XDG_CONFIG_HOME ? `${process.env.XDG_CONFIG_HOME}/gh` : null) ??
      `${realHome}/.config/gh`;
    inheritedEnv["GH_CONFIG_DIR"] = realGhConfigDir;
    forwardKeyringBus(inheritedEnv);
  }

  // Google Workspace CLI (gws): same pattern. Its store defaults to
  // ~/.config/gws, which the confined HOME hides (calls fail 401 without it).
  for (const key of grantsGws
    ? ([
        "GOOGLE_WORKSPACE_CLI_TOKEN",
        "GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE",
        "GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND",
        "GOOGLE_WORKSPACE_PROJECT_ID",
      ] as const)
    : []) {
    const val = process.env[key];
    if (val !== undefined) inheritedEnv[key] = val;
  }
  const realGwsConfigDir =
    process.env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR ??
    (process.env.XDG_CONFIG_HOME ? `${process.env.XDG_CONFIG_HOME}/gws` : null) ??
    `${realHome}/.config/gws`;
  if (grantsGws) {
    inheritedEnv["GOOGLE_WORKSPACE_CLI_CONFIG_DIR"] = realGwsConfigDir;
    if (!process.env.GOOGLE_WORKSPACE_CLI_TOKEN) forwardKeyringBus(inheritedEnv);
  }

  // git (only when inherited): the per-call minimal global config, explicit
  // commit identity variables and, for the read-only preset, hooks/fsmonitor off.
  if (git !== undefined) {
    if (git.globalConfig !== undefined) inheritedEnv["GIT_CONFIG_GLOBAL"] = git.globalConfig;
    for (const key of GIT_IDENTITY_VARS) {
      const val = process.env[key];
      if (val !== undefined) inheritedEnv[key] = val;
    }
    if (git.hooksPath !== undefined) Object.assign(inheritedEnv, readOnlyGitEnv(git.hooksPath));
  }

  // Caller-supplied variables (ShellRunConfig.env) go last but pass the deny-list;
  // PATH, HOME and TMPDIR are on it, so they cannot be replaced.
  return { PATH: path, HOME: home, TMPDIR: home, LANG: "C.UTF-8", ...inheritedEnv, ...sanitizeShellEnv(extra) };
}

/**
 * Model-facing marker for a timed-out run, spread into the shell-execute
 * result. Empty when the run finished in time, so normal results are unchanged.
 * `executed` stays `true` (partial output is still data), while `success: false`
 * and `failureKind: "timed-out"` surface the killed run as a failed observation.
 */
export function timeoutMarker(
  timedOut: boolean,
  timeoutMs: number,
): {
  readonly timedOut?: true;
  readonly success?: false;
  readonly failureKind?: "timed-out";
  readonly note?: string;
} {
  if (!timedOut) return {};
  return {
    timedOut: true,
    success: false,
    failureKind: "timed-out",
    note: `Command timed out after ${timeoutMs}ms and was killed; output is partial. Do not retry the same command unchanged — shorten the command, reduce wait duration, or run it in the background.`,
  };
}

const PARSE_FILTER_ERROR_RE = /(?:jq:\s*(?:parse\s+)?error|parse error|cannot index|\b(?:g?awk|sed):)/i;
const CLI_USAGE_ERROR_RE =
  /(?:\bunknown (?:shorthand )?(?:flag|command|subcommand|option)\b|\bunrecognized (?:option|arguments?|command|subcommand)\b|\binvalid (?:option|flag|subcommand)\b|\bflag provided but not defined\b|\bunexpected argument\b|\bis not a git command\b|\bmissing required (?:flag|option|argument)\b)/i;
const UPSTREAM_PIPELINE_ERROR_RE =
  /(?:jq:\s*(?:parse\s+)?error|parse error|cannot index|\b(?:g?awk|sed):\s|Traceback \(most recent call last\)|(?:SyntaxError|ReferenceError|TypeError):|curl:\s*\(|command not found|No such file or directory)/i;
const PARSE_FILTER_ERROR_HINT =
  "Output was empty due to a parse/filter error; inspect the raw input shape first (e.g. pipe to `head -c 500`) before applying filters.";

/**
 * Model-facing outcome marker for a completed shell run, spread into the
 * shell-execute result.
 *
 * - `timedOut`: preserves {@link timeoutMarker} (`timedOut: true`,
 *   `success: false`, `failureKind: "timed-out"`, `note`).
 * - `exitCode === 0`: `{}` normally (including `curl | head` / `printf | head`
 *   where stdout is non-empty); returns `{ success: false }` (plus peek hint
 *   for parse/filter errors) ONLY when `stdout` is empty AND `stderr` contains
 *   an unambiguous upstream pipeline/parser failure (`jq: error`, `awk: `,
 *   `sed: `, `Traceback (most recent call last)`, `SyntaxError:`, `curl: (`,
 *   `command not found`, `No such file or directory`) or a CLI flag/subcommand/
 *   usage failure (`unknown flag:`, `unknown command`, `unrecognized option`,
 *   `invalid option`, `flag provided but not defined`, `unexpected argument`,
 *   `is not a git command`, `missing required flag/option/argument`).
 * - `exitCode >= 2`: `{ success: false }` (genuine command/syntax/usage error);
 *   appends a 1-line peek hint when stdout is empty and stderr matches a
 *   structured parse/filter error (`jq: error`, `parse error`, `Cannot index`,
 *   `awk:`, `sed:`).
 * - `exitCode === 1`: `{ success: false }` (plus the same peek hint when
 *   applicable) when `stderr` is non-empty and `stdout` is empty; benign exit-1
 *   commands (`grep`, `rg`, `diff`, `test`) with empty `stderr` stay `{}`.
 */
export function shellExitOutcome(
  exitCode: number,
  stdout: string,
  stderr: string,
  timedOut: boolean,
  timeoutMs: number,
): {
  readonly timedOut?: true;
  readonly success?: false;
  readonly failureKind?: "timed-out";
  readonly note?: string;
} {
  if (timedOut) return timeoutMarker(true, timeoutMs);
  const emptyStdout = stdout.trim().length === 0;
  const hasStderr = stderr.trim().length > 0;
  if (exitCode === 0) {
    if (
      emptyStdout &&
      hasStderr &&
      (UPSTREAM_PIPELINE_ERROR_RE.test(stderr) || CLI_USAGE_ERROR_RE.test(stderr))
    ) {
      return PARSE_FILTER_ERROR_RE.test(stderr)
        ? { success: false, note: PARSE_FILTER_ERROR_HINT }
        : { success: false };
    }
    return {};
  }
  const failed = exitCode >= 2 || (exitCode === 1 && hasStderr && emptyStdout);
  if (!failed) return {};
  if (emptyStdout && hasStderr && PARSE_FILTER_ERROR_RE.test(stderr)) {
    return { success: false, note: PARSE_FILTER_ERROR_HINT };
  }
  return { success: false };
}

/** The parts of a {@link HostShellRequest} that decide the child's environment. */
export type HostShellEnvRequest = Pick<
  HostShellRequest,
  "cwd" | "path" | "homeInCwd" | "gitConfig" | "gitReadOnly" | "granted" | "env"
>;

/** A child environment and the removal of the temporary files it points at. */
export interface PreparedHostShellEnv {
  /** The whole environment of the child; nothing else is inherited. */
  readonly env: Record<string, string>;
  /** Remove the scratch HOME and the per-call git files. Call once the process has ended. */
  readonly cleanup: () => void;
}

/**
 * Create the scratch HOME and per-call git files for one host command and
 * build its environment. The one source for foreground ({@link runHostShell})
 * and background (`startBackgroundShell`) commands, so both are confined alike.
 */
export function prepareHostShellEnv(req: HostShellEnvRequest): PreparedHostShellEnv {
  // mkdtemp creates the dir with mode 0700 (CWE-377).
  const home = req.homeInCwd ? req.cwd : mkdtempSync(join(tmpdir(), "rax-shell-home-"));
  const git = req.gitConfig === true ? prepareGitShellFiles(req.gitReadOnly === true) : undefined;
  return {
    env: buildHostShellEnv(req.path, home, git, req.granted, req.env),
    cleanup: () => {
      if (git !== undefined) rmSync(git.dir, { recursive: true, force: true });
      if (!req.homeInCwd) rmSync(home, { recursive: true, force: true });
    },
  };
}

/**
 * Spawn `sh -c <command>` on the host and collect its output.
 *
 * The shell leads its own process group and the timeout kills the whole group
 * ({@link runProcessGroup}). Killing only `sh` left pipeline members and other
 * grandchildren alive; one holding stdout kept the read open past the kill.
 */
export async function runHostShell(req: HostShellRequest): Promise<HostShellResult> {
  const { env, cleanup } = prepareHostShellEnv(req);
  try {
    return await runProcessGroup({
      argv: ["sh", "-c", req.command],
      cwd: req.cwd,
      env,
      timeoutMs: req.timeoutMs,
      ...(req.signal !== undefined ? { signal: req.signal } : {}),
    });
  } finally {
    cleanup();
  }
}
