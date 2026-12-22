/**
 * Live worker steering & finished subagent continuation service (Item 221 Slice B).
 *
 * Powers:
 * - `POST /api/autonomics/:id/workers/:workerId/steer`: delegates to the live
 *   `ChildAgentHandle.steer(text)` when the runtime subagent is running (falling
 *   back to the worker's own live chat session steer when running a direct turn)
 *   and mirrors `UserSteeringQueued` into the worker's live stream.
 * - `POST /api/autonomics/:id/workers/:workerId/continue`: continues a finished
 *   subagent via a live runtime `continueChild` runner when a retained snapshot
 *   is resident, or falls back cleanly to seeded session continuation over
 *   `worker.sessionId` with truthful metadata indicating which path ran.
 */
import type { ChildAgentHandle, SteeringReceipt } from "@reactive-agents/runtime";
import { appendChatTurn, updateSessionLastUsed } from "../db/chat-queries.js";
import {
  getBotWorker,
  updateBotWorkerRuntimeState,
  type BotWorkerRecord,
  type BotWorkersDb,
} from "./bot-workers.js";
import { openLiveWorkerStream, pushLiveWorkerEvent } from "./bot-worker-live-stream.js";
import { getRetainedWorkerSnapshot } from "./bot-worker-runtime-bridge.js";
import { steerRefusalText, steerStatusOf, validateSteerText } from "./chat-turn-steering.js";
import { emitResourceChanged } from "./resource-events.js";

/** Result from a live runtime `continueChild` / `continueChildRun` hook. */
export type RuntimeChildContinuationOutcome =
  | {
      readonly ok: true;
      readonly childId: string;
      readonly status: "running" | "completed" | "failed" | "stopped";
      readonly reply?: string;
      readonly tokensUsed?: number;
      readonly toolsUsed?: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: "not-found" | "still-running" | "not-resumable";
      readonly message: string;
    };

/** Optional runtime hooks injected by `server/index.ts` or tests for worker steer/continue. */
export interface BotWorkerContinuityHooks {
  /** Resolve the live `ChildAgentHandle` for a running runtime subagent worker. */
  readonly resolveChildHandle?: (worker: BotWorkerRecord) => ChildAgentHandle | undefined;
  /** Fallback live steer for a worker running a direct Cortex chat turn on `worker.sessionId`. */
  readonly steerWorkerSession?: (sessionId: string, text: string) => SteeringReceipt;
  /** Live runtime `continueChild` / `continueChildRun` hook when a parent ChildAgents snapshot is resident. */
  readonly continueRuntimeChild?: (input: {
    readonly worker: BotWorkerRecord;
    readonly subAgentId: string;
    readonly message: string;
  }) => Promise<RuntimeChildContinuationOutcome | null> | RuntimeChildContinuationOutcome | null;
  /** Seeded session continuation runner (typically wired to `runDetached` on `worker.sessionId`). */
  readonly runSeededContinuation?: (
    worker: BotWorkerRecord,
    message: string,
  ) => Promise<{ readonly started: boolean }> | { readonly started: boolean };
}

export type SteerWorkerResult =
  | {
      readonly ok: true;
      readonly status: 200;
      readonly accepted: true;
      readonly id: string;
      readonly workerId: string;
      readonly subAgentId: string | null;
      readonly target: "runtime-child" | "worker-session";
    }
  | {
      readonly ok: false;
      readonly status: 404 | 409 | 422;
      readonly accepted: false;
      readonly reason: string;
      readonly error: string;
    };

export type ContinueWorkerResult =
  | {
      readonly ok: true;
      readonly status: 200;
      readonly mode: "live-snapshot" | "seeded-session";
      readonly resumedLive: boolean;
      readonly fallbackReason?: string;
      readonly worker: BotWorkerRecord;
      readonly sessionId: string;
      readonly continuedFrom: string;
      readonly childId?: string;
      readonly reply?: string;
      readonly started: boolean;
    }
  | {
      readonly ok: false;
      readonly status: 404 | 409 | 422;
      readonly reason: string;
      readonly error: string;
    };

