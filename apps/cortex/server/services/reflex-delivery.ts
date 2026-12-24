/**
 * reflex-delivery.ts — Execution-target session resolution (`runContext`) and
 * post-run result routing (`delivery`) for Cortex Reflexes.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  RunStoreLive,
  RunStoreService,
  translateAgentMessageToLLMMessage,
  type AgentMessage,
} from "@reactive-agents/runtime";
import {
  appendChatTurn,
  createChatSession,
  getChatSession,
  updateSessionLastUsed,
} from "../db/chat-queries.js";
import { enqueueQueuedWake } from "../db/queued-wake-queries.js";
import { getGatewayAgent } from "../db/queries.js";
import { cortexLog, formatErrorDetails } from "../cortex-log.js";
import type { AutonomicsDb } from "./autonomics.js";
import { ensureBotHomeSession } from "./bot-home-chat.js";
import { getBotWorkerWakeupService } from "./bot-worker-wakeup.js";
import { isChatBusyRefusal } from "./chat-busy-refusal.js";
import { emitResourceChanged } from "./resource-events.js";
import type { McpToolInvoker } from "./stimulus/mcp-tool-delta-poller.js";
import type { FetchFn, SecretResolver, Stimulus } from "./stimulus/types.js";
import type {
  ReflexDeliveryConfig,
  ReflexModelOverride,
  ReflexRunContext,
  TriggerOutcome,
  TriggerRecord,
} from "./triggers-eval.js";

export interface TriggerFireOverrides {
  readonly modelOverride?: { readonly provider?: string | undefined; readonly model?: string | undefined } | null | undefined;
  readonly effortOverride?: string | undefined;
  readonly workspaceOverride?: string | undefined;
}

export interface ReflexRunCompletedOutcome {
  readonly runId: string;
  readonly agentId: string;
  readonly status: "completed" | "failed";
  readonly output?: string;
  readonly error?: string;
  readonly durationMs?: number;
}

export interface TriggerFireMeta {
  readonly triggerId: string;
  readonly firingId: string;
  readonly stimulusId: string;
  readonly runContext?: ReflexRunContext;
  readonly modelOverride?: ReflexModelOverride | null;
  readonly effortOverride?: string | undefined;
  readonly workspaceOverride?: string | undefined;
  readonly delivery?: ReflexDeliveryConfig;
  readonly overrides?: TriggerFireOverrides;
  readonly onRunCompleted?: ((outcome: ReflexRunCompletedOutcome) => void | Promise<void>) | undefined;
}

export type TriggerFireFn = (
  autonomicId: string,
  prompt: string,
  meta: TriggerFireMeta,
) => Promise<{ readonly runId: string; readonly agentId: string } | { readonly error: string }>;

export type SessionTurnRunner = (
  sessionId: string,
  message: string,
) => Promise<unknown>;

export type InboxDeliveryHandler = (entry: {
  readonly trigger: TriggerRecord;
  readonly firingId: string;
  readonly runId: string | null;
  readonly summary: string;
  readonly isAlert: boolean;
}) => Promise<void> | void;

export interface ReflexSupervisorOptions {
  readonly scheduleDbPath?: string;
  readonly runStorePath?: string;
  readonly fireTrigger: TriggerFireFn;
  readonly runSessionTurn?: SessionTurnRunner;
  readonly appendSessionNote?: (sessionId: string, content: string) => Promise<void>;
  readonly onInboxDelivery?: InboxDeliveryHandler;
  readonly scheduleTickMs?: number;
  readonly pollTickMs?: number;
  readonly defaultGraceMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly secretResolver?: SecretResolver;
  readonly fetchFn?: FetchFn;
  readonly invokeMcpTool?: McpToolInvoker;
}

export interface HandleStimulusResult {
  readonly firingId: string;
  readonly outcome: TriggerOutcome;
  readonly fired: boolean;
  readonly reason: string;
  readonly runId: string | null;
  readonly emittedEventName?: string;
}

export interface DispatchStimulusOptions {
  readonly depth?: number;
  readonly visitedTriggerIds?: ReadonlySet<string>;
}

export function mapPipelineOutcome(outcome: string): TriggerOutcome {
  switch (outcome) {
    case "fired":
      return "matched";
    case "deduped":
      return "deduped";
    case "edge_suppressed":
      return "cooldown";
    case "quiet_hours_deferred":
      return "quiet_hours";
    default:
      return "suppressed";
  }
}

export function resolveExecutionSessionId(
  db: AutonomicsDb,
  trigger: TriggerRecord,
  runContext: "home-chat" | "reuse-thread",
  overrides?: TriggerFireOverrides,
): string | null {
  if (runContext === "home-chat") {
    const home = ensureBotHomeSession(db, trigger.autonomicId);
    return home.ok ? home.homeSessionId : null;
  }

  const existingId = trigger.dedicatedSessionId?.trim();
  if (existingId && getChatSession(db, existingId)) {
    return existingId;
  }

  const agentRow = getGatewayAgent(db, trigger.autonomicId);
  let baseConfig: Record<string, unknown> = {};
  if (agentRow) {
    try {
      baseConfig = JSON.parse(agentRow.config) as Record<string, unknown>;
    } catch {
      baseConfig = {};
    }
  }
  const sessionConfig: Record<string, unknown> = {
    ...baseConfig,
    ...(overrides?.modelOverride?.provider ? { provider: overrides.modelOverride.provider } : {}),
    ...(overrides?.modelOverride?.model ? { model: overrides.modelOverride.model } : {}),
    ...(overrides?.effortOverride ? { effort: overrides.effortOverride } : {}),
    ...(overrides?.workspaceOverride?.trim() ? { workspace: overrides.workspaceOverride.trim() } : {}),
  };
  const sessionId = createChatSession(db, {
    name: `${trigger.name} (Reflex)`,
    agentConfig: sessionConfig,
    stableAgentId: trigger.autonomicId,
  });
  try {
    db.prepare("UPDATE cortex_triggers SET dedicated_session_id = ? WHERE trigger_id = ?").run(
      sessionId,
      trigger.id,
    );
  } catch { /* ignore */ }
  return sessionId;
}

