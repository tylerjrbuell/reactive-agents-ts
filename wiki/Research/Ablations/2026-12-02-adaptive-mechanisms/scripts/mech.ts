// Instrument check + activation counts + seed-paired read for the adaptive-mechanisms A/B.
// Zero tokens: reads each cell's trace.
//   bun mech.ts <results dir> [--cells]
// Per results file (<arm>-<tier>.json): the run-started record of the four switches
// (config.mechanisms.{actOrAnswer, finalTurnThinking, inputPrefetch, recallFromStart}),
// seeds, and per mechanism the runs with >= 1 guard-fired event and the event count:
//   aoa      guard "act-or-answer" (any outcome; its activity key exists only on outcome redirect)
//   stand    guard "act-or-answer-stand-down" (a stand-down, not an activation)
//   ftt      guard "final_turn_thinking"
//   prefetch guard "input-prefetch"
//   recall   guard "recall-from-start"
// Then, per tier and on-arm, a seed-paired read against off-<tier>.json: pairs, seed
// mismatches, solved flips, accuracy delta, model calls / model wall / billed tokens,
// and the first model call (iteration) where each pair differs:
//   same      every request and response identical (after normalising timestamps)
//   resp@i    identical request i, different response: decode noise, not the harness
//   req@i     different request i: the harness sent something else
// "Quiet" pairs are those whose on cell recorded no event of the arm's mechanism(s);
// a quiet pair that differs at a request is a candidate leak, a quiet pair that
// differs first at a response is decode noise. --cells lists every pair.
import { readFileSync, existsSync, readdirSync } from "node:fs"
import { join } from "node:path"

type Ev = Record<string, unknown> & { kind: string; seq: number }
type Cell = { cellId: string; taskId: string; tier: string; run: number; seed?: number; accuracy: number | null; solved: boolean; status: string; tokens: number; billedTokens: number | null; durationMs: number; modelCalls?: number | null; modelWallMs?: number | null; causeLabel: string; terminatedBy: string | null; traceFile: string | null }

const ROOT = new URL("../../../../../", import.meta.url).pathname
const abs = (p: string): string => (p.startsWith("/") ? p : ROOT + p)
const GUARDS = { aoa: "act-or-answer", stand: "act-or-answer-stand-down", ftt: "final_turn_thinking", prefetch: "input-prefetch", recall: "recall-from-start" } as const
type G = keyof typeof GUARDS
/** The mechanisms each arm switches on. */
const ARM_MECHS: Record<string, readonly G[]> = { aoa: ["aoa"], ftt: ["ftt"], prefetch: ["prefetch"], recall: ["recall"], bundle: ["aoa", "ftt", "prefetch", "recall"] }

