import { Context, Effect, Layer } from "effect";
import type { Database } from "bun:sqlite";
import type { AgentEvent } from "@reactive-agents/core";
import {
  insertEvent,
  getRunAgentId,
  getGatewayAgent,
  upsertRun,
  updateRunStats,
  getNextSeq,
} from "../db/queries.js";
import { enforceRetention } from "../db/schema.js";
import { CortexEventBridge } from "./event-bridge.js";
import {
  isLifecycleEvent,
  parseWebhookConfigs,
  selectWebhookTargets,
  buildWebhookPayload,
  dispatchWebhooks,
} from "./webhook-dispatch.js";
import type { CortexIngestMessage, CortexLiveMessage } from "../types.js";
import { CORTEX_DESK_LIVE_AGENT_ID } from "../types.js";
import { CortexError } from "../errors.js";
import { completedStatusOf, runEndingOf } from "./run-ending.js";
import { strategyClaimsOf } from "@reactive-agents/ui-core";
import { runCostPatchOf, type RunCostPatch } from "./run-cost.js";
import { scrubSecrets } from "./secret-scrub.js";
import { RUN_RECEIPT_EVENT, receiptEventToStore } from "./run-receipt.js";
import { budgetAlertsAfter } from "./budget-ingest.js";
import { emitResourceChanged } from "./resource-events.js";
import { getBackgroundProcessRegistry } from "./background-process-registry.js";
import { syncRuntimeSubAgentIngestEvent } from "./bot-worker-runtime-bridge.js";

/** An `AgentEvent` as the loose record the run-fold helpers and wire payloads read (the one cast, in one place). */
const eventRecord = (event: AgentEvent): Record<string, unknown> => event as unknown as Record<string, unknown>;

const POLICY_REFUSAL_ERROR_RE =
  /\b(refused by policy|policy[- ]refused|denied by policy|blocked by policy|posture refusal|read-only (?:tool )?posture|read-only mode|outside (?:the )?(?:working|workspace) root)\b/i;

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function isPolicyRefusedRecord(rec: Readonly<Record<string, unknown>>): boolean {
  if (rec["policyRefused"] === true) return true;
  if (rec["failureKind"] === "refused" || rec["terminatedBy"] === "policy-refused") return true;
  if (isRecord(rec["receipt"]) && isPolicyRefusedRecord(rec["receipt"])) return true;
  if (Array.isArray(rec["checks"])) {
    for (const item of rec["checks"]) {
      if (isRecord(item) && (item["status"] === "refused" || item["failureKind"] === "refused")) {
        return true;
      }
    }
  }
  if (Array.isArray(rec["interventions"])) {
    for (const item of rec["interventions"]) {
      if (!isRecord(item)) continue;
      const actor = typeof item["actor"] === "string" ? item["actor"] : "";
      const evidence = typeof item["evidence"] === "string" ? item["evidence"] : "";
      const whatChanged = typeof item["whatChanged"] === "string" ? item["whatChanged"] : "";
      if (
        /policy|refus/i.test(actor) &&
        /refus|denied|blocked|outside (?:the )?(?:working|workspace) root/i.test(`${evidence} ${whatChanged}`)
      ) {
        return true;
      }
    }
  }
  if (isRecord(rec["outcome"]) && Array.isArray(rec["outcome"]["outstanding"])) {
    if (
      rec["outcome"]["outstanding"].some(
        (item) => typeof item === "string" && /^policy-refused\b/i.test(item.trim()),
      )
    ) {
      return true;
    }
  }
  if (Array.isArray(rec["toolCalls"])) {
    for (const tc of rec["toolCalls"]) {
      if (isRecord(tc) && tc["failureKind"] === "refused") return true;
    }
  }
  if (typeof rec["error"] === "string" && POLICY_REFUSAL_ERROR_RE.test(rec["error"])) return true;
  if (typeof rec["reason"] === "string" && POLICY_REFUSAL_ERROR_RE.test(rec["reason"])) return true;
  return false;
}

