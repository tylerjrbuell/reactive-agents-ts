// Run status vs grade per (tier, task): how often a run reports success the grader
// failed ("claimed success") and how often a run reports failure the grader passed
// ("finished work reported as failure"). Zero tokens; reads results files only.
//
//   bun .../scripts/status-vs-grade.ts <label>=<results.json>[,<results.json>] ...
import { readFileSync } from "node:fs"

interface Cell { readonly tier: string; readonly taskId: string; readonly run: number; readonly solved: boolean; readonly endStatus?: string | null; readonly seed?: number | null }
const load = (p: string): Cell[] => (JSON.parse(readFileSync(p, "utf8")) as { cells: Cell[] }).cells

for (const spec of process.argv.slice(2)) {
  const [label, paths] = spec.split("=") as [string, string]
  const cells = paths.split(",").flatMap(load)
  const claimed = cells.filter((c) => c.endStatus === "success" && !c.solved)
  const vetoed = cells.filter((c) => c.endStatus !== "success" && c.solved)
  console.log(`\n## ${label}: ${cells.length} cells; success-but-ungraded ${claimed.length}; failure-but-graded ${vetoed.length}`)
  const byTask = new Map<string, { claimed: number; vetoed: number }>()
  for (const c of claimed) { const k = `${c.tier}|${c.taskId}`; const v = byTask.get(k) ?? { claimed: 0, vetoed: 0 }; v.claimed++; byTask.set(k, v) }
  for (const c of vetoed) { const k = `${c.tier}|${c.taskId}`; const v = byTask.get(k) ?? { claimed: 0, vetoed: 0 }; v.vetoed++; byTask.set(k, v) }
  for (const [k, v] of [...byTask].sort()) console.log(`  ${k}: success-but-ungraded ${v.claimed}, failure-but-graded ${v.vetoed}`)
}
