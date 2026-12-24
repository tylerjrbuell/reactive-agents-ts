/**
 * Reactive Bot Worker Suspend & Wake service (Item 212).
 *
 * Bridges `cortex_bot_workers` lifecycle events into `@reactive-agents/runtime`'s
 * durable {@link WaitService} (`registerWait` / `deliverEvent` / `cancelWait`)
 * and {@link translateAgentMessageToLLMMessage} (`WakeupBoundary`):
 *
 * - When a parent Bot spawns a persistent background worker (`wakeParentOnDone !== false`),
 *   two durable one-shot waits are registered: `worker.completed:<workerId>` and
 *   `worker.question:<workerId>`. The parent Bot finishes its turn at 0 idle LLM tokens.
 * - When the background worker finishes (`completed` / `failed`) or escalates a
 *   `question`, {@link WaitServiceApi.deliverEvent} fires atomically at-most-once.
 * - The wake payload is validated and fenced through `WakeupBoundary` (`role: "user"`),
 *   checked against parent Bot pause state and re-entrancy guards, delivered to the
 *   parent Bot's Home Chat (`homeSessionId`), and synced to the UI via
 *   `cortex.resource.changed` (`bot-workers`, `chat`).
 */
import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import {
  initDurableWaitSchema,
  makeDurableWaitStore,
  makeWaitService,
  translateAgentMessageToLLMMessage,
  type AgentMessage,
  type DurableWait,
  type WaitServiceApi,
} from "@reactive-agents/runtime";
import type { DatabaseLike, StatementLike } from "@reactive-agents/runtime-shim";
import { appendChatTurn, updateSessionLastUsed } from "../db/chat-queries.js";
import { getGatewayAgent } from "../db/queries.js";
import {
  enqueueQueuedWake,
  listBotsWithQueuedWakes,
  listQueuedWakes,
  removeQueuedWake,
  type QueuedWakeRecord,
} from "../db/queued-wake-queries.js";
import { cortexLog } from "../cortex-log.js";
import { ensureBotHomeSession } from "./bot-home-chat.js";
import { isChatBusyRefusal } from "./chat-busy-refusal.js";
import { getBotWorker, listAllBotWorkersByParent, type BotWorkersDb } from "./bot-workers.js";
import { emitResourceChanged } from "./resource-events.js";

/** Default wait timeout (24 hours) for persistent background workers. */
export const DEFAULT_WORKER_WAIT_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** Default delay between retries of a queued wake whose Home Chat is busy. */
export const DEFAULT_BUSY_RETRY_MS = 5_000;

/** Retries before a busy Home Chat stops being polled (about an hour at the default delay); a restart or resume drains again. */
const MAX_BUSY_RETRIES = 720;

/** Active registered WaitService entry projected for UI indicators. */
export interface ActiveWorkerWait {
  readonly workerId: string;
  readonly workerName: string;
  readonly workerSlug: string;
  readonly waitId: string;
  readonly eventName: string;
  readonly createdAt: number;
  readonly deadlineAt: number;
}

/** Queued wake stimulus held while the parent Bot is paused or already waking. */
export interface QueuedWorkerWake {
  readonly wakeupId: string;
  readonly parentBotId: string;
  readonly workerId: string;
  readonly workerName: string;
  readonly workerSlug: string;
  readonly kind: WorkerWakeEventKind;
  readonly content: string;
  readonly queuedAt: number;
}

/** Supported worker lifecycle wake event kinds. */
export type WorkerWakeEventKind = "completed" | "failed" | "question";

