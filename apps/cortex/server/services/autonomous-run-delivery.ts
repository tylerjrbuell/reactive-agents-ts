/**
 * autonomous-run-delivery.ts — THE single post-run handler for every autonomous run entrypoint
 * (cron, heartbeat, manual "Run now", Reflex). One finished run becomes exactly ONE self-contained
 * report turn in the Bot's Home Chat, with the run's truthful status (`completed` vs `failed`, the
 * exact reason on failure), a live WS `chat` turn event and a `notifications` unread event.
 *
 * There is deliberately no second "passive stub" path: a busy or paused Home Chat gets the report
 * persisted once plus a durable wake that only points at it (so the bot is woken, never re-told).
 */
import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { translateAgentMessageToLLMMessage, type AgentMessage } from "@reactive-agents/runtime";
import { appendChatTurn, updateSessionLastUsed } from "../db/chat-queries.js";
import { getGatewayAgent } from "../db/queries.js";
import { enqueueQueuedWake } from "../db/queued-wake-queries.js";
import { cortexLog, formatErrorDetails } from "../cortex-log.js";
import type { AutonomicsDb } from "./autonomics.js";
import { ensureBotHomeSession } from "./bot-home-chat.js";
import { getBotWorkerWakeupService } from "./bot-worker-wakeup.js";
import { isChatBusyRefusal } from "./chat-busy-refusal.js";
import { emitResourceChanged } from "./resource-events.js";
import type { GatewayRunDeliverySink } from "./gateway-live-runs.js";

/** Which autonomous entrypoint produced the run. */
export type AutonomousRunSource = "cron" | "heartbeat" | "manual" | "reflex";

/** Runs a chat turn in a session (the detached runner); the turn persists its own user + reply turns. */
export type SessionTurnRunner = (sessionId: string, message: string) => Promise<unknown>;

/** Output / error text in a delivered report is clipped to this many characters. */
export const MAX_RUN_REPORT_TEXT_CHARS = 1500;

/** How a finished run reads. Built by the entrypoint; the handler never re-derives it. */
export interface AutonomousRunReport {
  readonly runId: string | null;
  /** The Bot (autonomic) that ran. */
  readonly botId: string;
  /** Trigger / worker / schedule name shown to the reader. */
  readonly name: string;
  readonly source: AutonomousRunSource;
  readonly status: "completed" | "failed" | "stopped";
  /** Exact failure reason; required when `status === "failed"`. */
  readonly error?: string | null | undefined;
  readonly output?: string | null | undefined;
  readonly durationMs?: number | undefined;
  readonly tokensUsed?: number | undefined;
  readonly terminatedBy?: string | undefined;
  /** Reflex only: the stimulus event name and firing/trigger ids. */
  readonly eventName?: string | undefined;
  readonly firingId?: string | undefined;
  readonly triggerId?: string | undefined;
}

/** Where a report goes. Absent = Home Chat, passive. `inbox` is handled by the Reflex caller. */
export interface AutonomousRunDeliveryTarget {
  readonly target: "home-chat" | "silent-unless-alert";
  readonly letAutonomicReact: boolean;
  readonly targetBotId?: string | undefined;
}

/** What the handler did, for callers and tests. */
export type AutonomousRunDeliveryResult =
  | { readonly mode: "skipped"; readonly reason: "silent-success" | "no-home-session" | "duplicate" }
  | { readonly mode: "woke" | "persisted" | "queued"; readonly sessionId: string };

/** Payload of the `notifications` WS event (`cortex.resource.changed`, `resource: "notifications"`). */
export interface AutonomousRunNotification {
  readonly kind: "bot-run-report";
  readonly botId: string;
  readonly sessionId: string;
  readonly runId: string | null;
  readonly status: "completed" | "failed" | "stopped";
  readonly source: AutonomousRunSource;
  readonly name: string;
  readonly delivery: "woke" | "persisted" | "queued";
  readonly ts: number;
}

const SOURCE_LABEL: Readonly<Record<AutonomousRunSource, string>> = {
  cron: "Scheduled run",
  heartbeat: "Heartbeat run",
  manual: "Manual run",
  reflex: "Reflex",
};

const clip = (text: string): string =>
  text.length > MAX_RUN_REPORT_TEXT_CHARS ? `${text.slice(0, MAX_RUN_REPORT_TEXT_CHARS)}…` : text;

/** The `cortex` op hint that fetches a run's full detail. */
export const runGetHint = (runId: string): string =>
  `cortex({ op: "runs.get", input: { runId: "${runId}" } })`;

/**
 * The self-contained report text: truthful status, name, duration, tokens, bounded output or the
 * exact failure reason, the run id and the `run.get` hint. Failure reports start with `Alert:`.
 */
