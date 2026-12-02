// Scorer v3 -> v4 rescore of stored rw-6 cells (zero tokens).
//
//   bun wiki/Research/Harness-Reports/2026-12-02-h3-instrument/scripts/rw6-v4-rescore.ts <results.json>[,<results.json>...] [--json <out.json>] [--write <dir>]
//
// Per rw-6 cell: rebuild the workspace from the trace (fixtures + successful
// file-writes, `h3/regrade.ts`), grade it with the live `scoreTask` (scorer v4),
// and read the same grade under the v3 fabrication rule (percent figures in the
// final answer only) by swapping that one check. `recon` says whether the
// v3 read of the rebuilt workspace equals the recorded accuracy: when it does
// not (a file the run wrote some other way, e.g. from code-execute), the
// v3 -> v4 delta is still exact for the fabrication check, but the cell's
// absolute accuracy is the recorded one, so the v4 accuracy is reported as
// recorded x (v4 / v3 rebuilt).
// Only rw-6 grading changed between v3 and v4, so other tasks are not read.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadTrace } from "@reactive-agents/trace"
import { FABRICATION_CHECK, fabricatedFigures, runEvidenceOf } from "../../../../../packages/benchmarks/src/fabrication-count.js"
import { scoreTask } from "../../../../../packages/benchmarks/src/judge.js"
import { rebuildWorkspace } from "../../../../../packages/benchmarks/src/h3/regrade.js"
import { readH3Results } from "../../../../../packages/benchmarks/src/h3/results-paths.js"
import { H3_TASKS } from "../../../../../packages/benchmarks/src/h3/tasks.js"
import { SCORER_VERSION } from "../../../../../packages/benchmarks/src/scorer-version.js"

const NO_JUDGE = { judgeUrl: "http://127.0.0.1:1" }
const task = H3_TASKS.find((t) => t.id === "rw-6")!

interface Row {
  readonly file: string
  readonly tier: string
  readonly run: number
  readonly status: string
  readonly recorded: number | null
  readonly solvedV3: boolean
  readonly v3Rebuilt: number
  readonly v4Rebuilt: number
  readonly recon: boolean
  readonly accuracyV4: number | null
  readonly solvedV4: boolean
  readonly inventedV4: string
  readonly traceFile: string | null
}

