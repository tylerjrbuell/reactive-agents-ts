/**
 * Scoped shell preset: `shell-execute` limited to a few named programs.
 *
 * Replaces the gh-cli and git-cli wrappers (owner decision 2026-11-10; the
 * gws-cli wrapper and `workspace` preset were removed outright, see
 * {@link REMOVED_BUILTIN_NAMES}). Those tools ran `<program> <command>`, so a model that wrote
 * the full command line ran `gh gh repo view ...`; a spike over 3,090 traces
 * found most of their failures were that confusion. The scoped shell takes
 * the full command line, so the class cannot happen.
 *
 * There is one execution path: the preset is only a {@link ShellExecuteConfig}
 * (allow-list = the programs) plus a description that names them. The guard,
 * sandbox, host environment, timeout and output cap are shell-execute's own.
 */
import type { Effect } from "effect";
import type { ToolDefinition } from "../types.js";
import type { ToolExecutionError } from "../errors.js";
import { sandboxDockerEnabled } from "../flags.js";
import { DEFAULT_ALLOWED_COMMANDS, shellExecuteHandler, type ShellExecuteConfig } from "./shell-execution.js";
import {
  describeShellLocation,
  shellExecuteToolFor,
  type ShellToolSurface,
} from "./shell-execute-definition.js";

/**
 * Programs each shell toolset alias grants (`.withTools({ builtins: ["git"] })`,
 * `.withTools({ builtins: "coding" })`).
 * The alias itself expands to include `shell-execute` in `BUILTIN_TOOLSET_ALIASES`;
 * this table says which programs that shell may run.
 *
 * `coding` grants `git` and `gh` (read-only by default via `gitReadOnly`) plus
 * the workspace-scoped `DEFAULT_ALLOWED_COMMANDS` allowlist. Code runners
 * (`bun`, `node`, `npm`, `python`, ...) remain opt-in and classify as
 * `"unknown"` under `classifyShellCommand` unless explicitly trusted via
 * `trustedCommands`.
 */
export const BUILTIN_SHELL_PRESETS = {
  git: ["git", "gh"],
  coding: [...DEFAULT_ALLOWED_COMMANDS, "gh"],
} as const satisfies Readonly<Record<string, readonly string[]>>;

/**
 * Removed wrapper tool names and the program each one ran. A request for one
 * of these names resolves to `shell-execute` scoped to that program, with a
 * deprecation notice (see `resolveBuiltinSelection`).
 */
export const DEPRECATED_CLI_TOOLS = {
  "gh-cli": "gh",
  "git-cli": "git",
} as const satisfies Readonly<Record<string, string>>;

/**
 * Removed built-in names that now select NO tool, and the program they used
 * to run. The `workspace` preset and `gws-cli` gave a shell scoped to `gws`
 * (Google Workspace CLI); owner decision 2026-11-10: gws is an ordinary shell
 * CLI and needs no dedicated toolset. Requesting one of these names logs a
 * deprecation telling the caller to enable the terminal and allow the
 * program. It never widens to a shell on its own.
 */
export const REMOVED_BUILTIN_NAMES = {
  workspace: "gws",
  "gws-cli": "gws",
} as const satisfies Readonly<Record<string, string>>;

/** Example command lines shown to the model, per known program. */
const EXAMPLES: Readonly<Record<string, string>> = {
  gh: "gh repo view owner/name",
  git: "git log --oneline -5",
};

const exampleFor = (program: string): string => EXAMPLES[program] ?? `${program} --help`;

/**
 * Shell config whose allow-list is exactly `programs`. Sandbox fields of
 * `base` (cwd, timeout, output cap, sandbox mode, audit) are kept; its command
 * lists are replaced, so nothing outside `programs` is allowed.
 *
 * The programs go in `additionalCommands` (with an empty base list) because
 * shell-execute resolves the host PATH directory of additional commands only:
 * a CLI installed in a user bin dir (gws under nvm, gh under Homebrew) runs.
 *
 * With git or gh in the list the shell is read-only (`gitReadOnly`, always
 * on, a base cannot turn it off): it runs only the read-only subcommands in
 * skills/shell-git-readonly.ts, because it asks for no approval. git sees
 * only the user's name and email (`inheritGitConfig`).
 *
 * `base.approvalCommands` passes through: a refused git/gh segment that
 * matches one of those rules runs (e.g. `["git push"]`). The caller must give
 * the same rules to the approval gate (`shellCallMatchesCommandRules`).
 */
export function scopedShellConfig(
  programs: readonly string[],
  base?: ShellExecuteConfig,
): ShellExecuteConfig {
  const list = [...new Set(programs)];
  return {
    ...base,
    allowedCommands: [],
    additionalCommands: list,
    commandAccess: undefined,
    // git commits need the user's identity; only user.name / user.email pass.
    inheritGitConfig: base?.inheritGitConfig ?? list.includes("git"),
    gitReadOnly: list.includes("git") || list.includes("gh") || base?.gitReadOnly === true,
  };
}

/**
 * The `shell-execute` definition for a scoped shell. Timeout and category
 * follow shell-execute; approval and risk are the removed wrappers'
 * (`requiresApproval: false`, `riskLevel: "medium"`). No approval is safe
 * only because a git/gh scoped shell is read-only (`gitReadOnly`). The
 * description names the allowed programs and asks for the full command line.
 */
