/**
 * Per-run configuration of `shell-execute` that is not about which programs
 * may run: extra child environment, trusted command rules for effect
 * classification, and the read-only mode. A leaf module so
 * `shell-execution.ts` (pinned at its exact LOC ceiling) only extends the type.
 */

/** Config extension for the spawned shell's environment and effect classification. */
export interface ShellRunConfig {
  /**
   * Extra environment variables for the child shell (for example
   * `CORTEX_RUN_TOKEN`, `CORTEX_URL`), merged on top of the minimal host
   * environment WITHOUT widening what is inherited from the host process.
   *
   * Keys that could change which code runs are dropped (see
   * {@link FORBIDDEN_SHELL_ENV_KEYS}): `PATH`, `LD_*`, `DYLD_*`, `NODE_OPTIONS`,
   * `BUN_OPTIONS`, `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `BASH_ENV`, `ENV`, `IFS`,
   * and the other loader, git and shell-startup hooks. `HOME` and `TMPDIR`
   * stay the confined scratch directories.
   */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Command rules (`"bun test"`, `"npm run build"`) a human trusts. A call
   * that matches is classified `"write"` instead of `"unknown"` by the tool's
   * `effectOf`. Does not widen the allow-list: the program must still be granted.
   */
  readonly trustedCommands?: readonly string[];
  /**
   * Absolute directories a write may touch in effect classification. Relative
   * paths that stay under the working directory are always inside.
   */
  readonly workspaceRoots?: readonly string[];
  /**
   * Command rules known to only read: an otherwise unknown command that
   * matches is classified `"read"` instead of `"unknown"` by the tool's
   * `effectOf`. Does not widen the allow-list.
   */
  readonly readSafeCommands?: readonly string[];
  /**
   * Refuse, before execution, every command `classifyShellCommand` does not
   * prove `"read"`: a write, a destructive command, an unknown one or an
   * unparsable one. Fail-closed. Set by {@link readOnlyShellConfig}.
   */
  readonly readOnlyShell?: boolean;
}

/** Exact names never passed from {@link ShellRunConfig.env} to the child. */
export const FORBIDDEN_SHELL_ENV_KEYS: ReadonlySet<string> = new Set([
  "PATH", "HOME", "TMPDIR", "IFS", "ENV", "BASH_ENV", "SHELLOPTS", "BASHOPTS", "PS4", "PROMPT_COMMAND", "CDPATH",
  "NODE_OPTIONS", "BUN_OPTIONS", "NODE_PATH", "PYTHONPATH", "PYTHONSTARTUP", "RUBYOPT", "PERL5OPT",
  "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS", "SSH_ASKPASS", "GIT_EXEC_PATH", "GIT_PROXY_COMMAND", "GIT_EXTERNAL_DIFF",
  "GIT_PAGER", "GIT_EDITOR", "GIT_TEMPLATE_DIR", "PAGER", "EDITOR", "VISUAL", "GIT_CONFIG", "GIT_DIR", "GIT_WORK_TREE",
]);

/** Name prefixes never passed: dynamic-loader and exported-function injection, git config injection. */
const FORBIDDEN_SHELL_ENV_PREFIXES: readonly string[] = ["LD_", "DYLD_", "BASH_FUNC_", "GIT_CONFIG_"];

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Whether `key` may be passed to the child shell: a plain variable name that
 * is not in {@link FORBIDDEN_SHELL_ENV_KEYS} and has no forbidden prefix.
 * Names compare case-sensitively except the prefixes, which also match lowercase.
 */
export function isAllowedShellEnvKey(key: string): boolean {
  if (!ENV_NAME.test(key) || FORBIDDEN_SHELL_ENV_KEYS.has(key)) return false;
  const upper = key.toUpperCase();
  return !FORBIDDEN_SHELL_ENV_PREFIXES.some((p) => upper.startsWith(p));
}

/**
 * The entries of `env` the child may receive: forbidden or malformed names and
 * values holding a NUL byte are dropped. Never throws.
 */
export function sanitizeShellEnv(env: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (env === undefined) return out;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string" && !value.includes("\0") && isAllowedShellEnvKey(key)) out[key] = value;
  }
  return out;
}
