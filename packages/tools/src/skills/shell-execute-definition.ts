/**
 * shell-execute tool definition, built from the resolved shell config.
 *
 * The description is what the model reads to decide where files are and which
 * commands it may run, so it must state the real environment: the working
 * directory (run workspace, a configured cwd, a private /tmp sandbox, or a
 * throwaway Docker container), the allowed and not-enabled commands, and the
 * path confinement the handler enforces. A static "sandboxed /tmp" text made a
 * workspace-mode shell look like a temp sandbox (owner report 2026-11-06).
 *
 * Leaf module: imports policy values from `shell-execution.ts`, which never
 * imports back, so the top-level {@link shellExecuteTool} sees initialized data.
 */
import type { ToolDefinition } from "../types.js";
import { sandboxDockerEnabled } from "../flags.js";
import { shellInputPolicyFor, type ShellExecuteConfig } from "./shell-execution.js";
import { optInCommandsNotGranted } from "./shell-command-catalog.js";
import { checkShellInput } from "./shell-input-denial.js";
import { classifyShellCommand } from "./shell-command-effect.js";
import { HANDLER_TIMEOUT_GRACE_MS } from "./timeout-grace.js";

/**
 * How the runtime hosts the handler. `runWorkspace: true` means the handler is
 * wrapped so each run executes in that run's file root (the workspace), which
 * is only known per run, so the description states the rule, not a path.
 */
export interface ShellToolSurface {
  readonly runWorkspace?: boolean;
  /**
   * With `runWorkspace: true` and no workspace bound, the runtime runs the
   * handler in the host process's current directory instead of a private
   * `/tmp` directory. Set it so the description states that fallback.
   * Default `false` (the `/tmp` fallback).
   */
  readonly hostCwdWhenUnrooted?: boolean;
}

/**
 * Margin added to the shell timeout for the definition's `timeoutMs`.
 *
 * ToolService races every handler against the definition timeout. The handler
 * kills the process at `config.timeoutMs` (default 30s) and returns the output
 * it collected; the outer race must lose to that, so it runs this much later.
 * Without the margin a tie (or a hard-coded 30s) cuts the run with a bare
 * timeout error and drops the partial output.
 */
export const SHELL_TIMEOUT_GRACE_MS = HANDLER_TIMEOUT_GRACE_MS;

/** Interpreters whose inline code `dockerEscalation` routes into a container. */
const ESCALATABLE = ["node", "bun", "python", "python3"];

/** The model-facing sentence naming where commands run. Shared with the scoped shell preset. */
export function describeShellLocation(
  config: ShellExecuteConfig | undefined,
  surface: ShellToolSurface | undefined,
  docker: boolean,
): string {
  if (docker) {
    return (
      "Runs each command in a throwaway Docker container (no network, read-only root, " +
      "no host directory mounted; nothing persists between calls)."
    );
  }
  const cwd = config?.cwd;
  if (surface?.runWorkspace === true) {
    const unrooted =
      surface.hostCwdWhenUnrooted === true
        ? "in the current directory of the host process (where the app was started)."
        : "in a private temporary directory under /tmp.";
    return cwd === undefined
      ? "Runs in the run's workspace directory (the same root file-read and file-write use); " +
          `with no workspace set, ${unrooted}`
      : `Runs in "${cwd}" inside the run's workspace directory (the same root file-read and file-write use).`;
  }
  if (cwd === undefined) {
    return "Runs in a private temporary directory under /tmp, created empty for this agent.";
  }
  if (config?.allowUnsafeCwd !== true && !cwd.startsWith("/tmp")) {
    return `The configured working directory ${cwd} is outside /tmp and allowUnsafeCwd is not set, so every call is refused.`;
  }
  return `Runs in ${cwd}.`;
}

/**
 * Build the shell-execute definition for a resolved config. Mode resolution
 * mirrors `shellExecuteHandler`: `config.sandbox`, else `RA_SANDBOX=docker`,
 * else host. Only `description` and the parameter text vary by config.
 */
