/**
 * Ending the `cortex_runs` row of a chat turn held at a human gate, and of the phantom `chat` run a
 * direct-llm turn used to leave open. Kept apart from `queries.ts` (size ledger).
 */
import type { getChatSession } from "./chat-queries.js";
import { OPEN_RUN_STATUSES_SQL } from "./run-status.js";

/** The database handle, typed by the existing query modules (no new `bun:sqlite` import). */
type Database = Parameters<typeof getChatSession>[0];

/**
 * End a run still held at a human gate (`awaiting-approval` / `awaiting-interaction`). Used when the
 * user dismisses the paused turn (`stopped`: nothing will resume it) and as the landing fallback when a
 * decided run settles without its terminal event reaching ingest (`completed` / `failed`). A run in any
 * other status is left alone, so a normal `AgentCompleted` is never overwritten. Returns rows changed.
 */
export function closeAwaitingRun(db: Database, runId: string, status: "stopped" | "completed" | "failed", now: number): number {
  const result = db
    .prepare(
      `UPDATE cortex_runs
          SET status = ?,
              completed_at = COALESCE((SELECT MAX(ts) FROM cortex_events WHERE cortex_events.run_id = cortex_runs.run_id), ?)
        WHERE run_id = ? AND status LIKE 'awaiting-%'`,
    )
    .run(status, now, runId);
  return result.changes as number;
}

/**
 * End the run row behind a held chat turn. The pending row carries the DURABLE run id, but a
 * `cortex_runs` row is keyed by the ingest `taskId`, so the durable id usually matches nothing. This
 * tries the durable id first (a run that reuses it as its task id), then the session's awaiting runs
 * (chat-root events carry the chat `sessionId`), taking the one whose last event is nearest to when the
 * turn was held (`heldAt`), so a second paused turn in the same session is left alone. Returns rows changed.
 */
export function closeHeldChatRun(
  db: Database,
  held: { readonly sessionId: string; readonly durableRunId: string; readonly heldAt: number },
  status: "stopped" | "completed" | "failed",
  now: number,
): number {
  if (closeAwaitingRun(db, held.durableRunId, status, now) > 0) return 1;
  const candidates = db
    .prepare(
      `SELECT r.run_id AS run_id, COALESCE((SELECT MAX(ts) FROM cortex_events e WHERE e.run_id = r.run_id), r.started_at) AS last_ts
         FROM cortex_runs r
        WHERE r.status LIKE 'awaiting-%'
          AND r.run_id IN (SELECT run_id FROM cortex_events WHERE session_id = ?)`,
    )
    .all(held.sessionId) as Array<{ run_id: string; last_ts: number }>;
  if (candidates.length === 0) return 0;
  const nearest = candidates.reduce((a, b) => (Math.abs(b.last_ts - held.heldAt) < Math.abs(a.last_ts - held.heldAt) ? b : a));
  return closeAwaitingRun(db, nearest.run_id, status, now);
}

/**
 * Legacy cleanup. Older framework builds published a direct-llm turn's `ChatTurn` events under the
 * placeholder taskId "chat", which created a phantom run nothing ever ended. The framework now
 * publishes taskId "" (no run), so no new row appears, but a DB written before that can hold one.
 * End one left open at boot; the row and its events are kept. Returns rows changed.
 */
export function closePhantomChatRun(db: Database, now: number): number {
  const result = db
    .prepare(
      `UPDATE cortex_runs
          SET status = 'stopped',
              completed_at = COALESCE((SELECT MAX(ts) FROM cortex_events WHERE cortex_events.run_id = cortex_runs.run_id), ?)
        WHERE run_id = 'chat' AND status IN ${OPEN_RUN_STATUSES_SQL}`,
    )
    .run(now);
  return result.changes as number;
}
