// Act-or-answer activation counts and instrument facts per results file, read from
// each cell's trace (adapted from ../../2026-11-07-act-or-answer-auto/act.ts).
// The kernel tally (result.metadata.extensions.actOrAnswer) is not persisted by
// run-h3 or the trace, so counts are re-derived from trace events:
//   forced        = guard-fired {guard: act-or-answer} events (one per forced request)
//   called/answered/noCall = metadata.result of those events
//   callOk        = called events whose named tools all have a successful tool-call-end later in the same iteration
//   noCallTurns   = think llm-exchange turns that offered a domain tool, returned no tool call, not the last think turn (loose stall proxy)
//   mode          = run-started.config.mechanisms.actOrAnswer / actOrAnswerSource
//   seeds         = distinct cell seeds
//   bun act.ts <results.json>...  (add --cells to print per-cell forced counts)
import { readFileSync, existsSync } from "node:fs"

type Ev = Record<string, unknown> & { kind: string; seq: number; iter?: number }
type Cell = { cellId: string; tier: string; taskId: string; run: number; seed?: number; traceFile: string | null }

export interface CellAct { forced: number; called: number; answered: number; noCall: number; callOk: number; noCallTurns: number; offeredTurns: number; mode: string }

const abs = (p: string): string => (p.startsWith("/") ? p : new URL(`../../../../../${p}`, import.meta.url).pathname)

export function cellAct(traceFile: string | null): CellAct {
  const a: CellAct = { forced: 0, called: 0, answered: 0, noCall: 0, callOk: 0, noCallTurns: 0, offeredTurns: 0, mode: "no-trace" }
  if (!traceFile || !existsSync(abs(traceFile))) return a
  const evs = readFileSync(abs(traceFile), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Ev).sort((x, y) => x.seq - y.seq)
  const rs = evs.find((e) => e.kind === "run-started") as { config?: { mechanisms?: { actOrAnswer?: unknown; actOrAnswerSource?: unknown } } } | undefined
  a.mode = `${String(rs?.config?.mechanisms?.actOrAnswer)}/${String(rs?.config?.mechanisms?.actOrAnswerSource)}`
  evs.forEach((e, i) => {
    if (e.kind !== "guard-fired" || e.guard !== "act-or-answer") return
    a.forced++
    const m = (e.metadata ?? {}) as { result?: string; tools?: string[] }
    if (m.result === "called") {
      a.called++
      const tools = m.tools ?? []
      const later = evs.slice(i + 1).filter((x) => x.kind === "tool-call-end" && x.iter === e.iter)
      if (tools.length > 0 && tools.every((t) => later.some((x) => (x.toolName === t || x.tool === t || x.name === t) && x.ok !== false && x.success !== false && !x.error))) a.callOk++
    } else if (m.result === "answered") a.answered++
    else a.noCall++
  })
  const lx = evs.filter((e) => e.kind === "llm-exchange" && e.purpose === "think")
  lx.forEach((x, i) => {
    const offered = ((x.toolSchemaNames ?? []) as string[]).filter((n) => n !== "final-answer")
    if (offered.length === 0 || i === lx.length - 1) return
    a.offeredTurns++
    if ((((x.response ?? {}) as { toolCalls?: unknown[] }).toolCalls?.length ?? 0) === 0) a.noCallTurns++
  })
  return a
}

if (import.meta.main) {
  const files = process.argv.slice(2).filter((f) => !f.startsWith("--"))
  const perCell = process.argv.includes("--cells")
  for (const file of files) {
    const res = JSON.parse(readFileSync(file, "utf8")) as { gitSha: string; seedBase?: number; cells: Cell[] }
    const tot = { runs: 0, withForce: 0, forced: 0, called: 0, answered: 0, noCall: 0, callOk: 0, noCallTurns: 0, offeredTurns: 0 }
    const modes = new Map<string, number>()
    const seeds = new Set<number | undefined>()
    for (const c of res.cells) {
      const a = cellAct(c.traceFile)
      tot.runs++; seeds.add(c.seed)
      modes.set(a.mode, (modes.get(a.mode) ?? 0) + 1)
      if (a.forced > 0) tot.withForce++
      tot.forced += a.forced; tot.called += a.called; tot.answered += a.answered; tot.noCall += a.noCall; tot.callOk += a.callOk
      tot.noCallTurns += a.noCallTurns; tot.offeredTurns += a.offeredTurns
      if (perCell && a.forced > 0) console.log(`  ${c.cellId} forced=${a.forced} called=${a.called} ok=${a.callOk} answered=${a.answered} noCall=${a.noCall}`)
    }
    console.log(`${file.split("/").pop()} sha=${res.gitSha.slice(0, 9)} seedBase=${res.seedBase} seeds=${[...seeds].sort().join(",")} modes=${JSON.stringify(Object.fromEntries(modes))} ${JSON.stringify(tot)}`)
  }
}
