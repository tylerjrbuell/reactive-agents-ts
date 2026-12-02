// For each fork record whose requests diverged from the original run, print what
// differs at the first divergent call: system prompt, tool names, or which
// message (role, a short window around the first differing character).
//
//   bun run <this> <forks.json> [cellId-fragment]
import { readFileSync } from "node:fs"
import { loadTrace, type TraceEvent } from "@reactive-agents/trace"

interface Fork { cellId: string; originalTrace: string; fork: { traceFile: string | null }; firstDivergence: number | null; prefixDivergedAt: number | null; arm: string }
type Ex = Extract<TraceEvent, { kind: "llm-exchange" }>
const calls = (evs: readonly TraceEvent[]): Ex[] => evs.filter((e): e is Ex => e.kind === "llm-exchange" && e.requestKind !== "completeStructured")
const window = (a: string, b: string): string => {
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  const s = Math.max(0, i - 60)
  return `@${i}\n      orig: ${JSON.stringify(a.slice(s, i + 100))}\n      fork: ${JSON.stringify(b.slice(s, i + 100))}`
}

const [file, frag] = process.argv.slice(2)
const forks = (JSON.parse(readFileSync(file!, "utf8")) as { forks: Fork[] }).forks
for (const f of forks) {
  if (f.firstDivergence === null || !f.fork.traceFile || (frag && !f.cellId.includes(frag))) continue
  const o = calls((await loadTrace(f.originalTrace)).events)
  const k = calls((await loadTrace(f.fork.traceFile)).events)
  const i = f.firstDivergence
  console.log(`\n${f.cellId} (${f.arm}) first divergence at call ${i} (prefixDivergedAt ${f.prefixDivergedAt}); calls orig ${o.length} fork ${k.length}`)
  const a = o[i], b = k[i]
  if (!a || !b) {
    console.log(`  one side has no call ${i}: the run ended ${a ? "earlier in the fork" : "later in the fork"}`)
    continue
  }
  if (a.systemPrompt !== b.systemPrompt) console.log(`  systemPrompt differs ${window(a.systemPrompt ?? "", b.systemPrompt ?? "")}`)
  if (a.toolSchemaNames.join(",") !== b.toolSchemaNames.join(",")) console.log(`  tools differ: ${a.toolSchemaNames.join(",")} vs ${b.toolSchemaNames.join(",")}`)
  if (a.messages.length !== b.messages.length) console.log(`  message count ${a.messages.length} vs ${b.messages.length}`)
  for (let m = 0; m < Math.min(a.messages.length, b.messages.length); m++) {
    if (a.messages[m]!.content !== b.messages[m]!.content || a.messages[m]!.role !== b.messages[m]!.role)
      console.log(`  message ${m} (${a.messages[m]!.role}/${b.messages[m]!.role}) differs ${window(a.messages[m]!.content, b.messages[m]!.content)}`)
  }
}
