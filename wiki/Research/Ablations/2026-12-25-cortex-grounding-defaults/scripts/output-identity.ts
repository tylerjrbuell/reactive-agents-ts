import { readdirSync, readFileSync } from "node:fs"
const dir = "/home/tylerbuell/qa-r5b-bench-wt/out/main"
const out = new Map<string, string>()
for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) for (const c of JSON.parse(readFileSync(`${dir}/${f}`, "utf8")).taskReports) for (const x of c.runs) out.set(`${c.modelVariantId}|${c.taskId}|${x.runIndex}|${c.variantId}`, String(x.output).replace(/\.bench-run-seed\d+-/g, "SEED-"))
const pairs: [string, string][] = [["fab","action"],["base","fab"],["ground","fab"],["base","ground"],["verify","all"],["base","verify"],["fab","all"]]
for (const model of ["qwen3-4b","cogito-8b"]) for (const [a,b] of pairs) {
  let same = 0, n = 0; const diffTasks = new Set<string>()
  for (const [k, v] of out) { const [m,t,r,arm] = k.split("|"); if (m !== model || arm !== a) continue; const o = out.get(`${m}|${t}|${r}|${b}`); n++; if (o === v) same++; else diffTasks.add(t!) }
  console.log(model.padEnd(10), `${a} vs ${b}`.padEnd(16), `identical output ${same}/${n}`, [...diffTasks].join(","))
}
