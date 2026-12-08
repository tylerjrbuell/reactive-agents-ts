import type { KernelPulseConfig } from "../../../types/kernel-meta-tools.js";

/**
 * Shapes the `pulse` response by the run's `pulseConfig`. Both switches default
 * to true (today's behaviour: the full response). Setting one to false drops
 * that section from what the model reads.
 */
export function applyPulseConfig(response: unknown, config: KernelPulseConfig | undefined): unknown {
  if (!config || typeof response !== "object" || response === null) return response;
  const dropped = new Set<string>();
  if (config.includeBehavior === false) dropped.add("behavior");
  if (config.includeControllerDecisions === false) dropped.add("controller");
  return Object.fromEntries(Object.entries(response).filter(([key]) => !dropped.has(key)));
}
