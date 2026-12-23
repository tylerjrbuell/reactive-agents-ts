/**
 * Runs a real chat turn when a parent Bot messages one of its persistent subagent workers
 * (`worker.message`), instead of only appending the directive to the worker transcript.
 *
 * The turn runner is the detached chat runner installed in `server/index.ts`. Without one (tests, a
 * Cortex that has not finished starting) or when the worker session is busy, the directive is appended
 * to the worker session as a durable user turn so it is never lost.
 */
import { appendChatTurn, updateSessionLastUsed } from "../db/chat-queries.js";
import { cortexLog } from "../cortex-log.js";
import {
  updateBotWorkerRuntimeState,
  type BotWorkerRecord,
  type BotWorkersDb,
} from "./bot-workers.js";
import { isChatBusyRefusal } from "./chat-busy-refusal.js";
import { emitResourceChanged } from "./resource-events.js";

/** Runs one chat turn for a session (the detached chat runner). */
export type BotWorkerTurnRunner = (sessionId: string, message: string) => Promise<unknown>;

/** How a worker directive reached the worker. */
export type WorkerMessageDelivery = "started" | "appended";

let installedRunner: BotWorkerTurnRunner | null = null;

/** Install (or clear with `null`) the process-wide runner that starts a worker turn on `worker.message`. */
export function installBotWorkerTurnRunner(runner: BotWorkerTurnRunner | null): void {
  installedRunner = runner;
}

/** The installed worker turn runner, or `null`. */
export function getBotWorkerTurnRunner(): BotWorkerTurnRunner | null {
  return installedRunner;
}

/**
 * Start a worker turn for `message` and return once it is running or refused. The turn itself is detached:
 * `worker.message` never waits for the whole turn. The worker is `running` while the turn runs, then
 * `completed` or `failed`.
 */
export async function startWorkerMessageTurn(
  db: BotWorkersDb,
  worker: BotWorkerRecord,
  message: string,
): Promise<WorkerMessageDelivery> {
  const append = (): WorkerMessageDelivery => {
    appendChatTurn(db, { sessionId: worker.sessionId, role: "user", content: message, tokensUsed: 0 });
    updateSessionLastUsed(db, worker.sessionId);
    return "appended";
  };
  const runner = installedRunner;
  if (runner === null) return append();

  const settle = (status: "completed" | "failed"): void => {
    updateBotWorkerRuntimeState(db, worker.parentBotId, worker.id, { status });
    emitResourceChanged("bot-workers", status === "completed" ? "complete" : "fail", worker.parentBotId);
    emitResourceChanged("autonomics", "update", worker.parentBotId);
  };

  let outcome: Promise<{ readonly failed: boolean; readonly err?: unknown }>;
  try {
    outcome = runner(worker.sessionId, message).then(
      () => ({ failed: false }),
      (err: unknown) => ({ failed: true, err }),
    );
  } catch (err) {
    outcome = Promise.resolve({ failed: true, err });
  }

  // A busy refusal rejects before the turn starts, so one macrotask tells "refused" from "running".
  const early = await Promise.race([outcome, new Promise<"running">((r) => setTimeout(() => r("running"), 0))]);
  if (early !== "running") {
    if (!early.failed) {
      settle("completed");
      return "started";
    }
    if (!isChatBusyRefusal(early.err)) {
      cortexLog("warn", "bot-worker-message", "worker turn failed to start", {
        workerId: worker.id,
        error: String(early.err),
      });
    }
    return append();
  }
  updateBotWorkerRuntimeState(db, worker.parentBotId, worker.id, { status: "running" });
  emitResourceChanged("bot-workers", "running", worker.parentBotId);
  void outcome.then((res) => settle(res.failed ? "failed" : "completed"));
  return "started";
}
