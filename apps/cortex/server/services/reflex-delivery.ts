/**
 * reflex-delivery.ts — Execution-target session resolution (`runContext`) and
 * post-run result routing (`delivery`) for Cortex Reflexes.
 */
import { appendChatTurn, createChatSession, getChatSession } from "../db/chat-queries.js";
import { getGatewayAgent } from "../db/queries.js";
import type { AutonomicsDb } from "./autonomics.js";
import { ensureBotHomeSession } from "./bot-home-chat.js";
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
}): Promise<{ readonly runId?: string; readonly agentId?: string } | { readonly error: string }> {
  const { db, trigger, prompt, firingId, stimulusId, fireTrigger, runSessionTurn } = params;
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
      const turnRunId =
        turnRes &&
        typeof turnRes === "object" &&
        "runId" in turnRes &&
        typeof (turnRes as { readonly runId?: unknown }).runId === "string"
          ? (turnRes as { readonly runId: string }).runId
          : undefined;
      return {
        ...(turnRunId ? { runId: turnRunId } : {}),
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
  });
}

export async function routeReflexDelivery(params: {
  readonly db: AutonomicsDb;
  readonly trigger: TriggerRecord;
  readonly stimulus: Stimulus;
  readonly firingId: string;
  readonly runId: string | null;
  readonly errorText: string | null;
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
    errorText,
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

  const summary = isAlert
    ? `Alert: Reflex "${trigger.name}" failed (${errorText}).`
    : `Reflex "${trigger.name}" completed (${stimulus.eventName})${runId ? ` · run ${runId}` : ""}.`;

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

  if (delivery.letAutonomicReact && runSessionTurn) {
    await runSessionTurn(
      targetHome.homeSessionId,
      `[Reflex "${trigger.name}" update] ${summary}\n\nReview this outcome and react if follow-up action is needed.`,
    );
    return;
  }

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
    emitResourceChanged("chat", "turn", targetHome.homeSessionId);
  }
}
