/**
 * Canonical lookup and run-row settlement helpers for the runtime subagent
 * worker bridge (`bot-worker-runtime-bridge.ts`).
 */
import {
  findBotWorkerBySubAgentId,
  listBotWorkers,
  slugifyWorkerSlug,
  type BotWorkerRecord,
  type BotWorkerStatus,
  type BotWorkersDb,
} from "./bot-workers.js";

/** Terminal worker statuses eligible for in-place continuation matching. */
export const TERMINAL_WORKER_STATUSES: ReadonlySet<BotWorkerStatus> = new Set([
  "completed",
  "failed",
  "stopped",
]);

/** Strip trailing random 6-8 hex suffix from runtime agent display names. */
export function cleanWorkerDisplayName(rawName: string | undefined, fallbackId: string): string {
  const trimmed = (rawName ?? "").trim();
  if (!trimmed) return fallbackId.slice(0, 48);
  const cleaned = trimmed.replace(/-[0-9a-f]{6,8}$/i, "").trim();
  return (cleaned || trimmed).slice(0, 64);
}

/**
 * Fallback lookup by normalized worker name/slug within `parentBotId`
 * (preferring the same `parentRunId`, then a settled worker being continued).
 */
export function findWorkerByScopeName(
  db: BotWorkersDb,
  parentBotId: string | undefined,
  parentRunId: string | undefined,
  rawName: string | undefined,
): BotWorkerRecord | null {
  if (!parentBotId || !rawName) return null;
  const targetSlug = slugifyWorkerSlug(cleanWorkerDisplayName(rawName, ""));
  if (!targetSlug) return null;
  const listed = listBotWorkers(db, parentBotId);
  if (!listed.ok || listed.workers.length === 0) return null;
  const matches = listed.workers.filter((w) => {
    const wSlug = slugifyWorkerSlug(cleanWorkerDisplayName(w.name, w.slug));
    return wSlug === targetSlug || w.slug === targetSlug;
  });
  if (matches.length === 0) return null;
  if (parentRunId) {
    const sameParent = matches.find((w) => w.parentRunId === parentRunId);
    if (sameParent) return sameParent;
  }
  return matches.find((w) => TERMINAL_WORKER_STATUSES.has(w.status)) ?? null;
}

/**
 * Resolve an existing `cortex_bot_workers` row by canonical identity
 * (`subAgentId`, `continuedFrom`, `altIds`), falling back to normalized name
 * within the same parent run/bot.
 */
export function lookupRuntimeWorker(
  db: BotWorkersDb,
  subAgentId: string,
  parentBotId?: string,
  continuedFrom?: string,
  opts?: {
    readonly altIds?: readonly (string | undefined)[] | undefined;
    readonly parentRunId?: string | undefined;
    readonly name?: string | undefined;
  },
): BotWorkerRecord | null {
  const candidates = new Set<string>();
  const add = (v: string | undefined) => {
    if (v && v.trim().length > 0) candidates.add(v.trim());
  };
  add(subAgentId);
  add(continuedFrom);
  if (opts?.altIds) {
    for (const alt of opts.altIds) add(alt);
  }
  for (const id of candidates) {
    const hit = findBotWorkerBySubAgentId(db, id, parentBotId);
    if (hit) return hit;
  }
  return findWorkerByScopeName(db, parentBotId, opts?.parentRunId, opts?.name);
}

/**
 * Settle any still-`live` row in `cortex_runs` for a finished subagent worker
 * so the TopBar running-agent counter never sticks on a finished child run.
 */
export function settleLiveChildRunRow(
  db: BotWorkersDb,
  runIds: readonly (string | undefined)[],
  status: "completed" | "failed",
): void {
  const ids = [...new Set(runIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0))];
  if (ids.length === 0) return;
  const now = Date.now();
  try {
    const stmt = db.prepare(
      `UPDATE cortex_runs
       SET status = ?, completed_at = COALESCE(completed_at, ?)
       WHERE status = 'live' AND (run_id = ? OR context_run_id = ?)`,
    );
    for (const id of ids) {
      stmt.run(status, now, id, id);
    }
  } catch {
    /* Older or partial DB schemas without cortex_runs must not fail worker settlement */
  }
}
