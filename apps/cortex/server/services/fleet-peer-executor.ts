/**
 * Live peer Bot executor for governed fleet delegation legs (Item 185).
 *
 * Builds the target peer Bot with its narrowed `child ⊆ parent` posture and
 * carved child budget via `gatewayConfigToBuildParams` + `buildCortexAgent`,
 * executes `agent.run(brief.objective)`, records run stats & receipt, and
 * projects a C5 `RunAssessmentContract` + `DelegationReport`.
 */
import { Effect } from "effect";
import {
  deriveRunAssessment,
  generateTaskId,
  type RunAssessmentContract,
  type RunAssessmentVerdict,
} from "@reactive-agents/core";
import {
  FleetDelegationError,
  type DelegationBrief,
  type DelegationReport,
  type DelegationToolPolicy,
  type FleetDelegationLegInput,
  type FleetLegExecutionOutcome,
  type FleetLegExecutor,
} from "@reactive-agents/runtime";
import { getGatewayAgent, updateRunStats, upsertRun } from "../db/queries.js";
import { getEnabledMcpConfigsByIds } from "../db/mcp-queries.js";
import { isRecord } from "./autonomics-config.js";
import { buildCortexAgent } from "./build-cortex-agent.js";
import { normalizeCortexAgentConfig } from "./cortex-agent-config.js";
import type { FleetTeamDb } from "./fleet-team.js";
import { gatewayConfigToBuildParams } from "./gateway-process-manager.js";
import { receiptOfResult, storeRunReceipt } from "./run-receipt.js";
import type { RunEventSink } from "./structured-output-event.js";
import { resolveToolPostureBundle, type ToolPosture } from "./tool-posture.js";

