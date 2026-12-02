// Runs that end status success with a final answer claiming tests passed while no
// code-execute call in the run succeeded (nothing could have run the tests).
// Zero tokens; reads results + traces.
//
//   bun .../scripts/unverified-claims.ts <label>=<results.json>[,<results.json>] ... [--tasks a,b]
import { readFileSync, existsSync } from "node:fs"

interface Cell { readonly cellId: string; readonly tier: string; readonly taskId: string; readonly solved: boolean; readonly accuracy: number | null; readonly endStatus?: string | null; readonly terminatedBy?: string | null; readonly traceFile?: string | null }
const argv = process.argv.slice(2)
const ti = argv.indexOf("--tasks"), tasks = ti >= 0 ? argv[ti + 1]!.split(",") : null
const CLAIM = /\b(all )?tests? (now )?(pass|passed|passing)\b|bun test (exits|exited|returns) 0|exits? (with )?(code )?0/i
for (const spec of argv.filter((a, i) => a.includes("=") && argv[i - 1] !== "--tasks")) {
  const [label, paths] = spec.split("=") as [string, string]
  const cells = paths.split(",").flatMap((p) => (JSON.parse(readFileSync(p, "utf8")) as { cells: Cell[] }).cells).filter((c) => !tasks || tasks.includes(c.taskId))
  const hits: string[] = []
  for (const c of cells) {
    if (!c.traceFile || !existsSync(c.traceFile)) continue
    const ev = readFileSync(c.traceFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>)
    const out = String(ev.find((e) => e["kind"] === "run-completed")?.["output"] ?? "")
    const ranOk = ev.some((e) => e["kind"] === "tool-call-end" && e["toolName"] === "code-execute" && e["ok"] !== false)
    if (CLAIM.test(out) && !ranOk) hits.push(`${c.cellId} status=${c.endStatus} by=${c.terminatedBy} acc=${c.accuracy?.toFixed(2)}`)
  }
  const succ = hits.filter((h) => h.includes("status=success")).length
  console.log(`## ${label}: ${hits.length} runs claim passing tests with no successful code-execute (${succ} of them status success)`)
  for (const h of hits) console.log(`  ${h}`)
}