export function shellExecuteToolFor(
  config?: ShellExecuteConfig,
  surface?: ShellToolSurface,
): ToolDefinition {
  const docker = (config?.sandbox ?? (sandboxDockerEnabled() ? "docker" : "host")) === "docker";
  // One source: the description lists the same allow-list the call is judged against.
  const inputPolicy = shellInputPolicyFor(config);
  const allowed = inputPolicy.allowedCommands;
  const notEnabled = optInCommandsNotGranted(allowed);
  const escalated =
    !docker && config?.dockerEscalation?.enabled === true
      ? ESCALATABLE.filter((c) => allowed.includes(c))
      : [];

  const classifierMode = inputPolicy.allowlistMode === "classifier";
  const description = [
    `Execute a shell command. ${describeShellLocation(config, surface, docker)}`,
    classifierMode
      ? "Invoke shell-execute as a tool function call (it is not a shell binary — never write $(shell-execute ...) inside prose or commands)."
      : "",
    "Paths must stay inside the working directory: absolute paths elsewhere, `..` escapes and ~ are refused. " +
      "Each call is a fresh shell starting there (cd does not persist).",
    classifierMode
      ? "Supports standard CLI tools (git, gh, rg, jq, awk, sed, find, curl GET, etc.), pipes (|), && / ; chaining, for/while loops, local variables ($v, \"$v\", ${v} bound in the same command), and $(...) read chains."
      : `Allowed commands: ${allowed.join(", ")}.`,
    !classifierMode && notEnabled.length > 0 ? `Not enabled (developer opt-in required): ${notEnabled.join(", ")}.` : "",
    escalated.length > 0
      ? `Inline code for ${escalated.join(", ")} (-e/--eval/-c) runs in an isolated Docker container with no host files.`
      : "",
    config?.blockedPatterns
      ? "Commands matching the configured block-list are refused."
      : "Always blocked: rm, sudo, chmod 7xx, chown, kill, mkfs, dd, eval, piping into a shell, " +
        "find -exec/-delete, git -c, trailing &.",
    classifierMode
      ? "Unbound environment variables ($SECRET), backticks, process substitution, and writes outside the workspace remain blocked."
      : "No shell expansion ($VAR, ${...}, $(...), backticks) or process substitution.",
    "Returns { executed, output, exitCode, stderr, truncated }.",
  ]
    .filter((s) => s !== "")
    .join(" ");

  return {
    name: "shell-execute",
    description,
    parameters: [
      {
        name: "command",
        type: "string",
        description: classifierMode
          ? "The shell command to execute. Compose multi-step inspection with pipes (|), &&/;, for/while loops, local variables, and $(...) read chains. " +
            "Use paths relative to the working directory. " +
            "Examples: 'git log --oneline -5', 'for d in packages/*; do echo \"$d: $(git log -1 --oneline -- \"$d\")\"; done'."
          : "The shell command to execute. Every piped or chained segment must start with an allowed command. " +
            "Use paths relative to the working directory. " +
            "Examples: 'git log --oneline -5', 'ls -la', 'cat README.md'.",
        required: true,
      },
      {
        name: "background",
        type: "boolean",
        description:
          "When true, start the command in the background and return immediately with { processId, status: 'running', message }. " +
          "You are not notified when it finishes: use manage-processes to see its output or stop it. " +
          "Fails without running the command when this shell cannot run background processes. Defaults to false.",
        required: false,
      },
      {
        name: "label",
        type: "string",
        description: "Optional human-readable label for a background command.",
        required: false,
      },
      {
        name: "isDaemon",
        type: "boolean",
        description: "Optional flag marking a background command as a long-running daemon.",
        required: false,
      },
    ],
    returnType:
      "{ executed: true, output: string, stderr: string, exitCode: number, truncated: boolean, fullOutput?: string, fullStderr?: string, " +
      "timedOut?: true, note?: string } | " +
      "{ executed: false, success: false, error: string } — the success: false on denials marks it a FAILED observation (error-recovery guidance fires)",
    category: "system",
    riskLevel: "high",
    // Follows the handler's kill timeout (same 30s default as shellExecuteHandler)
    // plus a grace margin, so a configured timeout is not capped by ToolService.
    timeoutMs: (config?.timeoutMs ?? 30_000) + SHELL_TIMEOUT_GRACE_MS,
    requiresApproval: true,
    mutatesExternalState: true,
    // Per-call effect so a posture gate runs `ls` / `git log` without approval and
    // stops `rm`. `trustedCommands` / `readSafeCommands` lift matching unknown runners.
    effectOf: (args) =>
      classifyShellCommand(String(args?.command ?? ""), {
        trustedCommands: config?.trustedCommands,
        workspaceRoots: config?.workspaceRoots,
        readSafeCommands: config?.readSafeCommands,
      }).effect,
    source: "builtin",
    // CAN write files via redirects / commands — file producer (audit 01-F1 / C2).
    produces: "file",
    // Same `allowed` / `notEnabled` the description above is built from.
    // Same policy the handler enforces, so an out-of-policy command is refused
    // with the handler's exact text before a human is asked to approve it.
    // Working-directory checks (path confinement, `cd`) are left to execution.
    preflight: (args) => {
      const verdict = checkShellInput(args, inputPolicy, undefined);
      return verdict.denied ? verdict.error : undefined;
    },
    commandPolicy: {
      allowedCommands: allowed,
      notEnabledCommands: notEnabled,
      sandbox: docker ? "docker" : "host",
      workingDirectory: describeShellLocation(config, surface, docker),
    },
  };
}

/**
 * Default-mode definition (no config, not workspace-hosted). Kept for callers
 * that need the tool's name/flags without a config; runtime registration
 * should use {@link shellExecuteToolFor} with the resolved terminal config.
 */
export const shellExecuteTool: ToolDefinition = shellExecuteToolFor();