function emitWorkerSync(parentBotId: string, action: string): void {
  emitResourceChanged("bot-workers", action, parentBotId);
  emitResourceChanged("autonomics", "update", parentBotId);
}

/**
 * Steer a currently running dynamic subagent worker via its live `ChildAgentHandle`
 * (or its live chat turn when running directly on `worker.sessionId`).
 */
export function steerWorkerRuntime(
  db: BotWorkersDb,
  parentBotId: string,
  workerId: string,
  text: string,
  hooks: BotWorkerContinuityHooks = {},
): SteerWorkerResult {
  const found = getBotWorker(db, parentBotId, workerId);
  if (!found.ok) {
    return {
      ok: false,
      status: 404,
      accepted: false,
      reason: found.code,
      error: found.error,
    };
  }

  const valid = validateSteerText(text);
  if (!valid.ok) {
    return {
      ok: false,
      status: steerStatusOf(valid.reason),
      accepted: false,
      reason: valid.reason,
      error: steerRefusalText(valid.reason),
    };
  }

  const worker = found.worker;
  if (worker.status !== "running") {
    return {
      ok: false,
      status: 409,
      accepted: false,
      reason: "worker-not-running",
      error: `Worker "${worker.slug}" is ${worker.status}: continue it instead of steering.`,
    };
  }

  const childHandle = hooks.resolveChildHandle?.(worker);
  if (childHandle) {
    const receipt = childHandle.steer(valid.trimmed);
    if (!receipt.accepted) {
      return {
        ok: false,
        status: steerStatusOf(receipt.reason),
        accepted: false,
        reason: receipt.reason,
        error: steerRefusalText(receipt.reason),
      };
    }
    if (worker.subAgentId) {
      openLiveWorkerStream(worker.subAgentId, {
        parentBotId: worker.parentBotId,
        sessionId: worker.sessionId,
      });
      pushLiveWorkerEvent(worker.subAgentId, "ingest", {
        _tag: "UserSteeringQueued",
        id: receipt.id,
        text: valid.trimmed,
      });
    }
    return {
      ok: true,
      status: 200,
      accepted: true,
      id: receipt.id,
      workerId: worker.id,
      subAgentId: worker.subAgentId ?? null,
      target: "runtime-child",
    };
  }

  if (hooks.steerWorkerSession) {
    const receipt = hooks.steerWorkerSession(worker.sessionId, valid.trimmed);
    if (receipt.accepted) {
      if (worker.subAgentId) {
        openLiveWorkerStream(worker.subAgentId, {
          parentBotId: worker.parentBotId,
          sessionId: worker.sessionId,
        });
        pushLiveWorkerEvent(worker.subAgentId, "ingest", {
          _tag: "UserSteeringQueued",
          id: receipt.id,
          text: valid.trimmed,
        });
      }
      return {
        ok: true,
        status: 200,
        accepted: true,
        id: receipt.id,
        workerId: worker.id,
        subAgentId: worker.subAgentId ?? null,
        target: "worker-session",
      };
    }
    return {
      ok: false,
      status: steerStatusOf(receipt.reason),
      accepted: false,
      reason: receipt.reason,
      error: steerRefusalText(receipt.reason),
    };
  }

  return {
    ok: false,
    status: 409,
    accepted: false,
    reason: "no-live-run",
    error: `No live runtime handle is attached for worker "${worker.slug}".`,
  };
}

/**
 * Continue/reprompt a finished subagent worker (`completed` / `failed` / `stopped` / `idle`),
 * preferring a live runtime snapshot continuation when available and falling back cleanly to
 * seeded session continuation over `worker.sessionId`.
 */