export async function executeReflexTarget(params: {
  readonly db: AutonomicsDb;
  readonly trigger: TriggerRecord;
  readonly prompt: string;
  readonly firingId: string;
  readonly stimulusId: string;
  readonly fireTrigger: TriggerFireFn;
  readonly runSessionTurn?: SessionTurnRunner | undefined;
  readonly onRunCompleted?: ((outcome: ReflexRunCompletedOutcome) => void | Promise<void>) | undefined;
}): Promise<{ readonly runId?: string; readonly agentId?: string; readonly outputText?: string } | { readonly error: string }> {
  const { db, trigger, prompt, firingId, stimulusId, fireTrigger, runSessionTurn, onRunCompleted } = params;
  const overrides: TriggerFireOverrides | undefined =
    trigger.config.modelOverride !== undefined ||
    trigger.config.effortOverride !== undefined ||
    trigger.config.workspaceOverride !== undefined
      ? {
          ...(trigger.config.modelOverride !== undefined
            ? { modelOverride: trigger.config.modelOverride }
            : {}),
          ...(trigger.config.effortOverride !== undefined
            ? { effortOverride: trigger.config.effortOverride }
            : {}),
          ...(trigger.config.workspaceOverride !== undefined
            ? { workspaceOverride: trigger.config.workspaceOverride }
            : {}),
        }
      : undefined;

  const runContext = trigger.config.runContext ?? "new-thread";
  if ((runContext === "home-chat" || runContext === "reuse-thread") && runSessionTurn) {
    const sessionId = resolveExecutionSessionId(db, trigger, runContext, overrides);
    if (!sessionId) {
      return { error: `Could not resolve ${runContext} session for "${trigger.autonomicId}".` };
    }
    try {
      const turnRes = await runSessionTurn(sessionId, prompt);
      const turnObj = turnRes && typeof turnRes === "object" ? (turnRes as Record<string, unknown>) : null;
      const turnRunId = typeof turnObj?.runId === "string" ? turnObj.runId : undefined;
      const turnReply =
        typeof turnObj?.reply === "string" && turnObj.reply.trim().length > 0
          ? turnObj.reply.trim()
          : typeof turnObj?.output === "string" && turnObj.output.trim().length > 0
            ? turnObj.output.trim()
            : undefined;
      return {
        ...(turnRunId ? { runId: turnRunId } : {}),
        ...(turnReply ? { outputText: turnReply } : {}),
        agentId: trigger.autonomicId,
      };
    } catch (err) {
      return { error: String(err) };
    }
  }

  return fireTrigger(trigger.autonomicId, prompt, {
    triggerId: trigger.id,
    firingId,
    stimulusId,
    ...(trigger.config.runContext ? { runContext: trigger.config.runContext } : {}),
    ...(trigger.config.modelOverride !== undefined ? { modelOverride: trigger.config.modelOverride } : {}),
    ...(trigger.config.effortOverride !== undefined ? { effortOverride: trigger.config.effortOverride } : {}),
    ...(trigger.config.workspaceOverride !== undefined ? { workspaceOverride: trigger.config.workspaceOverride } : {}),
    ...(trigger.config.delivery ? { delivery: trigger.config.delivery } : {}),
    ...(overrides ? { overrides } : {}),
    ...(onRunCompleted ? { onRunCompleted } : {}),
  });
}