export function scopedShellToolFor(
  programs: readonly string[],
  base?: ShellExecuteConfig,
  surface?: ShellToolSurface,
): ToolDefinition {
  const config = scopedShellConfig(programs, base);
  const list = config.additionalCommands ?? [];
  const names = list.join(", ");
  const examplePrograms =
    list.length <= 4
      ? list
      : [...list.filter((p) => Object.hasOwn(EXAMPLES, p)), ...list.filter((p) => !Object.hasOwn(EXAMPLES, p))].slice(0, 4);
  const examples = examplePrograms.map((p) => `\`${exampleFor(p)}\``).join(", ");
  const docker = (config.sandbox ?? (sandboxDockerEnabled() ? "docker" : "host")) === "docker";
  const generic = shellExecuteToolFor(config, surface);

  const description = [
    `Run ${names} commands. Write the full command, starting with the program name, e.g. ${examples}.`,
    `Only ${names} may run: every piped or chained segment must start with one of them.`,
    config.gitReadOnly === true
      ? "Read-only: git status, log, diff, show, blame, grep, fetch, rev-parse, ls-files, branch/tag (list), remote -v and similar; " +
        "gh view/list/status/diff/checks and GET `gh api`. Commits, pushes, config, checkouts, other writes and output redirects (>) are refused."
      : "",
    config.gitReadOnly === true && (config.approvalCommands ?? []).length > 0
      ? `These commands also run, after a human approves the call: ${(config.approvalCommands ?? []).join(", ")}.`
      : "",
    describeShellLocation(config, surface, docker),
    "Paths must stay inside the working directory. Each call is a fresh shell (cd does not persist).",
    "No shell expansion ($VAR, ${...}, $(...), backticks), process substitution or trailing &.",
    "Returns { executed, output, exitCode, stderr, truncated }.",
  ]
    .filter((s) => s !== "")
    .join(" ");

  return {
    ...generic,
    // The caller chose these programs by name and a git/gh shell is read-only
    // (gitReadOnly), so the posture is the old wrappers' (no approval, medium
    // risk), not the open terminal's. Plain shell-execute is unchanged.
    requiresApproval: false,
    riskLevel: "medium",
    description,
    parameters: [
      {
        name: "command",
        type: "string",
        description: `The full command line, starting with ${list.length === 1 ? names : list.length <= 4 ? `one of ${names}` : "an allowed program"}, e.g. ${examples}.`,
        required: true,
      },
    ],
  };
}

/**
 * Shell config for the read-only preset: `readOnlyShell` on (a command runs only
 * when `classifyShellCommand` proves it reads), `gitReadOnly` on, and `rg`
 * granted next to the default allow-list. `base` keeps its sandbox fields and
 * `env`; `approvalCommands`, `trustedCommands` and `backgroundProcessService`
 * are dropped, so nothing can lift a refusal or outlive the call.
 */
export function readOnlyShellConfig(base?: ShellExecuteConfig): ShellExecuteConfig {
  return {
    ...base,
    additionalCommands: [...new Set([...(base?.additionalCommands ?? []), "rg"])],
    readOnlyShell: true,
    allowlistMode: "strict",
    gitReadOnly: true,
    inheritGitConfig: base?.inheritGitConfig ?? true,
    approvalCommands: undefined,
    trustedCommands: undefined,
    backgroundProcessService: undefined,
  };
}

/**
 * The `shell-execute` definition for the read-only shell. It declares no
 * approval and no external mutation (`requiresApproval: false`,
 * `mutatesExternalState: false`, `riskLevel: "low"`): that is safe only because
 * the handler and `preflight` refuse every command not proven `read` before it
 * runs. A write, a destructive command, an unknown program, an output redirect,
 * `bash -c` or `node -e` is refused, not escalated to a human.
 */
export function readOnlyShellToolFor(base?: ShellExecuteConfig, surface?: ShellToolSurface): ToolDefinition {
  const config = readOnlyShellConfig(base);
  const generic = shellExecuteToolFor(config, surface);
  return {
    ...generic,
    description:
      `Run read-only shell commands (ls, cat, head, tail, wc, grep, rg, jq, git status/log/diff/show, ...). ` +
      `Anything that could write, delete, run code or reach outside the working directory is refused: ` +
      `output redirects (>), sed -i, rm, bash -c, node -e, package scripts. ` +
      generic.description,
    requiresApproval: false,
    mutatesExternalState: false,
    riskLevel: "low",
  };
}

/**
 * A read-only shell ready to register: definition plus handler, fail-closed.
 * Register it in place of shell-execute (same name; not both).
 */
export function createReadOnlyShellTool(base?: ShellExecuteConfig, surface?: ShellToolSurface): ScopedShellTool {
  return {
    definition: readOnlyShellToolFor(base, surface),
    handler: shellExecuteHandler(readOnlyShellConfig(base)),
  };
}

/** A scoped shell ready to register: definition plus shell-execute handler. */
export interface ScopedShellTool {
  readonly definition: ToolDefinition;
  readonly handler: (args: Record<string, unknown>) => Effect.Effect<unknown, ToolExecutionError>;
}

/**
 * `shell-execute` limited to `programs`, e.g. `scopedShellTool(["git", "gh"])`.
 * Register it in place of shell-execute; do not register both (same name).
 * When the full terminal is also on, add the programs to the terminal's
 * `additionalCommands` instead.
 */
export function scopedShellTool(
  programs: readonly string[],
  base?: ShellExecuteConfig,
  surface?: ShellToolSurface,
): ScopedShellTool {
  return {
    definition: scopedShellToolFor(programs, base, surface),
    handler: shellExecuteHandler(scopedShellConfig(programs, base)),
  };
}