export async function continueWorkerRuntime(
  db: BotWorkersDb,
  parentBotId: string,
  workerId: string,
  message: string,
  hooks: BotWorkerContinuityHooks = {},
): Promise<ContinueWorkerResult> {
  const found = getBotWorker(db, parentBotId, workerId);
  if (!found.ok) {
    return { ok: false, status: 404, reason: found.code, error: found.error };
  }

  const valid = validateSteerText(message);
  if (!valid.ok) {
    return {
      ok: false,
      status: steerStatusOf(valid.reason),
      reason: valid.reason,
      error: steerRefusalText(valid.reason),
    };
  }

  const worker = found.worker;
  if (worker.status === "running") {
    return {
      ok: false,
      status: 409,
      reason: "still-running",
      error: `Worker "${worker.slug}" is still running: steer it live instead.`,
    };
  }

  const continuedFrom = worker.subAgentId ?? worker.id;
  const runningWorker =
    updateBotWorkerRuntimeState(db, worker.parentBotId, worker.id, { status: "running" }) ?? worker;
  emitWorkerSync(worker.parentBotId, "continue");

  // Path A: Live runtime subagent continuation via Slice A's `continueChild` / `continueChildRun`.
  let fallbackReason: string | undefined;
  if (worker.subAgentId && hooks.continueRuntimeChild) {
    const runtimeOutcome = await hooks.continueRuntimeChild({
      worker: runningWorker,
      subAgentId: worker.subAgentId,
      message: valid.trimmed,
    });
    if (runtimeOutcome?.ok) {
      appendChatTurn(db, {
        sessionId: runningWorker.sessionId,
        role: "user",
        content: valid.trimmed,
        tokensUsed: 0,
      });
      if (runtimeOutcome.status !== "running") {
        appendChatTurn(db, {
          sessionId: runningWorker.sessionId,
          role: "assistant",
          content: runtimeOutcome.reply?.trim() || "Subagent continuation completed.",
          tokensUsed: runtimeOutcome.tokensUsed ?? 0,
          ...(runtimeOutcome.toolsUsed && runtimeOutcome.toolsUsed.length > 0
            ? { toolsUsed: [...runtimeOutcome.toolsUsed] }
            : {}),
        });
      }
      updateSessionLastUsed(db, runningWorker.sessionId);

      const finalStatus =
        runtimeOutcome.status === "running"
          ? "running"
          : runtimeOutcome.status === "failed"
            ? "failed"
            : runtimeOutcome.status === "stopped"
              ? "stopped"
              : "completed";
      const settledWorker =
        updateBotWorkerRuntimeState(db, runningWorker.parentBotId, runningWorker.id, {
          status: finalStatus,
        }) ?? runningWorker;
      emitWorkerSync(runningWorker.parentBotId, finalStatus === "running" ? "continue" : "complete");
      emitResourceChanged("chat", "update", runningWorker.sessionId);

      return {
        ok: true,
        status: 200,
        mode: "live-snapshot",
        resumedLive: true,
        worker: settledWorker,
        sessionId: settledWorker.sessionId,
        continuedFrom,
        childId: runtimeOutcome.childId,
        ...(runtimeOutcome.reply !== undefined ? { reply: runtimeOutcome.reply } : {}),
        started: true,
      };
    }
    fallbackReason = runtimeOutcome ? runtimeOutcome.reason : "snapshot-unavailable";
  } else {
    const hasInMemorySnapshot = worker.subAgentId ? getRetainedWorkerSnapshot(worker.subAgentId) !== undefined : false;
    fallbackReason = hasInMemorySnapshot ? "parent-run-closed" : "snapshot-evicted-or-restarted";
  }

  // Path B: Seeded session continuation over `worker.sessionId` (preserves persisted DB history + tool traces).
  const seeded = await hooks.runSeededContinuation?.(runningWorker, valid.trimmed);
  const started = seeded?.started ?? false;
  if (!started) {
    // If no async runner was wired (e.g. unit test without chat runner), record the user prompt on the session.
    appendChatTurn(db, {
      sessionId: runningWorker.sessionId,
      role: "user",
      content: valid.trimmed,
      tokensUsed: 0,
    });
    updateSessionLastUsed(db, runningWorker.sessionId);
    emitResourceChanged("chat", "update", runningWorker.sessionId);
  }

  return {
    ok: true,
    status: 200,
    mode: "seeded-session",
    resumedLive: false,
    ...(fallbackReason ? { fallbackReason } : {}),
    worker: runningWorker,
    sessionId: runningWorker.sessionId,
    continuedFrom,
    started,
  };
}
