// Activation inventory for the guard fork ablation (2026-12-02).
// For each corpus cell and each mechanism, the first event where the mechanism
// acted and the fork point (model calls before it). Writes a manifest the
// driver (run-forks.ts) consumes.
//   bun run inventory.ts > ../manifest.json
import { existsSync, readFileSync } from "node:fs"
import { eventActivityKeys, loadTrace } from "../../../../../packages/trace/src/index.ts"
import { GUARD_IDS } from "../../../../../packages/reasoning/src/harness-config.ts"
import { forkPointOf, recordedCalls } from "../../../../../packages/benchmarks/src/fork/prefix-replay-llm.ts"

const ROOT = new URL("../../../../../", import.meta.url).pathname
const W = "wiki/Research/Harness-Reports"

/** Corpora, nearest to HEAD first; `sha` is the recording's results-file gitSha. */
export const CORPORA = [
  { id: "finished-work", results: `${W}/2026-12-02-h3-finished-work/results.json` },
  { id: "release-head", results: `${W}/2026-12-02-h3-release-head/results-main.json` },
  { id: "release-head-14b", results: `${W}/2026-12-02-h3-release-head/results-qwen3-14b.json` },
  { id: "aoa-off-cogito", results: "wiki/Research/Ablations/2026-12-02-act-or-answer-retry-seeded/results/off-cogito-8b.json" },
  { id: "aoa-off-gemma", results: "wiki/Research/Ablations/2026-12-02-act-or-answer-retry-seeded/results/off-gemma4-e4b.json" },
  { id: "aoa-off-14b", results: "wiki/Research/Ablations/2026-12-02-act-or-answer-retry-seeded/results/off-qwen3-14b.json" },
] as const

/** Mechanism -> (activity-key predicate, fork toggle). */
export const MECHANISMS: Readonly<Record<string, { readonly match: (k: string) => boolean; readonly toggle: string }>> = {
  ...Object.fromEntries(
    GUARD_IDS.map((id) => [id, { match: (k: string) => k.startsWith(`guard:${id}:`) && !k.includes(":pass@") && !k.includes(":recovered@"), toggle: `guard:${id}` }]),
  ),
  stall_deliverable: { match: (k) => k.startsWith("guard:stall_deliverable:"), toggle: "stall-off" },
  tool_failure_redirect: { match: (k) => k.startsWith("decision:tool-failure-redirect"), toggle: "controller:toolFailureRedirect" },
  ri_early_stop: { match: (k) => k.startsWith("decision:early-stop"), toggle: "controller:earlyStop" },
  strategy_switch: { match: (k) => k.startsWith("strategy-switch:") || k.startsWith("decision:switch-strategy"), toggle: "controller:strategySwitch" },
}

interface Cell { cellId: string; tier: string; taskId: string; traceFile?: string; solved: boolean; accuracy: number | null; status: string; inconclusive?: boolean; durationMs?: number }

const out: unknown[] = []
const skipped: Record<string, number> = {}
for (const c of CORPORA) {
  const d = JSON.parse(readFileSync(ROOT + c.results, "utf8")) as { gitSha: string; cells: Cell[] }
  for (const cell of d.cells) {
    const skip = (why: string) => void (skipped[why] = (skipped[why] ?? 0) + 1)
    if (!cell.traceFile || !existsSync(ROOT + cell.traceFile)) { skip("no-trace"); continue }
    if (cell.taskId === "rw-9") { skip("rw-9-random-port"); continue }
    if (cell.inconclusive || cell.status === "timeout") { skip("timeout-or-inconclusive"); continue }
    const t = await loadTrace(ROOT + cell.traceFile)
    const calls = recordedCalls(t.events).length
    for (const [mech, m] of Object.entries(MECHANISMS)) {
      const forkAt = forkPointOf(t.events, (e) => eventActivityKeys(e).some(m.match))
      if (forkAt === null) continue
      const key = t.events.flatMap((e) => eventActivityKeys(e)).find(m.match)
      out.push({ corpus: c.id, results: c.results, sha: d.gitSha, cellId: cell.cellId, tier: cell.tier, task: cell.taskId, mech, toggle: m.toggle, key, forkAt, calls, solved: cell.solved, accuracy: cell.accuracy })
    }
  }
}
console.log(JSON.stringify({ skipped, activations: out }, null, 1))
