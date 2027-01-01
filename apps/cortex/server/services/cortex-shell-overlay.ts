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
  /** Effective workspace root (or session scratch root) for `classifyShellCommand` workspace-aware writes. */
  readonly workspace?: string | undefined;
  /** Additional permitted roots alongside `workspace`. */
  readonly additionalRoots?: readonly { readonly path: string }[] | undefined;
}

const SESSION_SCRATCH_ROOT_RE = /(?:^|\/)rax-scratch\/[^/]+(?:\/|$)/;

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
  const ws = params.workspace?.trim();
  const scratchRoots = ws && SESSION_SCRATCH_ROOT_RE.test(ws) ? [ws] : [];
  const hasScratchRoots = scratchRoots.length > 0;
  if (!readOnly && params.terminalShellEnv === undefined && !hasScratchRoots) return undefined;
  const baseCfg = base === true ? {} : base;
  const mergedRoots = hasScratchRoots
    ? [...new Set([...(baseCfg.workspaceRoots ?? []), ...scratchRoots])]
    : baseCfg.workspaceRoots;
  const config: ShellExecuteConfig = {
    ...baseCfg,
    ...(mergedRoots && mergedRoots.length > 0 ? { workspaceRoots: mergedRoots } : {}),
    ...(params.terminalShellEnv !== undefined ? { env: params.terminalShellEnv } : {}),
  };
  return readOnly ? readOnlyShellConfig(config) : config;
}