const MAX_DELIVERY_OUTPUT_CHARS = 1500;

/** Format a concise, real post-run delivery summary (capped at ~1,500 chars for output text). */
export function formatReflexDeliverySummary(params: {
  readonly triggerName: string;
  readonly eventName: string;
  readonly runId: string | null;
  readonly outputText?: string | null | undefined;
  readonly errorText: string | null;
  readonly durationMs?: number | undefined;
}): string {
  const { triggerName, eventName, runId, outputText, errorText, durationMs } = params;
  const runSuffix = runId ? ` · run ${runId}` : "";
  if (errorText !== null) {
    return `Alert: Reflex "${triggerName}" failed (${errorText})${runSuffix}.`;
  }
  const trimmed = typeof outputText === "string" ? outputText.trim() : "";
  if (trimmed.length > 0) {
    const clipped =
      trimmed.length > MAX_DELIVERY_OUTPUT_CHARS
        ? `${trimmed.slice(0, MAX_DELIVERY_OUTPUT_CHARS)}…`
        : trimmed;
    const durSuffix =
      typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0
        ? ` · ${(durationMs / 1000).toFixed(1)}s`
        : "";
    return `Reflex "${triggerName}" (${eventName}${runSuffix}${durSuffix}):\n\n${clipped}`;
  }
  return `Reflex "${triggerName}" completed (${eventName})${runSuffix}.`;
}

/**
 * Persist a Reflex Inbox delivery entry as a durable C1 `WorkItem` inside the target
 * Autonomic's `runs.db` so `projectBotInbox` surfaces it immediately.
 */
export async function persistReflexInboxDelivery(
  entry: Parameters<InboxDeliveryHandler>[0],
  opts: {
    readonly runsBaseDir?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  } = {},
): Promise<void> {
  const baseDir =
    opts.runsBaseDir?.trim() ||
    opts.env?.REACTIVE_AGENTS_RUNS_DIR?.trim() ||
    join(homedir(), ".reactive-agents");
  const safeAgentSegment = entry.trigger.autonomicId.replace(/[^a-zA-Z0-9._-]/g, "_") || "default";
  const agentDir = join(baseDir, safeAgentSegment);
  const dbPath = join(agentDir, "runs.db");
  const workItemId = `reflex_${entry.firingId || randomUUID().replace(/-/g, "").slice(0, 12)}`;

  try {
    mkdirSync(agentDir, { recursive: true });
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        yield* store.createWorkItem({
          workItemId,
          agentId: entry.trigger.autonomicId,
          title: entry.isAlert
            ? `Alert: ${entry.trigger.name}`
            : `Reflex: ${entry.trigger.name}`,
          description: entry.summary,
          status: entry.isAlert ? "needs_you" : "done",
          ...(entry.runId ? { runId: entry.runId } : {}),
          actor: `reflex:${entry.trigger.id}`,
          reason: entry.isAlert ? "reflex-alert" : "reflex-delivery",
          metadata: {
            source: "reflex",
            triggerId: entry.trigger.id,
            triggerName: entry.trigger.name,
            firingId: entry.firingId,
            isAlert: entry.isAlert,
          },
          timestamp: Date.now(),
        });
      }).pipe(
        Effect.provide(RunStoreLive(dbPath)),
        Effect.catchAll((err) => {
          cortexLog("warn", "reflex-delivery", "Failed to persist Reflex Inbox work item", {
            triggerId: entry.trigger.id,
            autonomicId: entry.trigger.autonomicId,
            workItemId,
            ...formatErrorDetails(err),
          });
          return Effect.void;
        }),
      ),
    );
  } catch (err) {
    cortexLog("warn", "reflex-delivery", "Failed to write Reflex Inbox delivery", {
      triggerId: entry.trigger.id,
      autonomicId: entry.trigger.autonomicId,
      workItemId,
      ...formatErrorDetails(err),
    });
  }
}