function hasPriorPolicyRefusalEvent(db: Database, runId: string): boolean {
  const rows = db
    .prepare(
      "SELECT type, payload FROM cortex_events WHERE run_id = ? AND type IN (?, 'ToolCallCompleted') ORDER BY seq DESC",
    )
    .all(runId, RUN_RECEIPT_EVENT) as Array<{ type: string; payload: string }>;
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    if (row.type === RUN_RECEIPT_EVENT) {
      if (isPolicyRefusedRecord(parsed)) return true;
    } else if (row.type === "ToolCallCompleted") {
      if (parsed["failureKind"] === "refused") return true;
      if (
        parsed["success"] === false &&
        typeof parsed["error"] === "string" &&
        POLICY_REFUSAL_ERROR_RE.test(parsed["error"])
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Enrich failed terminal WS events (`AgentCompleted` with `success === false`, or `TaskFailed`)
 * with structured policy-refusal metadata when either the event itself or prior run events
 * (`RunReceiptRecorded` / `ToolCallCompleted`) record a policy/posture refusal.
 */
function enrichTerminalLivePayload(
  db: Database,
  runId: string,
  event: AgentEvent,
): Record<string, unknown> {
  const base = eventRecord(event);
  const isFailedTerminal =
    event._tag === "TaskFailed" || (event._tag === "AgentCompleted" && base["success"] === false);
  if (!isFailedTerminal) return base;
  if (isPolicyRefusedRecord(base) || hasPriorPolicyRefusalEvent(db, runId)) {
    return {
      ...base,
      policyRefused: true,
      failureKind: "refused",
      terminatedBy: "policy-refused",
    };
  }
  return base;
}

export class CortexIngestService extends Context.Tag("CortexIngestService")<
  CortexIngestService,
  {
    readonly handleEvent: (
      agentId: string,
      runId: string,
      msg: CortexIngestMessage,
    ) => Effect.Effect<void, CortexError>;
    readonly getSubscriberCount: (agentId: string) => Effect.Effect<number, never>;
  }
>() {}

/**
 * The run's started strategy from one event, by the same rule the run view
 * folds (ui-core `strategyClaimsOf`: resolved config > kernel loop > step
 * event). `updateRunStats` keeps the highest-ranked claim.
 */
const strategyPatchOf = (event: AgentEvent): { strategy?: string; strategyRank?: number } => {
  const started = strategyClaimsOf(event._tag, eventRecord(event)).started;
  return started ? { strategy: started.strategy, strategyRank: started.rank } : {};
};

/** The run a Continue's new run continues: `AgentStarted.config.continuedFrom` (framework `resumeRun({ newRun: true })`). */
export const continuedFromOf = (event: AgentEvent): string | undefined => {
  const config = eventRecord(event)["config"];
  const parent = config !== null && typeof config === "object" ? Reflect.get(config, "continuedFrom") : undefined;
  return typeof parent === "string" && parent !== "" ? parent : undefined;
};

/** The stored status of a run held at a gate (`RunPaused.gate`): `awaiting-approval` or `awaiting-interaction`. */
const awaitingStatusOf = (e: Readonly<Record<string, unknown>>): "awaiting-approval" | "awaiting-interaction" =>
  e["gate"] === "approval" ? "awaiting-approval" : "awaiting-interaction";

const deriveRunStats = (
  event: AgentEvent,
): Partial<{
  iterationCount: number;
  tokensUsed: number;
  tokensUsedTotal: number;
  cost: number;
  costFinal: NonNullable<RunCostPatch["costFinal"]>;
  costIncomplete: true;
  status: string;
  ending: string;
  completedAt: number;
  debrief: string;
  provider: string;
  model: string;
  strategy: string;
  strategyRank: number;
  parentRunId: string;
  rootRunId: string;
  contextRunId: string;
  continuedFrom: string;
  depth: number;
}> => {
  // AgentStarted fires first — definitive provider + model for the run
  if (event._tag === "AgentStarted") {
    const e = event as { provider?: string; model?: string; parentRunId?: unknown; rootRunId?: unknown; runId?: unknown; depth?: unknown };
    const continuedFrom = continuedFromOf(event);
    return {
      // A resumed segment of a paused run starts again: live (a no-op for any other status).
      status: "live",
      ...(continuedFrom !== undefined ? { continuedFrom } : {}),
      ...(typeof e.parentRunId === "string" && e.parentRunId ? { parentRunId: e.parentRunId } : {}),
      ...(typeof e.rootRunId === "string" && e.rootRunId ? { rootRunId: e.rootRunId } : {}),
      ...(typeof e.runId === "string" && e.runId ? { contextRunId: e.runId } : {}),
      ...(typeof e.depth === "number" && Number.isFinite(e.depth) ? { depth: e.depth } : {}),
      ...(typeof e.provider === "string" && e.provider ? { provider: e.provider } : {}),
      ...(typeof e.model    === "string" && e.model    ? { model:    e.model    } : {}),
      ...strategyPatchOf(event),
    };
  }
  if (event._tag === "LLMRequestCompleted") {
    const e = event as { tokensUsed?: number; provider?: string; model?: string };
    return {
      tokensUsed: e.tokensUsed ?? 0,
      // An unpriced call adds no dollars and marks the run total partial (`run-cost.ts`).
      ...runCostPatchOf(event._tag, eventRecord(event)),
      // Override with actual model used (may differ from AgentStarted if routing changed it)
      ...(typeof e.provider === "string" && e.provider && e.provider !== "unknown" ? { provider: e.provider } : {}),
      ...(typeof e.model    === "string" && e.model    && e.model    !== "unknown" ? { model:    e.model    } : {}),
    };
  }
  if (event._tag === "ReasoningStepCompleted") {
    const e = event as { totalSteps?: number; step?: number };
    return {
      iterationCount: e.totalSteps ?? e.step ?? 0,
      ...strategyPatchOf(event),
    };
  }
  // A run stopped at a human gate (tool approval or `request_user_input`): not running, not ended.
  // It waits for the user, so it must not count as live until its resumed segment reports back.
  if (event._tag === "RunPaused") return { status: awaitingStatusOf(eventRecord(event)) };
  if (event._tag === "ReasoningIterationProgress") {
    const e = event as { iteration?: number };
    return {
      // The resumed segment of a paused run reports progress again: live (a no-op for any other status).
      status: "live",
      iterationCount: e.iteration ?? 0,
      ...strategyPatchOf(event),
    };
  }
  if (event._tag === "StrategySwitched") return strategyPatchOf(event);
  if (event._tag === "AgentCompleted") {
    const e = event as { success?: boolean; totalTokens?: number; durationMs?: number; error?: string };
    // Only explicit false is failure — omitted `success` is treated as completed (matches desk UX; some paths omit the flag).
    // A run the user stopped or paused reports `success: false` too, but it is `stopped`, not failed.
    const status = completedStatusOf(eventRecord(event));
    return {
      status,
      // How it ended (abstained / partial / failed): an abstention is `failed` by status.
      ending: runEndingOf(eventRecord(event)),
      completedAt: Date.now(),
      // Run-level completeness only; the run total comes from RunCostFinalized (`run-cost.ts`).
      ...runCostPatchOf(event._tag, eventRecord(event)),
      // totalTokens is the authoritative count — persisted via MAX so it doesn't
      // overcount when added to per-call accumulated values.
      ...(typeof e.totalTokens === "number" && e.totalTokens > 0
        ? { tokensUsedTotal: e.totalTokens }
        : {}),
      // A stopped run's `error` is a generic note, not a cause.
      ...(status !== "stopped" && typeof e.error === "string" && e.error ? { errorMessage: e.error } : {}),
    };
  }
  // The run's effect failed, crashed or was interrupted without AgentCompleted (e.g. an
  // output guardrail block): failed, stopped when a user stop / terminate ended it, or
  // blocked when a guardrail did (reason `guardrail`).
  // Same rule as the UI's `abortStatusOf` (`ui/src/lib/run-live-status.ts`).
  if (event._tag === "AgentAborted") {
    const e = event as { reason?: string; error?: string };
    return {
      status:
        e.reason === "user-stop" || e.reason === "terminate" ? "stopped" : e.reason === "guardrail" ? "blocked" : "failed",
      completedAt: Date.now(),
      ...(typeof e.error === "string" && e.error ? { errorMessage: e.error } : {}),
    };
  }
  if (event._tag === "TaskFailed") {
    const e = event as { error?: string; reason?: string };
    const errorMessage = e.error ?? e.reason;
    return {
      status: "failed",
      completedAt: Date.now(),
      ...(typeof errorMessage === "string" && errorMessage ? { errorMessage } : {}),
    };
  }
  // Stopped from outside: Cortex closing a chat run whose turn was aborted
  // (`chat-ingest.ts` closeOpenRuns, ExecutionCancelled), or the desk Stop /
  // Terminate (`agent.stop()` publishes AgentStopped, `agent.terminate()`
  // AgentTerminated; both are followed by a failed AgentCompleted, which keeps
  // the run stopped, B3).
  if (event._tag === "ExecutionCancelled" || event._tag === "AgentStopped" || event._tag === "AgentTerminated") {
    return { status: "stopped", completedAt: Date.now() };
  }
  if (event._tag === "DebriefCompleted") {
    const e = event as { debrief: unknown };
    return { debrief: JSON.stringify(e.debrief ?? null) };
  }
  // The run's billed total (debrief call included), once per run: sets the stored cost.
  if (event._tag === "RunCostFinalized") return runCostPatchOf(event._tag, eventRecord(event));
  return {};
};

const IGNORED_INTERNAL_RUN_IDS = new Set([
  "unknown",
  "structured-output",
  "classify-tool-relevance",
  "llm-direct",
]);

function shouldIgnoreRunId(runId: string): boolean {
  return IGNORED_INTERNAL_RUN_IDS.has(runId);
}

export const CortexIngestServiceLive = (db: Database) =>
  Layer.effect(
    CortexIngestService,
    Effect.gen(function* () {
      const bridge = yield* CortexEventBridge;

      return {
        handleEvent: (agentId, runId, rawMsg) =>
          Effect.gen(function* () {
            // A global secret an MCP server echoed back must reach neither the event log nor the live stream.
            const msg = scrubSecrets(rawMsg);
            // Ignore known internal pseudo-task streams that pollute Stage.
            if (shouldIgnoreRunId(runId)) return;

            yield* Effect.sync(() => {
              const existingAgentId = getRunAgentId(db, runId);
              const eventAgentId =
                "agentId" in msg.event && typeof msg.event.agentId === "string"
                  ? msg.event.agentId
                  : undefined;

              // Canonicalize all events for the same run to one stable agent id.
              const normalizedAgentId =
                existingAgentId ??
                eventAgentId ??
                (agentId === "unknown" || agentId === runId ? undefined : agentId) ??
                runId;

              // Same field the live Beacon path reads for a run's label; the run tree needs it
              // to resolve a grandchild's parentRunId (`<parent.runId>.<name>-<8hex>`) after reload.
              const startedName =
                msg.event._tag === "AgentStarted" && "agentDisplayName" in msg.event && typeof msg.event.agentDisplayName === "string"
                  ? msg.event.agentDisplayName
                  : undefined;
              upsertRun(db, normalizedAgentId, runId, startedName);
              let storedEvent = msg.event;
              if (msg.event._tag === RUN_RECEIPT_EVENT) {
                const next = receiptEventToStore(
                  db,
                  runId,
                  msg.event,
                  JSON.stringify(msg.event) !== JSON.stringify(rawMsg.event),
                );
                if (next === undefined) return undefined; // this run already holds this receipt
                storedEvent = next;
              }
              const seq = getNextSeq(db, runId);
              const normalizedMsg: CortexIngestMessage = {
                ...msg,
                event: storedEvent,
                agentId: normalizedAgentId,
              };
              insertEvent(db, normalizedMsg, seq);
              const patch = deriveRunStats(msg.event);
              if (Object.keys(patch).length > 0) updateRunStats(db, runId, patch);
              const livePayload = enrichTerminalLivePayload(db, runId, storedEvent);
              return { normalizedAgentId, livePayload };
            }).pipe(
              Effect.flatMap((result) => {
                if (result === undefined) return Effect.void;
                const { normalizedAgentId, livePayload } = result;
                const liveMsg: CortexLiveMessage = {
                  v: 1,
                  ts: Date.now(),
                  agentId: normalizedAgentId,
                  runId,
                  ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
                  source: "eventbus",
                  type: msg.event._tag,
                  payload: livePayload,
                };
                return Effect.all([
                  bridge.broadcast(normalizedAgentId, liveMsg),
                  bridge.broadcast(CORTEX_DESK_LIVE_AGENT_ID, liveMsg),
                ]).pipe(Effect.asVoid);
              }),
            );

            // Budgets: new warn / exceeded crossings and budget stops go to the desk channel as alerts.
            const alerts = budgetAlertsAfter(db, msg.event, runId);
            for (const alert of alerts) {
              yield* bridge.broadcast(CORTEX_DESK_LIVE_AGENT_ID, alert);
            }
            if (alerts.length > 0 || msg.event._tag === "AgentCompleted") {
              emitResourceChanged("budgets", alerts.length > 0 ? "alert" : "run-completed", runId);
            }
            const eventTag: string = msg.event._tag;
            if (eventTag === "ApprovalRequested" || eventTag === "ToolApprovalRequested") {
              emitResourceChanged("approvals", eventTag, runId);
            } else if (eventTag === "InteractionRequested") {
              emitResourceChanged("interactions", eventTag, runId);
            } else if (msg.event._tag === "BackgroundProcessStarted") {
              const canonicalBotId = getRunAgentId(db, runId) ?? agentId;
              getBackgroundProcessRegistry()?.recordStarted(msg.event, {
                ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
                ...(canonicalBotId ? { botId: canonicalBotId } : {}),
                runId,
              });
            } else if (msg.event._tag === "BackgroundProcessCompleted") {
              const canonicalBotId = getRunAgentId(db, runId) ?? agentId;
              getBackgroundProcessRegistry()?.recordCompleted(msg.event, {
                ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
                ...(canonicalBotId ? { botId: canonicalBotId } : {}),
                runId,
              });
            }

            yield* Effect.sync(() => {
              const canonicalAgentId = getRunAgentId(db, runId) ?? agentId;
              syncRuntimeSubAgentIngestEvent(db, canonicalAgentId, runId, {
                ...eventRecord(msg.event),
                _tag: msg.event._tag,
              });
              const count = db
                .prepare("SELECT COUNT(*) as c FROM cortex_events WHERE agent_id = ?")
                .get(canonicalAgentId) as { c: number } | null;
              if ((count?.c ?? 0) % 100 === 0) enforceRetention(db, canonicalAgentId);

              // Lifecycle webhooks — fire-and-forget for saved agents that configured them.
              // Gated to lifecycle tags first so the common (per-step) event never hits the DB.
              if (isLifecycleEvent(msg.event._tag)) {
                const row = getGatewayAgent(db, canonicalAgentId);
                if (row) {
                  let cfg: unknown;
                  try { cfg = JSON.parse(row.config); } catch { cfg = null; }
                  const webhooks = parseWebhookConfigs(
                    cfg && typeof cfg === "object"
                      ? (cfg as { lifecycleWebhooks?: unknown }).lifecycleWebhooks
                      : undefined,
                  );
                  const targets = selectWebhookTargets(webhooks, msg.event._tag);
                  if (targets.length > 0) {
                    dispatchWebhooks(
                      targets,
                      buildWebhookPayload({
                        agentId: canonicalAgentId,
                        runId,
                        eventTag: msg.event._tag,
                        event: eventRecord(msg.event),
                      }),
                    );
                  }
                }
              }
            });
          }).pipe(
            Effect.catchAll((e) => Effect.fail(new CortexError({ message: String(e), cause: e }))),
          ),

        getSubscriberCount: (agentId) => bridge.subscriberCount(agentId),
      };
    }),
  );