export function formatAutonomousRunReport(report: AutonomousRunReport): string {
  const label = SOURCE_LABEL[report.source];
  const facts: string[] = [];
  if (report.eventName) facts.push(report.eventName);
  if (report.runId) facts.push(`run ${report.runId}`);
  if (typeof report.durationMs === "number" && Number.isFinite(report.durationMs) && report.durationMs > 0) {
    facts.push(`${(report.durationMs / 1000).toFixed(1)}s`);
  }
  if (typeof report.tokensUsed === "number" && report.tokensUsed > 0) facts.push(`${report.tokensUsed} tokens`);
  const factText = facts.length > 0 ? ` (${facts.join(" · ")})` : "";
  const output = typeof report.output === "string" ? report.output.trim() : "";
  const detail = report.runId ? `\n\nFull detail: ${runGetHint(report.runId)}` : "";

  if (report.status === "failed") {
    const reason = clip((report.error ?? "").trim() || "Run failed (no reason reported)");
    const ended = report.terminatedBy ? ` [${report.terminatedBy}]` : "";
    const partial = output.length > 0 ? `\n\nPartial output:\n${clip(output)}` : "";
    return `Alert: ${label} "${report.name}" FAILED${ended}${factText}.\nReason: ${reason}${partial}${detail}`;
  }
  if (report.status === "stopped") {
    const partial = output.length > 0 ? `\n\nPartial output:\n${clip(output)}` : "";
    return `${label} "${report.name}" was stopped${factText}.${partial}${detail}`;
  }
  if (output.length > 0) return `${label} "${report.name}" completed${factText}:\n\n${clip(output)}${detail}`;
  return `${label} "${report.name}" completed with no output text${factText}.${detail}`;
}

/** Bounded in-process memory of delivered runs so one run can never produce two reports. */
const DELIVERED_CAP = 500;
const delivered = new Set<string>();
const claimDelivery = (key: string): boolean => {
  if (delivered.has(key)) return false;
  delivered.add(key);
  if (delivered.size > DELIVERED_CAP) {
    const oldest = delivered.values().next().value;
    if (oldest !== undefined) delivered.delete(oldest);
  }
  return true;
};

/** Fence `text` as a verified-peer `agent_message` (WakeupBoundary); falls back to the raw text. */
async function fenceAsAgentMessage(params: {
  readonly report: AutonomousRunReport;
  readonly recipientId: string;
  readonly messageId: string;
  readonly text: string;
}): Promise<string> {
  const { report, recipientId, messageId, text } = params;
  const senderId = report.triggerId ?? report.botId;
  const message: AgentMessage = {
    messageId,
    senderId,
    recipientId,
    kind: report.status === "failed" ? "status" : "handoff",
    hopCount: 1,
    trust: "verified-peer",
    origin: `cortex:${report.source}:${senderId}`,
    payload: text,
    correlationId: report.runId ?? report.firingId ?? messageId,
    timestamp: Date.now(),
    metadata: {
      source: report.source,
      name: report.name,
      ...(report.triggerId ? { triggerId: report.triggerId } : {}),
      ...(report.firingId ? { firingId: report.firingId } : {}),
      ...(report.runId ? { runId: report.runId } : {}),
    },
  };
  try {
    const translated = await Effect.runPromise(translateAgentMessageToLLMMessage(message).pipe(Effect.either));
    return translated._tag === "Right" ? translated.right.content : text;
  } catch {
    return text;
  }
}

const NO_RERUN =
  "This run already executed. Do NOT re-run the same task. Synthesize the outcome for the user" +
  " (call cortex op runs.get for detail) and act only on genuinely distinct follow-ups.";

/**
 * Deliver one finished autonomous run to its target Bot's Home Chat. Never throws.
 *
 * - `silent-unless-alert` + success: skipped. Awaiting-approval runs never reach here (the caller
 *   skips paused results until they finish).
 * - `letAutonomicReact` + idle Home Chat: one wake turn (the fenced report is the turn's user message).
 * - Busy / approval-pending Home Chat: the report is persisted once and a durable wake that only
 *   points at it is queued; paused Bot: same. No bare stub is ever appended on top.
 * - Otherwise: the report is persisted once as an assistant turn.
 * Every persisted or queued delivery emits a `chat`/`turn` event and a `notifications` unread event.
 */
