import { readFileSync } from "node:fs"
const load = (f: string) => { const m = new Map<string,string>(); for (const c of JSON.parse(readFileSync(f,"utf8")).taskReports) for (const x of c.runs) m.set(`${c.taskId}|${x.runIndex}`, String(x.output).replace(/\.bench-run-seed\d+-/g,"SEED-")); return m }
const aa1 = load("/home/tylerbuell/qa-r5b-bench-wt/out/aa/base-aa1.json"), aa2 = load("/home/tylerbuell/qa-r5b-bench-wt/out/aa/base-aa2.json")
const orig = new Map<string,string>(), fab = new Map<string,string>()
for (const c of JSON.parse(readFileSync("/home/tylerbuell/qa-r5b-bench-wt/out/main/qwen3-4b--tr-short-file.json","utf8")).taskReports.concat(JSON.parse(readFileSync("/home/tylerbuell/qa-r5b-bench-wt/out/main/qwen3-4b--tr-empty-list.json","utf8")).taskReports)) for (const x of c.runs) { const k=`${c.taskId}|${x.runIndex}`, o=String(x.output).replace(/\.bench-run-seed\d+-/g,"SEED-"); if (c.variantId==="base") orig.set(k,o); if (c.variantId==="fab") fab.set(k,o) }
const cmp = (a: Map<string,string>, b: Map<string,string>) => { let s=0; for (const [k,v] of a) if (b.get(k)===v) s++; return `${s}/${a.size}` }
console.log("aa1 vs aa2", cmp(aa1,aa2), "| aa1 vs orig base", cmp(aa1,orig), "| aa2 vs orig base", cmp(aa2,orig), "| aa1 vs fab", cmp(aa1,fab), "| aa2 vs fab", cmp(aa2,fab), "| orig base vs fab", cmp(orig,fab))
const cold = load("/home/tylerbuell/qa-r5b-bench-wt/out/aa/fab-cold.json")
console.log("fab-cold vs orig base", cmp(cold,orig), "| fab-cold vs main fab", cmp(cold,fab))
