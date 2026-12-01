// Aggregate rows.jsonl: fit chars->tokens per model, decompose tokensIn by category.
import { readFileSync } from "node:fs";
const rows = readFileSync(`${import.meta.dir}/rows.jsonl`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

function ols(X: number[][], y: number[]): number[] {
  const k = X[0]!.length;
  const XtX = Array.from({ length: k }, () => Array(k).fill(0));
  const Xty = Array(k).fill(0);
  X.forEach((x, i) => { for (let a = 0; a < k; a++) { Xty[a] += x[a]! * y[i]!; for (let b = 0; b < k; b++) XtX[a][b] += x[a]! * x[b]!; } });
  // Gaussian elimination
  const M = XtX.map((r, i) => [...r, Xty[i]]);
  for (let i = 0; i < k; i++) {
    let p = i; for (let j = i + 1; j < k; j++) if (Math.abs(M[j][i]) > Math.abs(M[p][i])) p = j;
    [M[i], M[p]] = [M[p], M[i]];
    for (let j = 0; j < k; j++) if (j !== i) { const f = M[j][i] / M[i][i]; for (let c = i; c <= k; c++) M[j][c] -= f * M[i][c]; }
  }
  return M.map((r, i) => r[k] / r[i]);
}

const textChars = (r: any) => r.sysLen + r.msgLen;
const fits: Record<string, { a: number; b: number; c: number; r2: number; n: number }> = {};
for (const model of [...new Set(rows.map((r) => r.model))]) {
  const rs = rows.filter((r) => r.model === model && r.tokensIn > 0);
  const X = rs.map((r) => [textChars(r), r.schemaChars, 1]);
  const y = rs.map((r) => r.tokensIn);
  const [a, b, c] = ols(X, y);
  const mean = y.reduce((s, v) => s + v, 0) / y.length;
  let ssr = 0, sst = 0;
  rs.forEach((r, i) => { const p = a! * X[i]![0]! + b! * X[i]![1]! + c!; ssr += (y[i]! - p) ** 2; sst += (y[i]! - mean) ** 2; });
  fits[model] = { a: a!, b: b!, c: c!, r2: 1 - ssr / sst, n: rs.length };
}
console.log("FITS (tokens = a*textChars + b*schemaChars + c)");
for (const [m, f] of Object.entries(fits)) console.log(m, `chars/tok text=${(1 / f.a).toFixed(2)} schema=${(1 / f.b).toFixed(2)} c=${f.c.toFixed(0)} r2=${f.r2.toFixed(4)} n=${f.n}`);

type Comp = Record<string, number>;
// Text chars/token: qwen3:4b from the zero-intercept fit (3.44; C9 measured 3.32 on prose);
// gpt-4o-mini: 4.0 (estimate; o200k English prose). Schema tokens = tokensIn - text tokens (residual),
// split used/unused in proportion to rebuilt wire chars.
const TEXT_CPT: Record<string, number> = { "qwen3:4b": 3.44, "gpt-4o-mini": 4.0 };
function decompose(r: any): Comp {
  const t = (ch: number) => ch / TEXT_CPT[r.model]!;
  const c = r.cat;
  const comp: Comp = {
    "sys: env+persona": t(r.sys.env + r.sys.persona),
    "sys: goal": t(r.sys.goal),
    "sys: tool index": t(r.sys.index),
    "msg: task": t(c.task),
    "msg: assistant": t(c.assistant),
    "msg: tool results (first call)": t(c.result - c.resultDup),
    "msg: tool results (repeat call)": t(c.resultDup),
    "msg: outstanding frame": t(c.outstanding),
    "msg: guidance": t(c.guidance),
    "msg: other harness": t(c.harnessOther),
  };
  const text = Object.values(comp).reduce((a, b) => a + b, 0);
  const schemaTok = r.schemaChars > 0 ? Math.max(0, r.tokensIn - text) : 0;
  const unusedFrac = r.schemaChars > 0 ? r.schemaUnused / r.schemaChars : 0;
  return {
    "schema: tools called in run": schemaTok * (1 - unusedFrac),
    "schema: tools never called": schemaTok * unusedFrac,
    ...comp,
    "fixed+residual": r.schemaChars > 0 ? 0 : r.tokensIn - text,
  };
}

const key = (r: any) => `${r.model}|${r.arm}`;
const groups = new Map<string, any[]>();
for (const r of rows) { if (!r.tokensIn) continue; const k = key(r); (groups.get(k) ?? groups.set(k, []).get(k)!).push(r); }
const cats = Object.keys(decompose(rows[0]));
const nRuns = (rs: any[]) => new Set(rs.map((r) => `${r.task}#${r.rep}`)).size;

console.log("\nPER-RUN MEAN INPUT TOKENS BY CATEGORY (all exchanges incl. synthesize)");
const table: Record<string, Comp> = {};
for (const [k, rs] of groups) {
  const tot: Comp = {}; for (const c of cats) tot[c] = 0;
  let synth = 0, tin = 0;
  for (const r of rs) {
    const d = decompose(r);
    tin += r.tokensIn;
    if (r.purpose !== "think") { synth += r.tokensIn; continue; }
    for (const c of cats) tot[c] += d[c]!;
  }
  tot["synthesis call (whole)"] = synth;
  const n = nRuns(rs);
  for (const c of Object.keys(tot)) tot[c] /= n;
  tot["TOTAL in/run"] = tin / n;
  tot["think turns/run"] = rs.filter((r) => r.purpose === "think").length / n;
  table[k] = tot;
}
const ks = [...groups.keys()].sort();
console.log(["category", ...ks].join(" | "));
for (const c of [...cats, "synthesis call (whole)", "TOTAL in/run", "think turns/run"]) {
  console.log([c, ...ks.map((k) => table[k]![c]!.toFixed(c.includes("turns") ? 2 : 0))].join(" | "));
}
console.log("\nDELTA on-off per run, by model");
for (const m of Object.keys(fits)) {
  const on = table[`${m}|on`]!, off = table[`${m}|off`]!;
  const d = on["TOTAL in/run"]! - off["TOTAL in/run"]!;
  console.log(m, "total delta", d.toFixed(0), `(${((d / off["TOTAL in/run"]!) * 100).toFixed(1)}%)`);
  for (const c of [...cats, "synthesis call (whole)"]) { const x = on[c]! - off[c]!; if (Math.abs(x) > 20) console.log("  ", c, x.toFixed(0), `${((x / d) * 100).toFixed(0)}% of delta`); }
}

console.log("\nPER-TURN SHARE (think turns), by model|arm: schema share, unused-schema share, results share, harness-msg share");
for (const [k, rs] of groups) {
  const th = rs.filter((r) => r.purpose === "think");
  let tin = 0, sch = 0, un = 0, res = 0, har = 0, idx = 0;
  for (const r of th) { const d = decompose(r); tin += r.tokensIn; sch += d["schema: tools called in run"]! + d["schema: tools never called"]!; un += d["schema: tools never called"]!; res += d["msg: tool results (first call)"]! + d["msg: tool results (repeat call)"]!; har += d["msg: outstanding frame"]! + d["msg: guidance"]! + d["msg: other harness"]!; idx += d["sys: tool index"]!; }
  console.log(k, `mean in/turn ${(tin / th.length).toFixed(0)} schema ${(100 * sch / tin).toFixed(1)}% unused-of-schema ${(100 * un / sch).toFixed(1)}% results ${(100 * res / tin).toFixed(1)}% harness ${(100 * har / tin).toFixed(1)}% index ${(100 * idx / tin).toFixed(1)}%`);
}

console.log("\nBY TURN INDEX (think only): mean tokensIn, schema tok, results tok, n");
for (const [k, rs] of groups) {
  const byT = new Map<number, any[]>();
  for (const r of rs.filter((r) => r.purpose === "think")) (byT.get(r.turn) ?? byT.set(r.turn, []).get(r.turn)!).push(r);
  const line = [...byT.keys()].sort((a, b) => a - b).map((t) => {
    const g = byT.get(t)!; const m = (f: (r: any) => number) => (g.reduce((s, r) => s + f(r), 0) / g.length).toFixed(0);
    return `t${t}: in ${m((r) => r.tokensIn)} sch ${m((r) => { const d = decompose(r); return d["schema: tools called in run"]! + d["schema: tools never called"]!; })} res ${m((r) => { const d = decompose(r); return d["msg: tool results (first call)"]! + d["msg: tool results (repeat call)"]!; })} n${g.length}`;
  });
  console.log(k, line.join(" ; "));
}

console.log("\nRESULT FACT USE: share of tool-result tokens whose facts never reappear in later args/output");
for (const [k, rs] of groups) {
  let res = 0, unused = 0, prev = 0;
  for (const r of rs.filter((r) => r.purpose === "think")) { res += r.cat.result; unused += r.cat.resultUnusedFacts; prev += r.cat.resultPreview; }
  console.log(k, `result chars ${res} unused-facts ${(100 * unused / res).toFixed(1)}% preview-shaped ${(100 * prev / res).toFixed(1)}%`);
}
console.log("\nPASS vs mean in/turn by model|arm|passed");
for (const [k, rs] of groups) {
  for (const p of [true, false]) { const g = rs.filter((r) => r.purpose === "think" && r.passed === p); if (g.length) console.log(k, p, (g.reduce((s, r) => s + r.tokensIn, 0) / g.length).toFixed(0), "n", g.length); }
}