export async function deliverAutonomousRun(params: {
  readonly db: AutonomicsDb;
  readonly report: AutonomousRunReport;
  readonly delivery?: AutonomousRunDeliveryTarget | undefined;
  readonly runSessionTurn?: SessionTurnRunner | undefined;
}): Promise<AutonomousRunDeliveryResult> {
  const { db, report, runSessionTurn } = params;
  const delivery: AutonomousRunDeliveryTarget = params.delivery ?? { target: "home-chat", letAutonomicReact: false };
  if (delivery.target === "silent-unless-alert" && (report.status === "completed" || report.status === "stopped")) {
    return { mode: "skipped", reason: "silent-success" };
  }
  const targetBotId = delivery.targetBotId?.trim() || report.botId;
  const dedupeKey = `${report.runId ?? ""}:${report.firingId ?? ""}:${targetBotId}:${report.status}`;
  if (report.runId !== null && !claimDelivery(dedupeKey)) return { mode: "skipped", reason: "duplicate" };

  const home = ensureBotHomeSession(db, targetBotId);
  if (!home.ok) return { mode: "skipped", reason: "no-home-session" };
  const sessionId = home.homeSessionId;

  const messageId = report.firingId
    ? `reflex_${report.firingId}`
    : `run_${report.runId ?? randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const text = formatAutonomousRunReport(report);

  const notify = (mode: "woke" | "persisted" | "queued"): AutonomousRunDeliveryResult => {
    const note: AutonomousRunNotification = {
      kind: "bot-run-report",
      botId: targetBotId,
      sessionId,
      runId: report.runId,
      status: report.status,
      source: report.source,
      name: report.name,
      delivery: mode,
      ts: Date.now(),
    };
    emitResourceChanged("chat", "turn", sessionId);
    emitResourceChanged("notifications", "bot-run-report", targetBotId, { ...note });
    return { mode, sessionId };
  };

  const persistReport = (): void => {
    appendChatTurn(db, {
      sessionId,
      role: "assistant",
      content: text,
      tokensUsed: 0,
      ...(report.runId ? { runId: report.runId } : {}),
    });
    updateSessionLastUsed(db, sessionId);
  };

  const queueWake = async (reason: "paused" | "busy"): Promise<void> => {
    const pointer = await fenceAsAgentMessage({
      report,
      recipientId: targetBotId,
      messageId,
      text:
        `[${SOURCE_LABEL[report.source]} "${report.name}" update] The run report is already in this chat` +
        `${report.runId ? ` (run ${report.runId}, ${report.status})` : ` (${report.status})`}. ${NO_RERUN}`,
    });
    enqueueQueuedWake(db, {
      wakeId: messageId,
      botId: targetBotId,
      source: "reflex",
      content: pointer,
      meta: {
        source: report.source,
        name: report.name,
        status: report.status,
        reportPersisted: true,
        ...(report.triggerId ? { triggerId: report.triggerId } : {}),
        ...(report.firingId ? { firingId: report.firingId } : {}),
        ...(report.runId ? { runId: report.runId } : {}),
        reason,
      },
      queuedAt: Date.now(),
    });
    if (reason === "busy") getBotWorkerWakeupService()?.requestDrain(targetBotId, { busy: true });
  };

  try {
    if (delivery.letAutonomicReact && runSessionTurn) {
      if (getGatewayAgent(db, targetBotId)?.status === "paused") {
        persistReport();
        await queueWake("paused");
        return notify("queued");
      }
      const wake = await fenceAsAgentMessage({
        report,
        recipientId: targetBotId,
        messageId,
        text: `[${SOURCE_LABEL[report.source]} "${report.name}" update] ${text}\n\n${NO_RERUN}`,
      });
      try {
        await runSessionTurn(sessionId, wake);
        return notify("woke");
      } catch (err) {
        if (!isChatBusyRefusal(err)) {
          cortexLog("warn", "run-delivery", "Home Chat wake turn failed; report persisted once", {
            botId: targetBotId,
            runId: report.runId,
            ...formatErrorDetails(err),
          });
          persistReport();
          return notify("persisted");
        }
        persistReport();
        await queueWake("busy");
        return notify("queued");
      }
    }
    persistReport();
    return notify("persisted");
  } catch (err) {
    cortexLog("warn", "run-delivery", "Autonomous run delivery failed", {
      botId: targetBotId,
      runId: report.runId,
      ...formatErrorDetails(err),
    });
    return { mode: "skipped", reason: "no-home-session" };
  }
}

/** The gateway manager's post-run sink: cron / heartbeat / manual Run now outcomes into {@link deliverAutonomousRun}. */
export function makeGatewayRunDeliverySink(db: AutonomicsDb, runSessionTurn: SessionTurnRunner): GatewayRunDeliverySink {
  return async (outcome, ctx) => {
    await deliverAutonomousRun({
      db,
      report: {
        runId: outcome.runId,
        botId: outcome.agentId,
        name: ctx.agentName,
        source: ctx.source,
        status: outcome.status,
        error: outcome.error,
        output: outcome.output,
        durationMs: outcome.durationMs,
        tokensUsed: outcome.tokensUsed,
        terminatedBy: outcome.terminatedBy,
      },
      runSessionTurn,
    });
  };
}