export async function routeReflexDelivery(params: {
  readonly db: AutonomicsDb;
  readonly trigger: TriggerRecord;
  readonly stimulus: Stimulus;
  readonly firingId: string;
  readonly runId: string | null;
  readonly outputText?: string | null | undefined;
  readonly errorText: string | null;
  readonly durationMs?: number | undefined;
  readonly runSessionTurn?: SessionTurnRunner | undefined;
  readonly appendSessionNote?: ((sessionId: string, content: string) => Promise<void>) | undefined;
  readonly onInboxDelivery?: InboxDeliveryHandler | undefined;
}): Promise<void> {
  const {
    db,
    trigger,
    stimulus,
    firingId,
    runId,
    outputText,
    errorText,
    durationMs,
    runSessionTurn,
    appendSessionNote,
    onInboxDelivery,
  } = params;
  const delivery = trigger.config.delivery;
  if (!delivery) return;

  const isAlert = errorText !== null;
  if (delivery.target === "silent-unless-alert" && !isAlert) {
    return;
  }

  const summary = formatReflexDeliverySummary({
    triggerName: trigger.name,
    eventName: stimulus.eventName,
    runId,
    outputText,
    errorText,
    durationMs,
  });

  if (delivery.target === "inbox") {
    await onInboxDelivery?.({ trigger, firingId, runId, summary, isAlert });
    emitResourceChanged("inbox", "update", trigger.autonomicId);
    return;
  }

  const targetBotId = delivery.targetBotId?.trim() || trigger.autonomicId;
  const runContext = trigger.config.runContext ?? "new-thread";
  if (runContext === "home-chat" && targetBotId === trigger.autonomicId) {
    return;
  }

  const targetHome = ensureBotHomeSession(db, targetBotId);
  if (!targetHome.ok) return;

  const deliverPassively = async (): Promise<void> => {
    if (appendSessionNote) {
      await appendSessionNote(targetHome.homeSessionId, summary);
    } else {
      appendChatTurn(db, {
        sessionId: targetHome.homeSessionId,
        role: "assistant",
        content: summary,
        tokensUsed: 0,
        ...(runId ? { runId } : {}),
      });
      updateSessionLastUsed(db, targetHome.homeSessionId);
      emitResourceChanged("chat", "turn", targetHome.homeSessionId);
    }
  };

  if (delivery.letAutonomicReact && runSessionTurn) {
    const wakeId = `reflex_${firingId || randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const rawWakePayload = `[Reflex "${trigger.name}" update] ${summary}\n\nReview this outcome and react if follow-up action is needed.`;
    let wakeContent = rawWakePayload;
    try {
      const agentMessage: AgentMessage = {
        messageId: wakeId,
        senderId: trigger.id,
        recipientId: targetBotId,
        kind: isAlert ? "status" : "handoff",
        hopCount: 1,
        trust: "verified-peer",
        origin: `cortex:reflex:${trigger.id}`,
        payload: rawWakePayload,
        correlationId: runId ?? firingId,
        timestamp: Date.now(),
        metadata: {
          triggerId: trigger.id,
          triggerName: trigger.name,
          firingId,
          ...(runId ? { runId } : {}),
        },
      };
      const translated = await Effect.runPromise(
        translateAgentMessageToLLMMessage(agentMessage).pipe(Effect.either),
      );
      if (translated._tag === "Right") {
        wakeContent = translated.right.content;
      }
    } catch {
      /* fallback to rawWakePayload if boundary translation fails */
    }

    const queueReflexWake = (reason: "paused" | "busy"): void => {
      enqueueQueuedWake(db, {
        wakeId,
        botId: targetBotId,
        source: "reflex",
        content: wakeContent,
        meta: {
          triggerId: trigger.id,
          triggerName: trigger.name,
          firingId,
          ...(runId ? { runId } : {}),
          reason,
        },
        queuedAt: Date.now(),
      });
      if (reason === "busy") {
        getBotWorkerWakeupService()?.requestDrain(targetBotId, { busy: true });
      }
    };

    const targetAgent = getGatewayAgent(db, targetBotId);
    if (targetAgent?.status === "paused") {
      cortexLog("info", "reflex-delivery", "Target bot is paused; queueing Reflex wake and delivering passively", {
        triggerId: trigger.id,
        targetBotId,
        homeSessionId: targetHome.homeSessionId,
      });
      queueReflexWake("paused");
      await deliverPassively();
      return;
    }

    try {
      await runSessionTurn(targetHome.homeSessionId, wakeContent);
      return;
    } catch (err) {
      // Busy session, pending approval, or turn failure must never throw out of Reflex delivery.
      if (isChatBusyRefusal(err)) {
        queueReflexWake("busy");
      }
      cortexLog("warn", "reflex-delivery", "Home Chat wake fell back to passive delivery", {
        triggerId: trigger.id,
        targetBotId,
        homeSessionId: targetHome.homeSessionId,
        queued: isChatBusyRefusal(err),
        ...formatErrorDetails(err),
      });
      await deliverPassively();
      return;
    }
  }

  await deliverPassively();
}

/**
 * Execute a matched Reflex target (`new-thread`, `home-chat`, or `reuse-thread`) and
 * coordinate post-run delivery so `new-thread` runs deliver only after `onRunCompleted`
 * fires with the real output or error.
 */
export async function executeAndDeliverReflex(params: {
  readonly db: AutonomicsDb;
  readonly trigger: TriggerRecord;
  readonly stimulus: Stimulus;
  readonly prompt: string;
  readonly firingId: string;
  readonly fireTrigger: TriggerFireFn;
  readonly runSessionTurn?: SessionTurnRunner | undefined;
  readonly appendSessionNote?: ((sessionId: string, content: string) => Promise<void>) | undefined;
  readonly onInboxDelivery?: InboxDeliveryHandler | undefined;
}): Promise<{ readonly runId: string | null } | { readonly error: string }> {
  const {
    db,
    trigger,
    stimulus,
    prompt,
    firingId,
    fireTrigger,
    runSessionTurn,
    appendSessionNote,
    onInboxDelivery,
  } = params;

  const runContext = trigger.config.runContext ?? "new-thread";
  const usesSessionTurn =
    (runContext === "home-chat" || runContext === "reuse-thread") &&
    typeof runSessionTurn === "function";

  let delivered = false;
  const deliverOutcome = async (outcome: {
    readonly runId: string | null;
    readonly outputText?: string | null;
    readonly errorText: string | null;
    readonly durationMs?: number;
  }): Promise<void> => {
    if (delivered) return;
    delivered = true;
    try {
      await routeReflexDelivery({
        db,
        trigger,
        stimulus,
        firingId,
        runId: outcome.runId,
        outputText: outcome.outputText ?? null,
        errorText: outcome.errorText,
        ...(outcome.durationMs !== undefined ? { durationMs: outcome.durationMs } : {}),
        runSessionTurn,
        appendSessionNote,
        onInboxDelivery,
      });
    } catch (err) {
      cortexLog("warn", "reflex", `Reflex "${trigger.name}" delivery failed`, {
        triggerId: trigger.id,
        autonomicId: trigger.autonomicId,
        firingId,
        ...formatErrorDetails(err),
      });
    } finally {
      emitResourceChanged("autonomics", "update", trigger.autonomicId);
    }
  };

  const fireRes = await executeReflexTarget({
    db,
    trigger,
    prompt,
    firingId,
    stimulusId: stimulus.id,
    fireTrigger,
    runSessionTurn,
    ...(!usesSessionTurn
      ? {
          onRunCompleted: async (outcome) => {
            if (outcome.runId) {
              try {
                db.prepare("UPDATE cortex_trigger_firings SET run_id = ? WHERE firing_id = ?").run(
                  outcome.runId,
                  firingId,
                );
              } catch { /* ignore */ }
            }
            await deliverOutcome({
              runId: outcome.runId || null,
              outputText: outcome.status === "completed" ? (outcome.output ?? null) : null,
              errorText: outcome.status === "failed" ? (outcome.error ?? "Run failed") : null,
              ...(outcome.durationMs !== undefined ? { durationMs: outcome.durationMs } : {}),
            });
          },
        }
      : {}),
  });

  if ("error" in fireRes) {
    cortexLog("warn", "reflex", `Reflex "${trigger.name}" failed to wake Autonomic`, {
      triggerId: trigger.id,
      autonomicId: trigger.autonomicId,
      error: fireRes.error,
    });
    await deliverOutcome({ runId: null, outputText: null, errorText: fireRes.error });
    return { error: fireRes.error };
  }

  const runId = fireRes.runId ?? null;
  if (runId) {
    try {
      db.prepare("UPDATE cortex_trigger_firings SET run_id = ? WHERE firing_id = ?").run(
        runId,
        firingId,
      );
    } catch { /* ignore */ }
  }

  if (usesSessionTurn) {
    const deliveryPromise = deliverOutcome({
      runId,
      outputText: fireRes.outputText ?? null,
      errorText: null,
    });
    if (trigger.config.delivery?.letAutonomicReact) {
      void deliveryPromise;
    } else {
      await deliveryPromise;
    }
  } else {
    emitResourceChanged("autonomics", "update", trigger.autonomicId);
  }

  return { runId };
}
