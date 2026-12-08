import type { KernelPulseConfig } from "../../../types/kernel-meta-tools.js";

/**
 * Shapes the `pulse` response by the run's `pulseConfig`. Both switches default
 * to true (today's behaviour: the full response). Setting one to false drops
 * that section from what the model reads.
 */
export function applyPulseConfig(response: unknown, config: KernelPulseConfig | undefined): unknown {
  if (!config || typeof response !== "object" || response === null) return response;
  const shaped: Record<string, unknown> = { ...(response as Record<string, unknown>) };
  if (config.includeBehavior === false) delete shaped.behavior;
  if (config.includeControllerDecisions === false) delete shaped.controller;
  return shaped;
}
