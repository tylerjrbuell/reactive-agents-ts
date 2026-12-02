// Seed-paired read of the A/B: pairs off/on cells by (tier, task, run) and checks
// the seeds agree. A pair differs only where the mechanism changed a request
// (A/A check: seeded runs are 12/12 identical). Prints per tier: pairs, discordant
// pairs (solved flips or accuracy change), McNemar b/c on solved, mean accuracy
// delta, and per discordant pair the forced-request counts and end facts.
//   bun pairs.ts <results dir> [tier]
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { cellAct } from "./act.ts"
import { mcnemarExactP } from "../../../../../packages/benchmarks/src/gate/index.ts"

type Cell = { cellId: string; taskId: string; tier: string; run: number; seed?: number; accuracy: number | null; solved: boolean; status: string; tokens: number; billedTokens: number | null; durationMs: number; iterations: number | null; terminatedBy: string | null; causeLabel: string; traceFile: string | null }
const dir = process.argv[2]!
const only = process.argv[3]
const slugs = only ? [only.replace(":", "-")] : ["cogito-8b", "gemma4-e4b", "qwen3-14b"]
for (const slug of slugs) {
  let off: Cell[], on: Cell[]
  try {
    off = (JSON.parse(readFileSync(join(dir, `off-${slug}.json`), "utf8")) as { cells: Cell[] }).cells
    on = (JSON.parse(readFileSync(join(dir, `on-${slug}.json`), "utf8")) as { cells: Cell[] }).cells
  } catch { console.log(`${slug}: missing arm`); continue }
  const key = (c: Cell): string => `${c.taskId}|${c.run}`
  const onBy = new Map(on.map((c) => [key(c), c]))
  let pairs = 0, b = 0, c2 = 0, dAcc = 0, identical = 0, seedBad = 0
  const rows: string[] = []
  for (const a of off) {
    const z = onBy.get(key(a))
    if (!z) continue
    pairs++
    if (a.seed !== z.seed) seedBad++
    dAcc += (z.accuracy ?? 0) - (a.accuracy ?? 0)
    if (a.solved && !z.solved) b++
    if (!a.solved && z.solved) c2++
    const act = cellAct(z.traceFile)
    const same = a.solved === z.solved && a.accuracy === z.accuracy && (a.billedTokens ?? a.tokens) === (z.billedTokens ?? z.tokens)
    if (same) identical++
    if (a.solved !== z.solved || a.accuracy !== z.accuracy)
      rows.push(`  ${a.taskId} r${a.run} seed ${a.seed}: off ${a.solved ? "S" : "-"} ${a.accuracy?.toFixed(2)} ${a.causeLabel}/${a.terminatedBy} ${a.billedTokens ?? a.tokens}tok ${(a.durationMs / 1000).toFixed(0)}s | on ${z.solved ? "S" : "-"} ${z.accuracy?.toFixed(2)} ${z.causeLabel}/${z.terminatedBy} ${z.billedTokens ?? z.tokens}tok ${(z.durationMs / 1000).toFixed(0)}s | forced ${act.forced} (called ${act.called}, ok ${act.callOk}, answered ${act.answered}, noCall ${act.noCall})`)
    else if (!same) rows.push(`  (same outcome, different run) ${a.taskId} r${a.run}: tok ${a.billedTokens ?? a.tokens} vs ${z.billedTokens ?? z.tokens}, forced ${act.forced}`)
  }
  const p = mcnemarExactP(b, c2)
  console.log(`${slug}: pairs ${pairs} (seed mismatches ${seedBad}), identical ${identical}, solved on>off ${c2} off>on ${b} (McNemar p=${typeof p === "number" ? p.toFixed(3) : JSON.stringify(p)}), mean acc delta ${(100 * dAcc / Math.max(pairs, 1)).toFixed(1)}pp`)
  for (const r of rows) console.log(r)
}
