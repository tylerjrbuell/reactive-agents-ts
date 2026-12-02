// Re-grade the v0.19-final H3 baseline (scorer v1, older rw-3 check) with the
// CURRENT scorers (SCORER_VERSION 3), zero tokens, so the v0.20 HEAD run and the
// baseline are graded alike. Writes a copy per tier beside this script's parent:
//
//   bun wiki/Research/Harness-Reports/2026-12-02-h3-v020-head/scripts/rescore-v019.ts
//
// Same reconstruction as 2026-11-18-rescore/rescore.ts (fixtures + every
// successful file-write, then scoreTask with tool provenance), plus the v3 run
// evidence (runEvidenceOf) for the rw-6 fabrication check. Unmeasured cells are
// copied unchanged. Never writes to a trace.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import { loadTrace, toolProvenanceOf, type TraceEvent } from "@reactive-agents/trace"
import { scoreTask } from "../../../../../packages/benchmarks/src/judge.js"
import { writeFixtures } from "../../../../../packages/benchmarks/src/runner.js"
import { runEvidenceOf } from "../../../../../packages/benchmarks/src/fabrication-count.js"
import { H3_TASKS } from "../../../../../packages/benchmarks/src/h3/tasks.js"
import { h3Hashes } from "../../../../../packages/benchmarks/src/h3/freeze.js"
import { SCORER_VERSION } from "../../../../../packages/benchmarks/src/scorer-version.js"
import type { BenchmarkTask } from "../../../../../packages/benchmarks/src/types.js"

const HERE = dirname(new URL(import.meta.url).pathname)
const OUT = resolve(HERE, "..")
const SRC = resolve(HERE, "../../2026-11-18-h3-v0.19-final")
const NO_JUDGE = { judgeUrl: "http://127.0.0.1:1" }

interface Cell { readonly taskId: string; readonly accuracy: number | null; readonly solved: boolean; readonly status?: string; readonly inconclusive?: boolean; readonly traceFile?: string | null; readonly [k: string]: unknown }
interface Results { readonly cells: readonly Cell[]; readonly [k: string]: unknown }

const workspaceRelative = (p: string): string => {
  const i = p.search(/\.bench-run-[^/]+\//)
  return i >= 0 ? p.slice(i).replace(/^\.bench-run-[^/]+\//, "") : p.replace(/^\.\//, "")
}

function rebuildWorkspace(task: BenchmarkTask, events: readonly TraceEvent[], dir: string): void {
  writeFixtures(task, dir)
  const root = resolve(dir)
  for (const e of events) {
    if (e.kind !== "tool-call-end" || e.toolName !== "file-write" || e.ok === false) continue
    const { path, content } = (e.args ?? {}) as { path?: unknown; content?: unknown }
    if (typeof path !== "string" || typeof content !== "string") continue
    const dest = resolve(root, workspaceRelative(path))
    if (dest !== root && !dest.startsWith(root + sep)) continue
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, content, "utf8")
  }
}

async function regrade(task: BenchmarkTask, traceFile: string): Promise<number> {
  const trace = await loadTrace(traceFile)
  const done = trace.events.filter((e) => e.kind === "run-completed").at(-1)
  const output = done?.kind === "run-completed" ? (done.output ?? done.error ?? "") : ""
  const abstained = done?.kind === "run-completed" && (done.terminatedBy === "abstained" || done.outcome?.status === "abstained")
  const terminatedBy = abstained ? "abstained" : done?.kind === "run-completed" ? done.terminatedBy : undefined
  const dir = mkdtempSync(join(tmpdir(), "rescore-v019-"))
  try {
    rebuildWorkspace(task, trace.events, dir)
    const dims = await scoreTask(output, task, dir, 0, 0, NO_JUDGE, terminatedBy, toolProvenanceOf(trace), runEvidenceOf(trace))
    const acc = dims.find((d) => d.dimension === "accuracy")
    if (acc === undefined) throw new Error("no accuracy dimension")
    return acc.score
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

for (const name of ["final-qwen3-4b.json", "final-cogito-8b.json"]) {
  const res = JSON.parse(readFileSync(join(SRC, name), "utf8")) as Results
  let changed = 0
  const moved: string[] = []
  const cells: Cell[] = []
  for (const c of res.cells) {
    const task = H3_TASKS.find((t) => t.id === c.taskId)
    if (!task || c.accuracy === null || c.inconclusive === true || c.status !== "pass" || !c.traceFile || !existsSync(c.traceFile)) { cells.push(c); continue }
    const score = await regrade(task, c.traceFile)
    const solved = score >= 1
    if (Math.abs(score - c.accuracy) > 1e-9 || solved !== c.solved) { changed++; moved.push(`${String(c.cellId)} ${c.accuracy.toFixed(2)}->${score.toFixed(2)} solved ${c.solved}->${solved}`) }
    cells.push({ ...c, accuracy: score, solved })
  }
  const out = { ...res, taskHashes: h3Hashes(), scorerVersion: SCORER_VERSION, rescoredFrom: `2026-11-18-h3-v0.19-final/${name} (scorer v1)`, cells }
  writeFileSync(join(OUT, `baseline-v019-v3-${name.replace(/^final-/, "")}`), JSON.stringify(out, null, 2) + "\n")
  const before = res.cells.filter((c) => c.solved).length, after = cells.filter((c) => c.solved).length
  console.log(`${name}: changed ${changed}; solved ${before} -> ${after} of ${cells.length}`)
  for (const m of moved) console.log(`  ${m}`)
}