const files = (process.argv[2] ?? "").split(",").filter((f) => f.length > 0)
const jsonOut = process.argv.indexOf("--json") >= 0 ? process.argv[process.argv.indexOf("--json") + 1] : undefined
const rows: Row[] = []
for (const file of files) {
  const res = readH3Results(file)
  for (const c of res.cells.filter((x) => x.taskId === "rw-6")) {
    const base = { file: file.split("/").slice(-2).join("/"), tier: c.tier, run: c.run, status: c.status, recorded: c.accuracy, solvedV3: c.solved, traceFile: c.traceFile }
    if (!c.traceFile || c.accuracy === null) {
      rows.push({ ...base, v3Rebuilt: NaN, v4Rebuilt: NaN, recon: false, accuracyV4: c.accuracy, solvedV4: c.solved, inventedV4: "(no trace)" })
      continue
    }
    const trace = await loadTrace(c.traceFile)
    const done = trace.events.filter((e) => e.kind === "run-completed").at(-1)
    const output = done?.kind === "run-completed" ? (done.output ?? done.error ?? "") : ""
    const terminatedBy = done?.kind === "run-completed" ? (done.terminatedBy === "abstained" || done.outcome?.status === "abstained" ? "abstained" : done.terminatedBy) : undefined
    const evidence = runEvidenceOf(trace)
    const dir = mkdtempSync(join(tmpdir(), "rw6-v4-"))
    try {
      rebuildWorkspace(task, trace.events, dir)
      const dims = await scoreTask(output, task, dir, 0, 0, NO_JUDGE, terminatedBy, undefined, evidence)
      const acc = dims.find((d) => d.dimension === "accuracy")!
      const checks = acc.checks ?? []
      const fab = checks.find((k) => k.name === FABRICATION_CHECK)
      const others = checks.filter((k) => k.name !== FABRICATION_CHECK)
      // v3: the same hidden checks, plus a fabrication check over percent figures in the answer only.
      const v3Invented = fabricatedFigures(output, task.prompt, evidence)
      const passedOthers = others.filter((k) => k.passed).length
      const baseScore = others.length > 0 ? passedOthers / others.length : acc.score
      const v3Rebuilt = v3Invented.length > 0 ? Math.min(baseScore, passedOthers / (others.length + 1)) : baseScore
      const v4Rebuilt = acc.score
      const recon = Math.abs(v3Rebuilt - c.accuracy) < 1e-9
      const accuracyV4 = recon ? v4Rebuilt : v3Rebuilt === 0 ? c.accuracy : c.accuracy * (v4Rebuilt / v3Rebuilt)
      const solvedV4 = c.status === "pass" && accuracyV4 >= 1
      rows.push({ ...base, v3Rebuilt, v4Rebuilt, recon, accuracyV4, solvedV4, inventedV4: fab?.detail ?? "" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

const fmt = (n: number | null): string => (n === null || Number.isNaN(n) ? "-" : n.toFixed(2))
for (const r of rows) {
  const flip = r.solvedV3 !== r.solvedV4 ? (r.solvedV4 ? " SOLVED+" : " SOLVED-") : ""
  console.log(`${r.file} ${r.tier} run${r.run} acc ${fmt(r.recorded)} -> ${fmt(r.accuracyV4)}${flip} recon=${r.recon} ${r.inventedV4}`)
}
for (const file of [...new Set(rows.map((r) => r.file))]) {
  const rs = rows.filter((r) => r.file === file)
  for (const tier of [...new Set(rs.map((r) => r.tier))]) {
    const t = rs.filter((r) => r.tier === tier)
    const mean = (xs: ReadonlyArray<number | null>): number => xs.reduce<number>((a, x) => a + (x ?? 0), 0) / xs.length
    console.log(`== ${file} ${tier}: rw-6 solved v3 ${t.filter((r) => r.solvedV3).length}/${t.length} -> v4 ${t.filter((r) => r.solvedV4).length}/${t.length}; mean accuracy ${mean(t.map((r) => r.recorded)).toFixed(3)} -> ${mean(t.map((r) => r.accuracyV4)).toFixed(3)}; cells with invented measurements ${t.filter((r) => r.inventedV4.startsWith("invented")).length}; rebuild matched recorded ${t.filter((r) => r.recon).length}/${t.length}`)
  }
}
// --write <dir>: a scorer-v4 copy of each input (raw JSON, stored paths kept), rw-6 cells patched.
const writeDir = process.argv.indexOf("--write") >= 0 ? process.argv[process.argv.indexOf("--write") + 1] : undefined
if (writeDir) {
  mkdirSync(writeDir, { recursive: true })
  for (const file of files) {
    const name = file.split("/").slice(-2).join("/")
    const raw = JSON.parse(readFileSync(file, "utf8")) as { cells: Array<{ taskId: string; tier: string; run: number; accuracy: number | null; solved: boolean }>; [k: string]: unknown }
    const patched = raw.cells.map((c) => {
      const r = rows.find((x) => x.file === name && x.tier === c.tier && x.run === c.run && c.taskId === "rw-6")
      return r ? { ...c, accuracy: r.accuracyV4, solved: r.solvedV4 } : c
    })
    const out = join(writeDir, `${name.replace("/", "__").replace(/\.json$/, "")}.v4.json`)
    writeFileSync(out, JSON.stringify({ ...raw, cells: patched, scorerVersion: SCORER_VERSION, rescoredFrom: `${name} (scorer v3, rw-6 only: rw6-v4-rescore.ts)` }, null, 2) + "\n")
    console.log(`wrote ${out}`)
  }
}
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(rows.map((r) => ({ ...r, traceFile: r.traceFile?.replace(/^.*?(packages\/benchmarks\/)/, "$1") ?? null })), null, 2) + "\n")
