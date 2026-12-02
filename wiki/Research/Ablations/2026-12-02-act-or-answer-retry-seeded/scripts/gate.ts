// Lift gate over the seeded A/B results files (off-<tier>.json, on-<tier>.json).
// Adapts H3 results to a SessionReport (variant id = arm), then calls the library:
// evaluateLiftGate under DEFAULT_LIFT_POLICY with gateOptionsFor (Ollama tiers are
// token-free, owner ruling 2026-11-06), formatGateReceipt, and, with --ledger,
// recordGateOutcome + saveLedger with the activation count. `rax eval gate` takes
// a session report, not H3 results files, hence this adapter.
//   bun gate.ts <results dir> [--ledger <path> --activations N --weakness "..." --hypothesis "..."] [--session-out <path>]
import { readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DEFAULT_LIFT_POLICY, evaluateLiftGate, formatGateReceipt, gateOptionsFor } from "../../../../../packages/benchmarks/src/gate/index.ts"
import { loadLedger, recordGateOutcome, saveLedger } from "../../../../../packages/benchmarks/src/ledger.ts"
import type { SessionReport } from "../../../../../packages/benchmarks/src/types.ts"

type Cell = { taskId: string; tier: string; run: number; accuracy: number | null; solved: boolean; status: string; inconclusive: boolean; tokens: number; billedTokens: number | null; durationMs: number }
type Res = { gitSha: string; seedBase?: number; cells: Cell[] }

const arg = (n: string): string | undefined => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined }
const dir = process.argv[2]!
const files = readdirSync(dir).filter((f) => /^(off|on)-.*\.json$/.test(f))
const loaded = files.map((f) => ({ arm: f.split("-")[0]!, r: JSON.parse(readFileSync(join(dir, f), "utf8")) as Res }))
const shas = new Set(loaded.map((x) => x.r.gitSha))
const seeds = new Set(loaded.map((x) => x.r.seedBase))
// Files may start at different HEADs: pass.sh refuses to run unless every behavior
// package is unchanged since the pin, so differing SHAs here are behavior-equivalent.
if (seeds.size !== 1) { console.error(`seed mismatch: ${[...seeds]}`); process.exit(2) }
if (shas.size !== 1) console.warn(`files started at ${[...shas].map((s) => s.slice(0, 9)).join(", ")} (behavior packages pinned by pass.sh)`)

const groups = new Map<string, { arm: string; cells: Cell[] }>()
for (const { arm, r } of loaded) for (const c of r.cells) {
  const key = `${c.tier}\u0000${c.taskId}\u0000${arm}`
  const g = groups.get(key) ?? { arm, cells: [] }
  g.cells.push(c); groups.set(key, g)
}
const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
const taskReports = [...groups.values()].map(({ arm, cells: cs }) => {
  const measured = cs.filter((c) => !c.inconclusive && c.accuracy !== null)
  return {
    taskId: cs[0]!.taskId, modelVariantId: cs[0]!.tier, variantId: arm, variantLabel: arm,
    runs: cs.map((c) => ({
      runIndex: c.run,
      dimensions: [{ dimension: "accuracy", score: c.accuracy ?? 0, ...(c.inconclusive || c.accuracy === null ? { scoreState: "inconclusive" } : {}) }],
      tokensUsed: c.tokens, ...(c.billedTokens !== null ? { billedTokens: c.billedTokens } : {}),
      durationMs: c.durationMs, status: c.status === "pass" ? "pass" : c.status === "error" ? "error" : "fail", output: "",
    })),
    meanScores: [{ dimension: "accuracy", score: mean(measured.map((c) => c.accuracy ?? 0)) }],
    variance: 0,
    meanTokens: mean(measured.map((c) => c.tokens)),
    meanBilledTokens: mean(measured.map((c) => c.billedTokens ?? c.tokens)),
    meanCacheReadTokens: 0,
    meanDurationMs: mean(cs.map((c) => c.durationMs)),
    passRate: mean(cs.map((c) => (c.status === "pass" ? 1 : 0))),
    solveRate: mean(measured.map((c) => (c.solved ? 1 : 0))),
  }
})
const tiers = [...new Set(loaded.flatMap((x) => x.r.cells.map((c) => c.tier)))]
const models = tiers.map((id) => ({ id, provider: "ollama" }))
const report = { sessionId: "h3-ablate-act-or-answer-retry-seeded", sessionVersion: "h3-adapter", gitSha: [...shas][0], taskReports, reproducibility: {}, runs: [], models } as unknown as SessionReport
const sessionOut = arg("session-out")
if (sessionOut) writeFileSync(sessionOut, JSON.stringify(report, null, 2))

const verdict = evaluateLiftGate(report, "off", "on", DEFAULT_LIFT_POLICY, gateOptionsFor(models))
console.log(`sha ${[...shas][0]} seedBase ${[...seeds][0]} tiers ${tiers.join(",")}`)
console.log(formatGateReceipt(verdict, DEFAULT_LIFT_POLICY))
// Wall time and billed tokens per tier (efficiency; token-free tiers do not bind the gate).
for (const t of tiers) for (const arm of ["off", "on"]) {
  const cs = loaded.filter((x) => x.arm === arm).flatMap((x) => x.r.cells).filter((c) => c.tier === t)
  console.log(`  ${t} ${arm}: cells ${cs.length} solved ${cs.filter((c) => c.solved).length} meanAcc ${mean(cs.map((c) => c.accuracy ?? 0)).toFixed(3)} billed ${cs.reduce((a, c) => a + (c.billedTokens ?? c.tokens), 0)} wall ${(cs.reduce((a, c) => a + c.durationMs, 0) / 1000).toFixed(0)}s`)
}
const ledger = arg("ledger")
if (ledger) {
  const l = await loadLedger(ledger)
  const u = recordGateOutcome(l, {
    id: crypto.randomUUID(), createdAt: new Date().toISOString(),
    weakness: arg("weakness") ?? "on vs off", hypothesis: arg("hypothesis") ?? "on",
    metric: DEFAULT_LIFT_POLICY.metric, verdict, activations: Number(arg("activations")),
  })
  await saveLedger(ledger, u)
  console.log(`Recorded to improvement ledger (${u.entries.length} entries), status ${u.entries.at(-1)!.status}`)
}
