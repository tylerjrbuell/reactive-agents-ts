/**
 * The host-shell settings Cortex applies in code, on top of the AgentConfig `terminal` data
 * (`shellTerminalOption`: command lists, `allowlistMode`, the verify command's `trustedCommands`):
 *
 * - `terminalShellReadOnly`: the Read-only posture's shell (`readOnlyShellConfig`): a command runs
 *   only when `classifyShellCommand` proves it reads, everything else is refused before it runs.
 *   `ShellConfigSchema` carries `readOnlyShell` but not the preset's `gitReadOnly` and `rg` grant,
 *   so the preset itself is code.
 * - `terminalShellEnv`: the run's `CORTEX_RUN_TOKEN` and `CORTEX_URL` (`ShellExecuteConfig.env`).
 *   `env` is code-only so a token never enters an exported or traced config.
 *
 * `buildCortexAgent` applies the result through `.withTools({ terminal })`, which replaces the
 * config value the data path set, so the data path's value is the base.
 */
import { readOnlyShellConfig, type ShellExecuteConfig } from "@reactive-agents/tools";

/** The params {@link shellOverlayOption} reads. */
export interface ShellOverlayParams {
  /** Build the Read-only posture's shell. */
  readonly terminalShellReadOnly?: boolean | undefined;
  /**
   * Environment variables handed to the shell. The object is read at each call, so a caller may
   * change its entries between turns of one cached agent (the per-turn run token).
   */
  readonly terminalShellEnv?: Record<string, string> | undefined;
}

/**
 * The `terminal` value to apply over the data path's one, or `undefined` when no overlay is set.
 * Pure; `base` is `shellTerminalOption(params)` (`true` when nothing is customised). The Read-only
 * preset drops `trustedCommands` and forces `allowlistMode: "strict"`: nothing may lift a refusal there.
 */
export function shellOverlayOption(
  params: ShellOverlayParams,
  base: true | ShellExecuteConfig,
): ShellExecuteConfig | undefined {
  const readOnly = params.terminalShellReadOnly === true;
  if (!readOnly && params.terminalShellEnv === undefined) return undefined;
  const config: ShellExecuteConfig = {
    ...(base === true ? {} : base),
    ...(params.terminalShellEnv !== undefined ? { env: params.terminalShellEnv } : {}),
  };
  return readOnly ? readOnlyShellConfig(config) : config;
}
