import type { DeskRunDb as Database } from "../services/crashed-runs.js";
import { lineageJsonOf, parseLineage, type RunChild, type RunLineage } from "../services/run-lineage.js";

/** Record that `runId` was started from another run (the origin's row is untouched). */
export function setRunLineage(db: Database, runId: string, lineage: RunLineage): void {
  db.prepare("UPDATE cortex_runs SET lineage_of = ?, lineage_json = ? WHERE run_id = ?").run(lineage.of, lineageJsonOf(lineage), runId);
}

interface ChildRow {
  run_id: string;
  started_at: number;
  status: string;
  provider: string | null;
  model: string | null;
  lineage_of: string | null;
  lineage_json: string | null;
}

/** The runs started from `originId` (reruns and forks), newest first. */
export function getRunChildren(db: Database, originId: string): RunChild[] {
  const rows = db
    .prepare(
      `SELECT run_id, started_at, status, provider, model, lineage_of, lineage_json
         FROM cortex_runs WHERE lineage_of = ? ORDER BY started_at DESC LIMIT 200`,
    )
    .all(originId) as ChildRow[];
  return rows.flatMap((r) => {
    const lineage = parseLineage(r.lineage_of, r.lineage_json);
    return lineage
      ? [{ runId: r.run_id, startedAt: r.started_at, status: r.status, lineage, ...(r.provider ? { provider: r.provider } : {}), ...(r.model ? { model: r.model } : {}) }]
      : [];
  });
}
