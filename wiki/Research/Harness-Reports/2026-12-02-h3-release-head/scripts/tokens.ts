// Billed tokens per solved task, from verdict.ts --json (which recovers timed-out
// cells' tokens from their traces). Cells with no token figure (ab-trap-4 makes
// no model call) are excluded from the total, as verdict.ts does.
//
//   bun .../scripts/tokens.ts <verdict.json> [...]
import { readFileSync } from "node:fs"

interface Arm { readonly n: number; readonly solved: number; readonly meanBilledTokens: number; readonly tokenUnknown: number }
for (const p of process.argv.slice(2)) {
  const v = JSON.parse(readFileSync(p, "utf8")) as { before: Arm; after: Arm; tokenDeltaPct: number }
  const per = (a: Arm): number => Math.round((a.meanBilledTokens * (a.n - a.tokenUnknown)) / a.solved)
  const b = per(v.before), a = per(v.after)
  console.log(`${p.split("/").pop()}: per solved ${b} -> ${a} (${(((a - b) / b) * 100).toFixed(1)}%); mean billed per measured cell ${Math.round(v.before.meanBilledTokens)} -> ${Math.round(v.after.meanBilledTokens)} (${v.tokenDeltaPct.toFixed(1)}%); solved ${v.before.solved} -> ${v.after.solved}`)
}