// Timestamps differ per run by construction; normalise them away (as the 2026-12-02 act-or-answer diverge.ts did).
const norm = (s: string): string => s.replace(/\/tmp\/[^"\s]*/g, "<tmp>").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<ts>")

export interface Facts { mode: string; counts: Record<G, number>; aoaOutcomes: string[]; reqs: string[]; ress: string[] }

export function facts(traceFile: string | null): Facts {
  const counts = { aoa: 0, stand: 0, ftt: 0, prefetch: 0, recall: 0 }
  const f: Facts = { mode: "no-trace", counts, aoaOutcomes: [], reqs: [], ress: [] }
  if (!traceFile || !existsSync(abs(traceFile))) return f
  const evs = readFileSync(abs(traceFile), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Ev).sort((x, y) => x.seq - y.seq)
  const rs = evs.find((e) => e.kind === "run-started") as { config?: { mechanisms?: Record<string, unknown> } } | undefined
  const m = rs?.config?.mechanisms ?? {}
  f.mode = `aoa=${String(m.actOrAnswer)} ftt=${String(m.finalTurnThinking)} pf=${String(m.inputPrefetch)} rc=${String(m.recallFromStart)}`
  for (const e of evs) {
    if (e.kind === "guard-fired") {
      for (const [k, g] of Object.entries(GUARDS)) if (e.guard === g) counts[k as G]++
      if (e.guard === GUARDS.aoa) f.aoaOutcomes.push(String((e.metadata as { result?: string } | undefined)?.result ?? e.outcome))
    }
    if (e.kind === "llm-exchange") {
      const { durationMs: _d, usage: _u, ...res } = (e.response ?? {}) as Record<string, unknown>
      f.reqs.push(norm(JSON.stringify([e.systemPrompt, e.messages, e.toolSchemaNames, e.temperature, e.maxTokens])))
      f.ress.push(norm(JSON.stringify(res)))
    }
  }
  return f
}

/** First divergence of two runs' model-call sequences. */
export function firstDiff(a: Facts, b: Facts): string {
  const n = Math.max(a.reqs.length, b.reqs.length)
  for (let i = 0; i < n; i++) {
    if (a.reqs[i] !== b.reqs[i]) return a.reqs[i] === undefined || b.reqs[i] === undefined ? `len@${i}` : `req@${i}`
    if (a.ress[i] !== b.ress[i]) return `resp@${i}`
  }
  return a.reqs.length === 0 ? "no-trace" : "same"
}

const load = (p: string): Cell[] => (JSON.parse(readFileSync(p, "utf8")) as { cells: Cell[] }).cells

if (import.meta.main) {
  const dir = process.argv[2]!
  const perCell = process.argv.includes("--cells")
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort()
  const factsBy = new Map<string, Facts>()
  const F = (c: Cell): Facts => { const k = c.traceFile ?? c.cellId; if (!factsBy.has(k)) factsBy.set(k, facts(c.traceFile)); return factsBy.get(k)! }
  console.log("== instrument + activations (runs with >= 1 event / events) ==")
  for (const file of files) {
    const cells = load(join(dir, file))
    const modes = new Map<string, number>(); const seeds = new Set<number | undefined>()
    const runs = { aoa: 0, stand: 0, ftt: 0, prefetch: 0, recall: 0 }; const ev = { aoa: 0, stand: 0, ftt: 0, prefetch: 0, recall: 0 }
    const outcomes = new Map<string, number>(); const byTask = new Map<string, string[]>()
    for (const c of cells) {
      const f = F(c); seeds.add(c.seed); modes.set(f.mode, (modes.get(f.mode) ?? 0) + 1)
      for (const g of Object.keys(GUARDS) as G[]) { if (f.counts[g] > 0) { runs[g]++; byTask.set(g, [...(byTask.get(g) ?? []), c.taskId]) } ev[g] += f.counts[g] }
      for (const o of f.aoaOutcomes) outcomes.set(o, (outcomes.get(o) ?? 0) + 1)
    }
    const act = (Object.keys(GUARDS) as G[]).map((g) => `${g} ${runs[g]}/${ev[g]}`).join(" | ")
    console.log(`${file}: n=${cells.length} seeds=${[...seeds].sort().join(",")} modes=${JSON.stringify(Object.fromEntries(modes))}\n   ${act}${outcomes.size ? ` | aoa results ${JSON.stringify(Object.fromEntries(outcomes))}` : ""}`)
    for (const [g, ts] of byTask) {
      const cnt = new Map<string, number>(); for (const t of ts) cnt.set(t, (cnt.get(t) ?? 0) + 1)
      console.log(`     ${g} tasks: ${[...cnt].map(([t, n]) => `${t}×${n}`).join(" ")}`)
    }
  }
  console.log("\n== seed-paired read vs off ==")
  for (const file of files.filter((f) => !f.startsWith("off-"))) {
    const arm = file.split("-")[0]!
    const mechs = ARM_MECHS[arm] ?? []
    const slug = file.slice(arm.length + 1).replace(/\.json$/, "")
    const offPath = join(dir, `off-${slug}.json`)
    if (!existsSync(offPath)) { console.log(`${file}: no off arm`); continue }
    const off = load(offPath), on = load(join(dir, file))
    const onBy = new Map(on.map((c) => [`${c.taskId}|${c.run}`, c]))
    let pairs = 0, seedBad = 0, gained = 0, lost = 0, dAcc = 0
    const div = { quiet: new Map<string, number>(), active: new Map<string, number>() }
    let quietOutcomeFlip = 0, quietReqOutcomeFlip = 0, quietRespOutcomeFlip = 0, quietPairs = 0
    const sum = { offCalls: 0, onCalls: 0, offWall: 0, onWall: 0, offTok: 0, onTok: 0, offSolved: 0, onSolved: 0 }
    const rows: string[] = []
    for (const a of off) {
      const z = onBy.get(`${a.taskId}|${a.run}`); if (!z) continue
      pairs++; if (a.seed !== z.seed) seedBad++
      const fa = F(a), fz = F(z)
      const quiet = mechs.every((g) => fz.counts[g] === 0)
      const d = firstDiff(fa, fz)
      const kind = d.replace(/@\d+$/, "")
      const bucket = quiet ? div.quiet : div.active
      bucket.set(kind, (bucket.get(kind) ?? 0) + 1)
      const flip = a.solved !== z.solved || a.accuracy !== z.accuracy
      if (quiet) { quietPairs++; if (flip) { quietOutcomeFlip++; if (kind === "resp") quietRespOutcomeFlip++; else quietReqOutcomeFlip++ } }
      dAcc += (z.accuracy ?? 0) - (a.accuracy ?? 0)
      if (a.solved && !z.solved) lost++; if (!a.solved && z.solved) gained++
      sum.offCalls += a.modelCalls ?? 0; sum.onCalls += z.modelCalls ?? 0; sum.offWall += a.modelWallMs ?? 0; sum.onWall += z.modelWallMs ?? 0
      sum.offTok += a.billedTokens ?? a.tokens; sum.onTok += z.billedTokens ?? z.tokens; sum.offSolved += a.solved ? 1 : 0; sum.onSolved += z.solved ? 1 : 0
      const line = `   ${a.taskId} r${a.run} s${a.seed}: off ${a.solved ? "S" : "-"} ${a.accuracy?.toFixed(2)} ${a.causeLabel} ${a.modelCalls}c ${((a.modelWallMs ?? 0) / 1000).toFixed(0)}s | on ${z.solved ? "S" : "-"} ${z.accuracy?.toFixed(2)} ${z.causeLabel} ${z.modelCalls}c ${((z.modelWallMs ?? 0) / 1000).toFixed(0)}s | ${quiet ? "quiet" : "ACT"} ${d} ${JSON.stringify(fz.counts)}`
      if (flip || perCell) rows.push(line)
    }
    const per = (x: number, s: number): string => (s > 0 ? (x / s).toFixed(1) : "n/a")
    console.log(`${file}: pairs ${pairs} seedMismatch ${seedBad} solved ${sum.offSolved}->${sum.onSolved} (+${gained}/-${lost}) meanAccDelta ${(100 * dAcc / Math.max(pairs, 1)).toFixed(1)}pp`)
    console.log(`   calls ${sum.offCalls}->${sum.onCalls} (per solved ${per(sum.offCalls, sum.offSolved)}->${per(sum.onCalls, sum.onSolved)}) | modelWall ${(sum.offWall / 1000).toFixed(0)}s->${(sum.onWall / 1000).toFixed(0)}s (per solved ${per(sum.offWall / 1000, sum.offSolved)}->${per(sum.onWall / 1000, sum.onSolved)}) | billed ${sum.offTok}->${sum.onTok}`)
    console.log(`   divergence active ${JSON.stringify(Object.fromEntries(div.active))} quiet ${JSON.stringify(Object.fromEntries(div.quiet))} | quiet outcome flips ${quietOutcomeFlip}/${quietPairs} (first diff at a response ${quietRespOutcomeFlip}, at a request ${quietReqOutcomeFlip})`)
    for (const r of rows) console.log(r)
  }
}