function parseConfigJson(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Derive Cortex's 3-step `ToolPosture` from a narrowed runtime `DelegationToolPolicy`. */
export function postureFromDelegationPolicy(policy: DelegationToolPolicy): ToolPosture {
  if (policy.access === "read-only") return "read-only";
  if (policy.egress?.allowFileWrite || policy.egress?.allowShell) return "auto";
  return "explicit";
}

function normalizeReceiptVerdict(raw: unknown, success: boolean): RunAssessmentVerdict {
  if (
    raw === "tool-grounded" ||
    raw === "partially-grounded" ||
    raw === "ungrounded" ||
    raw === "abstained" ||
    raw === "failed"
  ) {
    return raw;
  }
  return success ? "partially-grounded" : "failed";
}

function buildChildAssessment(input: {
  readonly runId: string;
  readonly success: boolean;
  readonly durationMs: number;
  readonly tokensUsed: number;
  readonly costUsd: number;
  readonly stepsCount: number;
  readonly receipt: ReturnType<typeof receiptOfResult>;
}): RunAssessmentContract {
  const verdict = normalizeReceiptVerdict(input.receipt?.verdict, input.success);
  const toolsUsed = Array.isArray(input.receipt?.toolsUsed) ? input.receipt.toolsUsed : [];
  const deliverables = Array.isArray(input.receipt?.deliverables) ? input.receipt.deliverables : [];
  const toolCallsOk = toolsUsed.reduce(
    (sum, t) => sum + (typeof t.succeeded === "number" && Number.isFinite(t.succeeded) ? t.succeeded : 0),
    0,
  );
  const toolCallsFailed = toolsUsed.reduce(
    (sum, t) => sum + (typeof t.failed === "number" && Number.isFinite(t.failed) ? t.failed : 0),
    0,
  );
  const deliverablesProduced =
    deliverables.length > 0
      ? deliverables.filter((d) => d.status === "produced").length
      : input.success
        ? 1
        : 0;
  const deliverablesMissing =
    deliverables.length > 0
      ? deliverables.filter((d) => d.status === "missing").length
      : input.success
        ? 0
        : 1;
  return deriveRunAssessment({
    runId: input.runId,
    assessedAt: new Date().toISOString(),
    trace: {
      outcome: input.success ? "completed" : "failed",
      durationMs: Math.max(0, input.durationMs),
      iterations: Math.max(1, input.stepsCount),
    },
    receipt: {
      verdict,
      confidence:
        typeof input.receipt?.confidence === "number" && Number.isFinite(input.receipt.confidence)
          ? input.receipt.confidence
          : input.success
            ? 0.85
            : 0.1,
      toolsUsedCount: toolsUsed.length,
      toolCallsOk,
      toolCallsFailed,
      deliverablesProduced,
      deliverablesMissing,
    },
    btps: {
      totalBilledTokens: Math.max(0, input.tokensUsed),
      solvedTasks: input.success ? 1 : 0,
      estimatedCostUsd: Math.max(0, input.costUsd),
    },
  });
}

/**
 * Default live peer Bot executor for {@link runGovernedDelegationPlan}.
 */
export function createLivePeerBotExecutor(
  db: FleetTeamDb,
  ingest?: RunEventSink,
): FleetLegExecutor {
  return (brief: DelegationBrief, leg: FleetDelegationLegInput) => {
    const peerRow = getGatewayAgent(db, leg.peerBotId);
    if (!peerRow) {
      return Effect.fail(
        new FleetDelegationError({
          code: "execution-failed",
          message: `Peer bot "${leg.peerBotId}" not found in cortex_agents.`,
          delegationId: brief.delegationId,
          peerBotId: leg.peerBotId,
        }),
      );
    }
    return Effect.tryPromise({
      try: async (): Promise<FleetLegExecutionOutcome> => {
        const rawConfig = normalizeCortexAgentConfig(parseConfigJson(peerRow.config));
        const narrowedPosture = postureFromDelegationPolicy(brief.policy);
        const existingBudget = isRecord(rawConfig.budget) ? rawConfig.budget : {};
        const childBudget: Record<string, unknown> = {
          ...existingBudget,
          ...(brief.budget.maxCostUsd !== undefined ? { costLimit: brief.budget.maxCostUsd } : {}),
          ...(brief.budget.maxTokens !== undefined ? { tokenLimit: brief.budget.maxTokens } : {}),
        };
        const effectiveConfig: Record<string, unknown> = {
          ...rawConfig,
          toolPosture: narrowedPosture,
          budget: childBudget,
          ...(brief.budget.maxIterations !== undefined ? { maxIterations: brief.budget.maxIterations } : {}),
        };

        const mcpServerIds = Array.isArray(effectiveConfig.mcpServerIds)
          ? effectiveConfig.mcpServerIds.filter((id): id is string => typeof id === "string")
          : [];
        const mcpConfigs = mcpServerIds.length > 0 ? getEnabledMcpConfigsByIds(db, mcpServerIds) : [];
        const postureBundle = resolveToolPostureBundle(effectiveConfig, db, { headless: true });
        const buildParams = gatewayConfigToBuildParams({
          agentId: peerRow.agent_id,
          name: peerRow.name || peerRow.agent_id,
          config: effectiveConfig,
          mcpConfigs,
          posture: postureBundle,
        });

        const childRunId = generateTaskId();
        const startedAt = Date.now();
        upsertRun(
          db,
          peerRow.agent_id,
          childRunId,
          `${peerRow.name || peerRow.agent_id} (delegated)`,
        );

        const agent = await buildCortexAgent(buildParams);
        try {
          const result = await agent.run(brief.objective);
          const durationMs =
            typeof result.metadata?.duration === "number" && Number.isFinite(result.metadata.duration)
              ? result.metadata.duration
              : Math.max(1, Date.now() - startedAt);
          const tokensUsed =
            typeof result.metadata?.tokensUsed === "number" && Number.isFinite(result.metadata.tokensUsed)
              ? result.metadata.tokensUsed
              : 0;
          const costUsd =
            typeof result.metadata?.cost === "number" && Number.isFinite(result.metadata.cost)
              ? result.metadata.cost
              : 0;
          const stepsCount =
            typeof result.metadata?.stepsCount === "number" && Number.isFinite(result.metadata.stepsCount)
              ? result.metadata.stepsCount
              : 1;

          updateRunStats(db, childRunId, {
            status: result.success ? "completed" : "failed",
            completedAt: Date.now(),
            iterationCount: stepsCount,
            tokensUsed,
            cost: costUsd,
          });
          storeRunReceipt(ingest, { agentId: peerRow.agent_id, runId: childRunId }, result);

          const receipt = receiptOfResult(result);
          const assessment = buildChildAssessment({
            runId: childRunId,
            success: result.success,
            durationMs,
            tokensUsed,
            costUsd,
            stepsCount,
            receipt,
          });

          const summaryText = (result.output ?? "").trim() || (result.success ? "Completed." : "Peer execution failed.");
          const reportedStatus: DelegationReport["reportedStatus"] = !result.success
            ? "failed"
            : assessment.receiptVerdict === "ungrounded" || assessment.receiptVerdict === "abstained"
              ? "partial"
              : "completed";
          const report: DelegationReport = {
            schemaVersion: "c5-delegation-report.v1",
            delegationId: brief.delegationId,
            childRunId,
            reportedStatus,
            summary: summaryText.slice(0, 4000),
            claimedTokensUsed: tokensUsed,
            claimedCostUsd: costUsd,
            completedAt: new Date().toISOString(),
          };
          return { report, assessment };
        } catch (err) {
          updateRunStats(db, childRunId, {
            status: "failed",
            completedAt: Date.now(),
          });
          throw err;
        } finally {
          await agent.dispose().catch(() => {});
        }
      },
      catch: (cause) =>
        new FleetDelegationError({
          code: "execution-failed",
          message:
            typeof cause === "object" && cause !== null && "message" in cause
              ? String((cause as { readonly message?: unknown }).message)
              : String(cause),
          delegationId: brief.delegationId,
          peerBotId: leg.peerBotId,
        }),
    });
  };
}
