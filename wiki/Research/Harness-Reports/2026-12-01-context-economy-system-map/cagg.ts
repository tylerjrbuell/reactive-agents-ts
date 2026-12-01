import { readFileSync } from "node:fs";
const rows = readFileSync(`${import.meta.dir}/corpus-rows.jsonl`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const purposes: Record<string, number> = {};
for (const r of rows) purposes[r.purpose] = (purposes[r.purpose] ?? 0) + 1;
console.log("purposes", purposes);
const tokSum: Record<string, number> = {};
for (const r of rows) tokSum[r.purpose] = (tokSum[r.purpose] ?? 0) + r.tokensIn;
console.log("tokensIn by purpose", tokSum);

const cpt = (r: any) => (r.provider === "ollama" ? 3.4 : 4.0);
const think = rows.filter((r) => r.purpose === "think" && r.tokensIn > 0);
const files = new Set(rows.map((r) => r.file));
console.log("runs", files.size, "think exchanges with tokensIn", think.length);

function comp(r: any) {
  const t = (c: number) => c / cpt(r);
  const c = r.cat;
  const o: Record<string, number> = {
    "sys env+persona": t(r.sys.env + r.sys.persona),
    "sys goal": t(r.sys.goal),
    "sys skills": t(r.sys.skills),
    "sys tool index": t(r.sys.index),
    "task": t(c.task),
    "assistant": t(c.assistant),
    "tool results": t(c.result),
    "  of which preview+ref": t(c.preview),
    "duplicate replays": t(c.replay),
    "guard refusals": t(c.refusal),
    "compaction stubs": t(c.stub),
    "outstanding frame": t(c.outstanding),
    "guidance": t(c.guidance),
    "other harness user msgs": t(c.harnessUser),
  };
  const textTok = Object.entries(o).filter(([k]) => !k.startsWith("  ")).reduce((a, [, v]) => a + v, 0);
  o["schemas (residual)"] = r.nTools > 0 ? Math.max(0, r.tokensIn - textTok) : 0;
  o["residual (no-tool turns)"] = r.nTools > 0 ? 0 : r.tokensIn - textTok;
  return o;
}
const groupKey = (r: any) => `${r.tier || "?"}/${r.provider || "?"}`;
const groups = new Map<string, any[]>();
for (const r of think) (groups.get(groupKey(r)) ?? groups.set(groupKey(r), []).get(groupKey(r))!).push(r);
const keys = [...groups.keys()].filter((k) => groups.get(k)!.length >= 50).sort();
const cats = Object.keys(comp(think[0]));
console.log("\nSHARE OF INPUT TOKENS (think turns), by tier/provider; n turns, runs, mean in/turn");
console.log(["category", ...keys].join(" | "));
const agg: Record<string, Record<string, number>> = {};
for (const k of keys) { const g = groups.get(k)!; const a: Record<string, number> = {}; let tin = 0; for (const r of g) { tin += r.tokensIn; const c = comp(r); for (const x of cats) a[x] = (a[x] ?? 0) + c[x]!; } for (const x of cats) a[x] = (100 * a[x]!) / tin; a.tin = tin / g.length; a.n = g.length; a.runs = new Set(g.map((r) => r.file)).size; a.tools = g.reduce((s, r) => s + r.nTools, 0) / g.length; agg[k] = a; }
for (const x of [...cats]) console.log([x, ...keys.map((k) => agg[k]![x]!.toFixed(1) + "%")].join(" | "));
for (const x of ["tin", "n", "runs", "tools"]) console.log([x, ...keys.map((k) => agg[k]![x]!.toFixed(0))].join(" | "));

console.log("\nALL THINK TURNS pooled");
{ let tin = 0; const a: Record<string, number> = {}; for (const r of think) { tin += r.tokensIn; const c = comp(r); for (const x of cats) a[x] = (a[x] ?? 0) + c[x]!; } for (const x of cats) console.log(x, (100 * a[x]! / tin).toFixed(1) + "%", Math.round(a[x]!)); console.log("total", tin); }

console.log("\nBY TURN BUCKET (pooled): mean in/turn, schema%, results%, replays+refusals%, stubs%, harness%");
const bucket = (t: number) => (t === 0 ? "t0" : t <= 2 ? "t1-2" : t <= 5 ? "t3-5" : t <= 10 ? "t6-10" : "t11+");
const bk = new Map<string, any[]>();
for (const r of think) (bk.get(bucket(r.turn)) ?? bk.set(bucket(r.turn), []).get(bucket(r.turn))!).push(r);
for (const b of ["t0", "t1-2", "t3-5", "t6-10", "t11+"]) {
  const g = bk.get(b) ?? []; if (!g.length) continue;
  let tin = 0, sch = 0, res = 0, rep = 0, stub = 0, har = 0, idx = 0;
  for (const r of g) { const c = comp(r); tin += r.tokensIn; sch += c["schemas (residual)"]!; res += c["tool results"]!; rep += c["duplicate replays"]! + c["guard refusals"]!; stub += c["compaction stubs"]!; har += c["outstanding frame"]! + c["guidance"]! + c["other harness user msgs"]!; idx += c["sys tool index"]!; }
  console.log(b, `n ${g.length} in/turn ${(tin / g.length).toFixed(0)} schema ${(100 * sch / tin).toFixed(1)}% results ${(100 * res / tin).toFixed(1)}% replay+refusal ${(100 * rep / tin).toFixed(2)}% stubs ${(100 * stub / tin).toFixed(2)}% harness ${(100 * har / tin).toFixed(1)}% index ${(100 * idx / tin).toFixed(1)}%`);
}

console.log("\nREPLAYS / STUBS / UNUSED RESULTS");
let repTok = 0, refTok = 0, stubTok = 0, repRuns = new Set<string>(), stubRuns = new Set<string>(), factChars = 0, unused = 0, resChars = 0;
for (const r of think) { repTok += r.cat.replay / cpt(r); refTok += r.cat.refusal / cpt(r); stubTok += r.cat.stub / cpt(r); if (r.cat.replay) repRuns.add(r.file); if (r.cat.stub) stubRuns.add(r.file); factChars += r.factChars; unused += r.unusedChars; resChars += r.cat.result; }
console.log(`replay tokens shipped (cumulative over turns) ${repTok.toFixed(0)} in ${repRuns.size} runs; refusal tokens ${refTok.toFixed(0)}; stub tokens ${stubTok.toFixed(0)} in ${stubRuns.size} runs`);
console.log(`tool-result chars shipped ${resChars}; with extractable facts ${factChars}; of those, never used later ${unused} (${(100 * unused / factChars).toFixed(1)}%)`);

console.log("\nPER-RUN: total in tokens, runs by status; status vs mean in/turn and mean turns");
const byRun = new Map<string, any[]>();
for (const r of think) (byRun.get(r.file) ?? byRun.set(r.file, []).get(r.file)!).push(r);
const st = new Map<string, { runs: number; turns: number; tin: number }>();
for (const [, g] of byRun) { const s = g[0].status || "none"; const o = st.get(s) ?? { runs: 0, turns: 0, tin: 0 }; o.runs++; o.turns += g.length; o.tin += g.reduce((a: number, r: any) => a + r.tokensIn, 0); st.set(s, o); }
for (const [s, o] of st) console.log(s, `runs ${o.runs} turns/run ${(o.turns / o.runs).toFixed(1)} in/turn ${(o.tin / o.turns).toFixed(0)} in/run ${(o.tin / o.runs).toFixed(0)}`);
// turn-count multiplier: share of run tokens from turns after t0 that re-send t0's fixed mass
let fixedResend = 0, totalTin = 0;
for (const [, g] of byRun) { const t0 = g.find((r: any) => r.turn === 0) ?? g[0]; const c0 = comp(t0); const fixed = c0["schemas (residual)"]! + c0["sys env+persona"]! + c0["sys goal"]! + c0["sys skills"]! + c0["sys tool index"]! + c0["task"]!; fixedResend += fixed * (g.length - 1); totalTin += g.reduce((a: number, r: any) => a + r.tokensIn, 0); }
console.log(`turn-1 fixed mass (schemas+system+task) re-sent on later turns: ${(100 * fixedResend / totalTin).toFixed(1)}% of all think input tokens`);
