/**
 * `rax run` config-parity validation (GitHub #314 Invariant 5).
 *
 * Every field of `AgentConfig` must either change `rax run` behaviour or make
 * `rax run` exit 2 naming the field — never be dropped silently.
 *
 * `rax run` executes one task via `agent.runStream()` and exits; it never calls
 * `agent.start()` or exposes a health endpoint. Daemon-only gateway/channel
 * settings, server-only health checks, standalone `outputSchemaOptions`,
 * incomplete `agentTools` rows, and deprecated no-op keys are rejected with
 * exit 2 before any agent is built.
 */
import type { AgentConfig } from "@reactive-agents/runtime";

/** One `AgentConfig` field that `rax run` cannot honour. */
export interface RunConfigParityProblem {
  /** Dotted key path in the agent file (e.g. `gateway.port`). */
  readonly path: string;
  /** Why `rax run` cannot honour it. */
  readonly reason: string;
}

const DAEMON_REASON = "only runs in a persistent gateway (agent.start()), not one-shot `rax run`";
const SERVER_HEALTH_REASON = "health checks apply to long-lived servers, not one-shot `rax run`";
const DEPRECATED_NOOP_REASON = "deprecated and has no effect; remove it from the agent file";

/**
 * Inspect an admitted `AgentConfig` for fields that one-shot `rax run` cannot
 * honour. Returns an empty array when every set field takes effect.
 *
 * @param config - The admitted `AgentConfig` loaded from `--agent <file>`
 * @returns Structured parity problems (non-empty means `rax run` must exit 2)
 */
export function validateRunAgentConfig(config: AgentConfig): readonly RunConfigParityProblem[] {
  const problems: RunConfigParityProblem[] = [];

  // ─── Daemon-only gateway fields (allowlist: only gateway.policies.requireApprovalFor applies in rax run) ─
  const gw = config.gateway;
  if (gw !== undefined) {
    let gwReported = false;
    for (const [key, value] of Object.entries(gw)) {
      if (key === "policies" || value === undefined) continue;
      problems.push({ path: `gateway.${key}`, reason: DAEMON_REASON });
      gwReported = true;
    }
    const policies = gw.policies;
    if (policies !== undefined) {
      let policyReported = false;
      for (const [key, value] of Object.entries(policies)) {
        if (key === "requireApprovalFor" || value === undefined) continue;
        problems.push({ path: `gateway.policies.${key}`, reason: DAEMON_REASON });
        policyReported = true;
        gwReported = true;
      }
      const hasApprovalGate = (policies.requireApprovalFor?.length ?? 0) > 0;
      if (!policyReported && !hasApprovalGate) {
        problems.push({ path: "gateway.policies", reason: DAEMON_REASON });
        gwReported = true;
      }
    }
    const hasSupportedGateway = (policies?.requireApprovalFor?.length ?? 0) > 0;
    if (!gwReported && !hasSupportedGateway) {
      problems.push({ path: "gateway", reason: DAEMON_REASON });
    }
  }

  // ─── Daemon-only channel routing ─────────────────────────────────────────────
  if (config.channelRoutes !== undefined) {
    problems.push({ path: "channelRoutes", reason: DAEMON_REASON });
  }

  // ─── Server-only health checks ───────────────────────────────────────────────
  if (config.features?.healthCheck === true) {
    problems.push({ path: "features.healthCheck", reason: SERVER_HEALTH_REASON });
  }
  if (config.observability?.health === true) {
    problems.push({ path: "observability.health", reason: SERVER_HEALTH_REASON });
  }

  // ─── Standalone outputSchemaOptions (dropped by config-calls without schema) ─
  if (config.outputSchemaOptions !== undefined && config.outputSchema === undefined) {
    problems.push({
      path: "outputSchemaOptions",
      reason: "requires outputSchema to be set (on its own it has no effect)",
    });
  }

  // ─── Incomplete agentTools rows (skipped by config-calls) ────────────────────
  if (config.agentTools !== undefined) {
    config.agentTools.forEach((entry, index) => {
      if (entry.agent === undefined && entry.remoteUrl === undefined) {
        problems.push({
          path: `agentTools[${index}]`,
          reason: `agent tool "${entry.name}" must set either agent or remoteUrl`,
        });
      }
    });
  }

  // ─── Deprecated no-op keys (SILENT_KEYS in config-key-census.test.ts) ────────
  if (config.reasoning?.adaptive?.learning !== undefined) {
    problems.push({ path: "reasoning.adaptive.learning", reason: DEPRECATED_NOOP_REASON });
  }
  if (config.reasoning?.strategies?.reactive?.toolElaboration !== undefined) {
    problems.push({
      path: "reasoning.strategies.reactive.toolElaboration",
      reason: DEPRECATED_NOOP_REASON,
    });
  }
  if (config.reactiveIntelligence?.entropy?.trajectoryTracking !== undefined) {
    problems.push({
      path: "reactiveIntelligence.entropy.trajectoryTracking",
      reason: DEPRECATED_NOOP_REASON,
    });
  }
  if (config.reactiveIntelligence?.controller?.branching !== undefined) {
    problems.push({
      path: "reactiveIntelligence.controller.branching",
      reason: DEPRECATED_NOOP_REASON,
    });
  }
  if (config.reactiveIntelligence?.controller?.causalAttribution !== undefined) {
    problems.push({
      path: "reactiveIntelligence.controller.causalAttribution",
      reason: DEPRECATED_NOOP_REASON,
    });
  }
  if (config.reactiveIntelligence?.controller?.contextCompression !== undefined) {
    problems.push({
      path: "reactiveIntelligence.controller.contextCompression",
      reason: DEPRECATED_NOOP_REASON,
    });
  }
  if (config.reactiveIntelligence?.learning?.skillDir !== undefined) {
    problems.push({
      path: "reactiveIntelligence.learning.skillDir",
      reason: DEPRECATED_NOOP_REASON,
    });
  }
  if (
    typeof config.metaTools === "object" &&
    config.metaTools.pulseConfig?.useLLMRecommendation !== undefined
  ) {
    problems.push({
      path: "metaTools.pulseConfig.useLLMRecommendation",
      reason: DEPRECATED_NOOP_REASON,
    });
  }

  return problems;
}

/**
 * Format parity problems into a message + detail pair for `exitUsageError` (exit 2).
 *
 * @param problems - Non-empty list returned by {@link validateRunAgentConfig}
 * @returns Message and actionable detail for stderr
 */
export function formatRunConfigParityError(
  problems: readonly RunConfigParityProblem[],
): { readonly message: string; readonly detail: string } {
  const lines = problems.map((p) => `  - ${p.path}: ${p.reason}`).join("\n");
  return {
    message: `agent file contains field(s) that \`rax run\` cannot honour:\n${lines}`,
    detail: "Remove unsupported fields for one-shot `rax run`, or run the agent from code (`agent.start()` / `rax serve`).",
  };
}
