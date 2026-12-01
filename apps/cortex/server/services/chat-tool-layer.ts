/**
 * The tool-layer settings a chat turn's agent is built with: the workspace, the extra directories
 * beside it and the host shell's options. They are the same keys the desk-run and gateway paths read,
 * so one stored config builds the same agent everywhere (`build-path-parity.test.ts`).
 */
import type { BuildCortexAgentParams } from "./build-cortex-agent.js";
import { parseCortexAdditionalRoots } from "./cortex-additional-roots.js";
import { parseCortexShellOptions } from "./cortex-agent-config.js";

/**
 * `workspace`, `additionalRoots` and `terminalShellOptions` from a normalised session config. A
 * tools-off chat (`enableTools: false`) gets none of them: it must not receive a tool layer.
 */
export function chatToolLayerParams(
  agentConfig: Readonly<Record<string, unknown>>,
  enableTools: boolean,
): Pick<BuildCortexAgentParams, "workspace" | "additionalRoots" | "terminalShellOptions"> {
  if (!enableTools) return {};
  const workspace = typeof agentConfig.workspace === "string" ? agentConfig.workspace.trim() : "";
  const additionalRoots = parseCortexAdditionalRoots(agentConfig.additionalRoots);
  const terminalShellOptions = parseCortexShellOptions(agentConfig.terminalShellOptions);
  return {
    ...(workspace !== "" ? { workspace } : {}),
    ...(additionalRoots ? { additionalRoots } : {}),
    ...(terminalShellOptions ? { terminalShellOptions } : {}),
  };
}