/** Input for {@link BotWorkerWakeupService.registerWorkerWaits}. */
export interface RegisterWorkerWaitsInput {
  readonly parentBotId: string;
  readonly workerId: string;
  readonly parentRunId?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

/** Input for {@link BotWorkerWakeupService.deliverWorkerWakeEvent}. */
export interface DeliverWorkerWakeInput {
  readonly parentBotId: string;
  readonly workerId: string;
  readonly kind: WorkerWakeEventKind;
  readonly summary: string;
  readonly wakeupId?: string | undefined;
}

/** Outcome returned by {@link BotWorkerWakeupService.deliverWorkerWakeEvent}. */
export interface DeliverWorkerWakeResult {
  readonly woken: boolean;
  readonly queued: boolean;
  readonly reason?: "not-registered" | "already-delivered" | "bot-paused" | "reentrant" | "boundary-rejected" | "no-home-session";
  readonly wait?: DurableWait;
  readonly homeSessionId?: string;
}

/** Dependencies for {@link makeBotWorkerWakeupService}. */
export interface BotWorkerWakeupDeps {
  readonly db: BotWorkersDb;
  /** Optional detached turn runner (wired to `runDetached` in `server/index.ts`). */
  readonly runHomeChatTurn?: (sessionId: string, message: string) => Promise<unknown>;
  /**
   * Called after a queued peer wake's turn ends, with the turn result, so a plain-text answer to a peer
   * question reaches the sender (`deliverPlainAnswerAsPeerReply`). Injected, not imported: `peer-message-wakeup`
   * already imports this module.
   */
  readonly onPeerWakeTurnEnded?: (botId: string, peerMessageId: string, turnResult: unknown) => Promise<unknown>;
  readonly defaultTimeoutMs?: number;
  /**
   * Delay before a queued wake is retried while the Home Chat is busy (default 5000 ms). The retry is the
   * "next boundary" for a turn Cortex does not observe end (a user turn); `0` disables it, so only a
   * finished wake turn, a resume or a startup drain dispatches the queue.
   */
  readonly busyRetryMs?: number;
}

/** Shared Cortex worker-wakeup coordinator backed by {@link WaitServiceApi}. */
export interface BotWorkerWakeupService {
  readonly waitService: WaitServiceApi;
  /** Register durable `worker.completed:<id>` and `worker.question:<id>` waits. */
  readonly registerWorkerWaits: (input: RegisterWorkerWaitsInput) => Promise<readonly DurableWait[]>;
  /** Deliver a worker completion/failure/question event via `WaitService.deliverEvent` and wake the parent Bot. */
  readonly deliverWorkerWakeEvent: (input: DeliverWorkerWakeInput) => Promise<DeliverWorkerWakeResult>;
  /** Cancel pending waits for a stopped or deleted worker. */
  readonly cancelWorkerWaits: (workerId: string) => Promise<number>;
  /** List active pending worker waits for one parent Bot (deduplicated per worker). */
  readonly listActiveWorkerWaits: (parentBotId: string) => Promise<readonly ActiveWorkerWait[]>;
  /** Synchronously list active pending worker waits grouped by parent Bot for `listAutonomics`. */
  readonly listActiveWorkerWaitsByParentSync: () => ReadonlyMap<string, readonly ActiveWorkerWait[]>;
  /** Inspect queued worker wake events (persisted in SQLite) held while a Bot is paused or busy. */
  readonly getQueuedWakes: (parentBotId: string) => readonly QueuedWorkerWake[];
  /**
   * Dispatch every queued wake (worker reports and peer messages) for a Bot, oldest first, once it is not
   * paused and its Home Chat is free. A wake leaves the queue only after it was dispatched.
   */
  readonly drainQueuedWakes: (parentBotId: string) => Promise<number>;
  /** Drain every Bot that has queued wakes: called once at startup so a restart loses no wake. */
  readonly drainAllQueuedWakes: () => Promise<number>;
  /**
   * Drain a Bot's queue soon (next tick), e.g. after a detached wake turn ended; never throws.
   * With `busy: true` the drain waits the busy-retry delay instead (the Home Chat refused a turn).
   */
  readonly requestDrain: (botId: string, opts?: { readonly busy?: boolean }) => void;
}

/** Dedup key for worker completion/failure waits. */
export function workerCompletedDedupKey(workerId: string): string {
  return `worker.completed:${workerId}`;
}

/** Dedup key for worker question escalation waits. */
export function workerQuestionDedupKey(workerId: string): string {
  return `worker.question:${workerId}`;
}

function adaptDbToDatabaseLike(db: BotWorkersDb): DatabaseLike {
  const wrapStmt = (stmt: ReturnType<BotWorkersDb["prepare"]>): StatementLike => ({
    run: (...params: unknown[]) => {
      const res = stmt.run(...(params as Parameters<typeof stmt.run>));
      return {
        changes: typeof res.changes === "number" ? res.changes : 0,
        ...(typeof res.lastInsertRowid === "number" || typeof res.lastInsertRowid === "bigint"
          ? { lastInsertRowid: res.lastInsertRowid }
          : {}),
      };
    },
    get: (...params: unknown[]) => stmt.get(...(params as Parameters<typeof stmt.get>)) ?? undefined,
    all: (...params: unknown[]) => stmt.all(...(params as Parameters<typeof stmt.all>)),
  });

  return {
    exec: (sql: string) => {
      db.exec(sql);
    },
    prepare: (sql: string) => wrapStmt(db.prepare(sql)),
    query: (sql: string) => wrapStmt(db.query(sql)),
    transaction: <F extends (...args: never[]) => unknown>(fn: F): F => {
      const tx = db.transaction(fn);
      const run = (...args: Parameters<F>): ReturnType<F> => tx(...args) as ReturnType<F>;
      return Object.assign(run, fn);
    },
    close: () => {
      db.close();
    },
  };
}

function buildWakeHeader(workerName: string, workerSlug: string, kind: WorkerWakeEventKind): string {
  if (kind === "question") {
    return `[Worker question: ${workerName} (${workerSlug}) · question]`;
  }
  return `[Worker report: ${workerName} (${workerSlug}) · ${kind}]`;
}

function isParentBotPaused(db: BotWorkersDb, parentBotId: string): boolean {
  const row = getGatewayAgent(db, parentBotId);
  return row?.status === "paused";
}

/**
 * Construct a {@link BotWorkerWakeupService} backed by Cortex's SQLite DB and
 * `@reactive-agents/runtime`'s {@link makeWaitService}.
 */
export function makeBotWorkerWakeupService(deps: BotWorkerWakeupDeps): BotWorkerWakeupService {
  const { db, runHomeChatTurn, onPeerWakeTurnEnded } = deps;
  const defaultTimeoutMs = deps.defaultTimeoutMs ?? DEFAULT_WORKER_WAIT_TIMEOUT_MS;

  const dbLike = adaptDbToDatabaseLike(db);
  initDurableWaitSchema(dbLike);
  const store = makeDurableWaitStore(dbLike);
  const waitService = makeWaitService(store);

  const busyRetryMs = deps.busyRetryMs ?? DEFAULT_BUSY_RETRY_MS;
  const inFlightSessions = new Set<string>();
  const draining = new Set<string>();
  const drainTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const busyAttempts = new Map<string, number>();

  // The queue is SQLite-backed (`cortex_queued_wakes`), so a restart keeps every held wake.
  const enqueueWake = (wake: QueuedWorkerWake): void => {
    enqueueQueuedWake(db, {
      wakeId: wake.wakeupId,
      botId: wake.parentBotId,
      source: "worker",
      content: wake.content,
      meta: { workerId: wake.workerId, workerName: wake.workerName, workerSlug: wake.workerSlug, kind: wake.kind },
      queuedAt: wake.queuedAt,
    });
  };

  const scheduleDrain = (botId: string, delayMs: number): void => {
    if (drainTimers.has(botId)) return;
    const timer = setTimeout(() => {
      drainTimers.delete(botId);
      drainQueuedWakes(botId).catch((err) => {
        cortexLog("warn", "bot-worker-wakeup", "queued wake drain failed", { botId, error: String(err) });
      });
    }, delayMs);
    if (typeof timer === "object" && "unref" in timer) timer.unref();
    drainTimers.set(botId, timer);
  };

  const dispatchWakeToHomeChat = async (
    parentBotId: string,
    content: string,
    onTurnResult?: (turnResult: unknown) => Promise<unknown>,
  ): Promise<{ readonly ok: true; readonly homeSessionId: string } | { readonly ok: false; readonly reason: "reentrant" | "no-home-session" }> => {
    const ensured = ensureBotHomeSession(db, parentBotId);
    if (!ensured.ok) return { ok: false, reason: "no-home-session" };
    const homeSessionId = ensured.homeSessionId;

    if (inFlightSessions.has(homeSessionId)) {
      return { ok: false, reason: "reentrant" };
    }

    inFlightSessions.add(homeSessionId);
    try {
      if (runHomeChatTurn) {
        try {
          const turnResult = await runHomeChatTurn(homeSessionId, content);
          await onTurnResult?.(turnResult);
        } catch (err) {
          // A busy session keeps the wake queued for the next boundary; it is never dropped into the transcript.
          if (isChatBusyRefusal(err)) return { ok: false, reason: "reentrant" };
          // Any other runner failure: never lose the worker report.
          cortexLog("warn", "bot-worker-wakeup", "home chat wake turn fell back to appendChatTurn", {
            parentBotId,
            homeSessionId,
            error: String(err),
          });
          appendChatTurn(db, {
            sessionId: homeSessionId,
            role: "user",
            content,
            tokensUsed: 0,
          });
          updateSessionLastUsed(db, homeSessionId);
        }
      } else {
        appendChatTurn(db, {
          sessionId: homeSessionId,
          role: "user",
          content,
          tokensUsed: 0,
        });
        updateSessionLastUsed(db, homeSessionId);
      }
      emitResourceChanged("bot-workers", "woken", parentBotId);
      emitResourceChanged("chat", "worker-wake", homeSessionId);
      // The wake turn ended: that is a boundary, so anything queued behind it goes next.
      if (listQueuedWakes(db, parentBotId).length > 0) scheduleDrain(parentBotId, 0);
      return { ok: true, homeSessionId };
    } finally {
      inFlightSessions.delete(homeSessionId);
    }
  };

  const cancelByDedupKey = async (dedupKey: string): Promise<boolean> => {
    const existing = await Effect.runPromise(waitService.getWaitByDedupKey(dedupKey));
    if (!existing || existing.status !== "pending") return false;
    const res = await Effect.runPromise(
      waitService.cancelWait(existing.waitId).pipe(Effect.either),
    );
    return res._tag === "Right" && res.right.cancelled;
  };

  const registerWorkerWaits = async (
    input: RegisterWorkerWaitsInput,
  ): Promise<readonly DurableWait[]> => {
    const timeoutMs = input.timeoutMs ?? defaultTimeoutMs;
    const completedRes = await Effect.runPromise(
      waitService.registerWait({
        dedupKey: workerCompletedDedupKey(input.workerId),
        eventName: "worker.completed",
        entityKey: input.parentBotId,
        workItemId: input.workerId,
        ...(input.parentRunId ? { runId: input.parentRunId } : {}),
        timeoutMs,
      }),
    );
    const questionRes = await Effect.runPromise(
      waitService.registerWait({
        dedupKey: workerQuestionDedupKey(input.workerId),
        eventName: "worker.question",
        entityKey: input.parentBotId,
        workItemId: input.workerId,
        ...(input.parentRunId ? { runId: input.parentRunId } : {}),
        timeoutMs,
      }),
    );
    emitResourceChanged("bot-workers", "wait-registered", input.parentBotId);
    return [completedRes.wait, questionRes.wait];
  };

  const deliverWorkerWakeEvent = async (
    input: DeliverWorkerWakeInput,
  ): Promise<DeliverWorkerWakeResult> => {
    const dedupKey =
      input.kind === "question"
        ? workerQuestionDedupKey(input.workerId)
        : workerCompletedDedupKey(input.workerId);
    const wakeupId = input.wakeupId ?? `wake_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const summaryText = input.summary.trim() || `Worker ${input.kind}.`;

    const deliverEither = await Effect.runPromise(
      waitService
        .deliverEvent({
          dedupKey,
          wakeupId,
          payload: {
            parentBotId: input.parentBotId,
            workerId: input.workerId,
            kind: input.kind,
            summary: summaryText,
          },
        })
        .pipe(Effect.either),
    );

    if (deliverEither._tag === "Left") {
      return { woken: false, queued: false, reason: "not-registered" };
    }

    const delivered = deliverEither.right;
    if (!delivered.delivered) {
      return {
        woken: false,
        queued: false,
        reason: "already-delivered",
        wait: delivered.wait,
      };
    }

    // Once a worker finishes (completed/failed), cancel any lingering pending question wait.
    if (input.kind !== "question") {
      await cancelByDedupKey(workerQuestionDedupKey(input.workerId));
    }

    const workerLookup = getBotWorker(db, input.parentBotId, input.workerId);
    const workerName = workerLookup.ok ? workerLookup.worker.name : input.workerId;
    const workerSlug = workerLookup.ok ? workerLookup.worker.slug : input.workerId;

    const agentMessage: AgentMessage = {
      messageId: wakeupId,
      senderId: input.workerId,
      recipientId: input.parentBotId,
      kind: input.kind === "question" ? "question" : "handoff",
      hopCount: 1,
      trust: "verified-peer",
      origin: `cortex:bot-worker:${workerSlug}`,
      payload: `${buildWakeHeader(workerName, workerSlug, input.kind)}\n${summaryText}`,
      correlationId: input.workerId,
      timestamp: Date.now(),
      metadata: {
        workerId: input.workerId,
        workerName,
        workerSlug,
        status: input.kind,
      },
    };

    const translatedEither = await Effect.runPromise(
      translateAgentMessageToLLMMessage(agentMessage).pipe(Effect.either),
    );
    if (translatedEither._tag === "Left") {
      cortexLog("warn", "bot-worker-wakeup", "WakeupBoundary rejected worker wake message", {
        parentBotId: input.parentBotId,
        workerId: input.workerId,
        reason: translatedEither.left.reason,
      });
      return {
        woken: false,
        queued: false,
        reason: "boundary-rejected",
        wait: delivered.wait,
      };
    }

    const wakeContent = translatedEither.right.content;

    if (isParentBotPaused(db, input.parentBotId)) {
      enqueueWake({
        wakeupId,
        parentBotId: input.parentBotId,
        workerId: input.workerId,
        workerName,
        workerSlug,
        kind: input.kind,
        content: wakeContent,
        queuedAt: Date.now(),
      });
      emitResourceChanged("bot-workers", "wake-queued", input.parentBotId);
      return {
        woken: false,
        queued: true,
        reason: "bot-paused",
        wait: delivered.wait,
      };
    }

    const dispatched = await dispatchWakeToHomeChat(input.parentBotId, wakeContent);
    if (!dispatched.ok) {
      if (dispatched.reason === "reentrant") {
        enqueueWake({
          wakeupId,
          parentBotId: input.parentBotId,
          workerId: input.workerId,
          workerName,
          workerSlug,
          kind: input.kind,
          content: wakeContent,
          queuedAt: Date.now(),
        });
        emitResourceChanged("bot-workers", "wake-queued", input.parentBotId);
        if (busyRetryMs > 0) scheduleDrain(input.parentBotId, busyRetryMs);
        return {
          woken: false,
          queued: true,
          reason: "reentrant",
          wait: delivered.wait,
        };
      }
      return {
        woken: false,
        queued: false,
        reason: dispatched.reason,
        wait: delivered.wait,
      };
    }

    return {
      woken: true,
      queued: false,
      wait: delivered.wait,
      homeSessionId: dispatched.homeSessionId,
    };
  };

  const cancelWorkerWaits = async (workerId: string): Promise<number> => {
    let cancelled = 0;
    if (await cancelByDedupKey(workerCompletedDedupKey(workerId))) cancelled += 1;
    if (await cancelByDedupKey(workerQuestionDedupKey(workerId))) cancelled += 1;
    return cancelled;
  };

  const listActiveWorkerWaits = async (parentBotId: string): Promise<readonly ActiveWorkerWait[]> => {
    const waits = await Effect.runPromise(
      waitService.listWaits({ entityKey: parentBotId, status: "pending" }),
    );
    const byWorker = new Map<string, ActiveWorkerWait>();
    for (const w of waits) {
      if (w.eventName !== "worker.completed" && w.eventName !== "worker.question") continue;
      const workerId = w.workItemId;
      if (!workerId || byWorker.has(workerId)) continue;
      const lookup = getBotWorker(db, parentBotId, workerId);
      if (!lookup.ok) continue;
      byWorker.set(workerId, {
        workerId,
        workerName: lookup.worker.name,
        workerSlug: lookup.worker.slug,
        waitId: w.waitId,
        eventName: w.eventName,
        createdAt: w.createdAt,
        deadlineAt: w.deadlineAt,
      });
    }
    return [...byWorker.values()];
  };

  const listActiveWorkerWaitsByParentSync = (): ReadonlyMap<string, readonly ActiveWorkerWait[]> => {
    const rows = db
      .prepare(
        `SELECT wait_id, entity_key, work_item_id, event_name, created_at, deadline_at
         FROM durable_waits
         WHERE status = 'pending' AND event_name IN ('worker.completed', 'worker.question')
         ORDER BY created_at ASC`,
      )
      .all() as Array<{
      readonly wait_id: string;
      readonly entity_key: string | null;
      readonly work_item_id: string | null;
      readonly event_name: string;
      readonly created_at: number;
      readonly deadline_at: number;
    }>;

    const workersByParent = listAllBotWorkersByParent(db);
    const result = new Map<string, ActiveWorkerWait[]>();
    const seenPerBot = new Map<string, Set<string>>();

    for (const row of rows) {
      const parentBotId = row.entity_key;
      const workerId = row.work_item_id;
      if (!parentBotId || !workerId) continue;
      let seen = seenPerBot.get(parentBotId);
      if (!seen) {
        seen = new Set<string>();
        seenPerBot.set(parentBotId, seen);
      }
      if (seen.has(workerId)) continue;
      const worker = workersByParent.get(parentBotId)?.find((w) => w.id === workerId);
      if (!worker) continue;
      seen.add(workerId);
      const entry: ActiveWorkerWait = {
        workerId,
        workerName: worker.name,
        workerSlug: worker.slug,
        waitId: row.wait_id,
        eventName: row.event_name,
        createdAt: row.created_at,
        deadlineAt: row.deadline_at,
      };
      const bucket = result.get(parentBotId);
      if (bucket) bucket.push(entry);
      else result.set(parentBotId, [entry]);
    }
    return result;
  };

  const toQueuedWorkerWake = (r: QueuedWakeRecord): QueuedWorkerWake => {
    const str = (v: unknown, fallback: string): string => (typeof v === "string" ? v : fallback);
    const kind = r.meta.kind === "failed" || r.meta.kind === "question" ? r.meta.kind : "completed";
    return {
      wakeupId: r.wakeId,
      parentBotId: r.botId,
      workerId: str(r.meta.workerId, ""),
      workerName: str(r.meta.workerName, ""),
      workerSlug: str(r.meta.workerSlug, ""),
      kind,
      content: r.content,
      queuedAt: r.queuedAt,
    };
  };

  const getQueuedWakes = (parentBotId: string): readonly QueuedWorkerWake[] =>
    listQueuedWakes(db, parentBotId, "worker").map(toQueuedWorkerWake);

  const drainQueuedWakes = async (parentBotId: string): Promise<number> => {
    if (draining.has(parentBotId)) return 0;
    if (isParentBotPaused(db, parentBotId)) return 0;
    draining.add(parentBotId);
    let dispatchedCount = 0;
    try {
      for (const item of listQueuedWakes(db, parentBotId)) {
        // Bot paused again mid-drain: the remaining wakes stay queued.
        if (isParentBotPaused(db, parentBotId)) break;
        const peerMessageId = typeof item.meta.peerMessageId === "string" ? item.meta.peerMessageId : undefined;
        const res = await dispatchWakeToHomeChat(
          parentBotId,
          item.content,
          item.source === "peer" && peerMessageId !== undefined && onPeerWakeTurnEnded
            ? (turnResult) => onPeerWakeTurnEnded(parentBotId, peerMessageId, turnResult)
            : undefined,
        );
        if (res.ok) {
          removeQueuedWake(db, item.wakeId);
          dispatchedCount += 1;
          busyAttempts.delete(parentBotId);
        } else if (res.reason === "reentrant") {
          // Home Chat still busy: keep the rest (in order) and try again at the next boundary.
          const attempts = (busyAttempts.get(parentBotId) ?? 0) + 1;
          busyAttempts.set(parentBotId, attempts);
          if (busyRetryMs > 0 && attempts <= MAX_BUSY_RETRIES) scheduleDrain(parentBotId, busyRetryMs);
          break;
        } else {
          // No home session / boundary rejected: this wake can never be delivered, so it must not block the queue.
          removeQueuedWake(db, item.wakeId);
        }
      }
    } finally {
      draining.delete(parentBotId);
    }
    if (dispatchedCount > 0) emitResourceChanged("bot-workers", "wake-drained", parentBotId);
    return dispatchedCount;
  };

  const drainAllQueuedWakes = async (): Promise<number> => {
    let total = 0;
    for (const botId of listBotsWithQueuedWakes(db)) total += await drainQueuedWakes(botId);
    return total;
  };

  const requestDrain = (botId: string, opts?: { readonly busy?: boolean }): void => {
    if (opts?.busy === true) {
      if (busyRetryMs > 0) scheduleDrain(botId, busyRetryMs);
      return;
    }
    scheduleDrain(botId, 0);
  };

  return {
    waitService,
    registerWorkerWaits,
    deliverWorkerWakeEvent,
    cancelWorkerWaits,
    listActiveWorkerWaits,
    listActiveWorkerWaitsByParentSync,
    getQueuedWakes,
    drainQueuedWakes,
    drainAllQueuedWakes,
    requestDrain,
  };
}

// ─── Process-level singleton install (matches resource-events / budget-gate pattern) ───

let installedWakeupService: BotWorkerWakeupService | null = null;

/** Install (or clear with `null`) the process-wide {@link BotWorkerWakeupService}. */
export function installBotWorkerWakeupService(service: BotWorkerWakeupService | null): void {
  installedWakeupService = service;
}

/** Return the currently installed {@link BotWorkerWakeupService}, or `null` when uninstalled. */
export function getBotWorkerWakeupService(): BotWorkerWakeupService | null {
  return installedWakeupService;
}

/**
 * Convenience helper for `listAutonomics`: returns active pending worker waits
 * grouped by parent Bot ID when the wakeup service is installed, else an empty map.
 */
export function listInstalledWorkerWaitsByParent(): ReadonlyMap<string, readonly ActiveWorkerWait[]> {
  return installedWakeupService ? installedWakeupService.listActiveWorkerWaitsByParentSync() : new Map();
}
