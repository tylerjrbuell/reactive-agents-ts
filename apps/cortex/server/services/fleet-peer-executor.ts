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
  emitErrorSwallowed,
  errorTag,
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
import { durableApprovals } from "./durable-approvals.js";
import { gatewayConfigToBuildParams } from "./gateway-process-manager.js";
import { receiptOfResult, storeRunReceipt } from "./run-receipt.js";
import type { RunEventSink } from "./structured-output-event.js";
import { APPROVAL_POSTURES, narrowToolPosture, resolveToolPostureBundle, toolPostureRunOption, type ToolPosture } from "./tool-posture.js";

function parseConfigJson(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * The one delegation narrowing rule: the posture a child may actually run with, never more permissive
 * than `parent`. Canonical postures follow the ordered ladder (`narrowToolPosture`). The legacy
 * `explicit` posture is not on that ladder: it allows `write` and `unknown` tools without approval, which
 * every canonical posture except `explicit` itself holds for a person, so a child cannot be granted
 * `explicit` unless the parent already is `explicit` (the parent posture is returned instead).
 * Under an `explicit` parent a child may take any canonical posture up to `edits-only`.
 */
export function narrowPosture(parent: ToolPosture, requested: ToolPosture): ToolPosture {
  if (requested === parent) return parent;
  if (requested === "explicit") return parent;
  if (parent === "explicit") {
    return APPROVAL_POSTURES.indexOf(requested) <= APPROVAL_POSTURES.indexOf("edits-only")
      ? requested
      : "explicit";
  }
  return narrowToolPosture(parent, requested);
}

/**
 * Cap a posture carried in a runtime policy by the narrowed egress flags. The runtime narrows `posture`
 * and `egress` independently (`parent.posture ?? child.posture`), so an `auto` posture can arrive with
 * egress that has lost write and shell (a legacy `explicit` side narrowed it): that is `explicit`.
 */
function capPostureByEgress(posture: ToolPosture, egress: DelegationToolPolicy["egress"]): ToolPosture {
  if (!egress) return posture;
  if ((posture === "auto" || posture === "answer-for-me") && !egress.allowShell && !egress.allowFileWrite) {
    return "explicit";
  }
  return posture;
}

/**
 * Derive the Cortex `ToolPosture` a delegated child runs with from a narrowed runtime
 * `DelegationToolPolicy`. A canonical posture rides in `policy.posture`; a policy without one is the
 * legacy `explicit` posture (fail closed). When `parentPosture` is known the result is capped by it, so
 * delegation can never grant more than the parent holds.
 */
export function postureFromDelegationPolicy(
  policy: DelegationToolPolicy,
  parentPosture?: ToolPosture,
): ToolPosture {
  const derived: ToolPosture =
    policy.access === "read-only"
      ? "read-only"
      : capPostureByEgress(policy.posture ?? "explicit", policy.egress);
  return parentPosture === undefined ? derived : narrowPosture(parentPosture, derived);
}

/**
 * Posture a delegated leg runs with. The runtime narrows `policy.posture` against the parent only: its
 * contract/request merge (`mergePolicyRequests` in `@reactive-agents/runtime`) drops the leg's requested
 * posture, so `brief.policy` carries the parent posture, not the narrower one the leg asked for. The
 * requested posture on the leg input is therefore applied here as one more narrowing step.
 */
export function resolveLegPosture(
  briefPolicy: DelegationToolPolicy,
  requestedPolicy: DelegationToolPolicy | undefined,
  parentPosture?: ToolPosture,
): ToolPosture {
  const fromBrief = postureFromDelegationPolicy(briefPolicy, parentPosture);
  return requestedPolicy === undefined
    ? fromBrief
    : narrowPosture(fromBrief, postureFromDelegationPolicy(requestedPolicy, parentPosture));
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
  parentPosture?: ToolPosture,
  deps: { readonly buildAgent?: typeof buildCortexAgent } = {},
): FleetLegExecutor {
  const buildAgent = deps.buildAgent ?? buildCortexAgent;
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
        const narrowedPosture = resolveLegPosture(brief.policy, leg.requestedPolicy, parentPosture);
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

        const agent = await buildAgent({ ...buildParams, processOwner: { botId: peerRow.agent_id, runId: childRunId } });
        // With an ingest sink the child run's bus events are stored under its own run id, so the leg's
        // child run is a first-class run in Cortex (events, receipt) and not just a stats row. Without
        // a sink (unit overrides) nothing is forwarded.
        let unsubscribe: (() => void) | undefined;
        // A peer whose config asks a person (`detach`) can wait live: answered in Cortex while it runs.
        const unwatchLive = durableApprovals.watchLiveWaits(buildParams, { agentId: peerRow.agent_id, agent });
        try {
          if (ingest) {
            const agentId = peerRow.agent_id;
            unsubscribe = await agent.subscribe((event) => {
              Effect.runFork(
                ingest
                  .handleEvent(agentId, childRunId, { v: 1, agentId, runId: childRunId, event })
                  .pipe(
                    Effect.catchAll((err) =>
                      emitErrorSwallowed({ site: "cortex/server/services/fleet-peer-executor.ts:ingest", tag: errorTag(err) }),
                    ),
                  ),
              );
            });
          }
          // `taskId` ties the framework's run to the Cortex child run id the leg and its events are stored under.
          const result = await agent.run(brief.objective, {
            taskId: childRunId,
            ...toolPostureRunOption(postureBundle.posture),
          });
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
          unwatchLive();
          try { unsubscribe?.(); } catch { /* fire-and-forget: unsubscribe errors must not block teardown */ }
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
