/**
 * The host-shell settings Cortex applies in code, on top of the AgentConfig `terminal` data:
 *
 * - `terminalShellReadOnly`: the Read-only posture's shell (`readOnlyShellConfig`): a command runs
 *   only when `classifyShellCommand` proves it reads, everything else is refused before it runs.
 * - `terminalShellEnv`: the run's `CORTEX_RUN_TOKEN` and `CORTEX_URL` (`ShellExecuteConfig.env`).
 * - the verify command (`harness.verifyCommand`): the harness runs it through this shell at the exit
 *   gate, where the classifier would refuse a test runner as `unknown`. It is added to
 *   `trustedCommands` (classified `write`, so Auto runs it) and its program joins
 *   `additionalCommands`; no other command of that program is trusted.
 *
 * None has an AgentConfig form (`ShellConfigSchema` carries no `env`, `readOnlyShell` or
 * `trustedCommands`), which keeps the token out of every exported or traced config.
 * `buildCortexAgent` applies the result through `.withTools({ terminal })`, which replaces the
 * config value the data path set.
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
  /** Only `verifyCommand` is read. */
  readonly harness?: Record<string, unknown> | undefined;
}

/** The harness verify command, trimmed, or `undefined`. */
const verifyCommandOf = (params: ShellOverlayParams): string | undefined => {
  const v = params.harness?.verifyCommand;
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
};

/**
 * The `terminal` value to apply over the data path's one, or `undefined` when no overlay is set.
 * Pure; `base` is `shellTerminalOption(params)` (`true` when nothing is customised).
 */
export function shellOverlayOption(
  params: ShellOverlayParams,
  base: true | ShellExecuteConfig,
): ShellExecuteConfig | undefined {
  const verify = verifyCommandOf(params);
  const readOnly = params.terminalShellReadOnly === true;
  if (!readOnly && params.terminalShellEnv === undefined && verify === undefined) return undefined;
  const start: ShellExecuteConfig = base === true ? {} : base;
  const program = verify?.split(/\s+/)[0];
  const config: ShellExecuteConfig = {
    ...start,
    ...(params.terminalShellEnv !== undefined ? { env: params.terminalShellEnv } : {}),
    ...(verify !== undefined && program !== undefined
      ? {
          trustedCommands: [...new Set([...(start.trustedCommands ?? []), verify])],
          additionalCommands: [...new Set([...(start.additionalCommands ?? []), program])],
        }
      : {}),
  };
  // Read-only drops trusted commands: nothing may lift a refusal there.
  return readOnly ? readOnlyShellConfig(config) : config;
}
