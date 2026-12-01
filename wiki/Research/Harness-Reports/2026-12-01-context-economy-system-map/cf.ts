// Counterfactual schema tokens per run under alternative surface policies (A/B traces, on arm wire = HEAD-like).
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
const HOME = process.env.HOME!;
const S = import.meta.dir;
const W: Record<string, Record<string, { compact: number; full: number }>> = { on: JSON.parse(readFileSync(join(S, "wire-on.json"), "utf8")), off: JSON.parse(readFileSync(join(S, "wire-off.json"), "utf8")) };
const runs = readFileSync(process.argv[2]!, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
// chars per token for schema JSON (estimates, see report): qwen 3.9 (C9: 4.04 as tools; fit 3.89);
// gpt-4o-mini full nested 6.06 (on-arm t0 measured), flat/compact 4.79 (off-arm t0 measured).
const CPT = { "qwen3:4b": { compact: 3.9, full: 3.9 }, "gpt-4o-mini": { compact: 4.79, full: 6.06 } } as Record<string, { compact: number; full: number }>;
const INDEX_LINE_TOK = 32; // measured: on-arm qwen index 1,603-1,717 chars for ~13-14 lines at 3.44 chars/tok ~ 34 tok/line
const OWN = new Set(["coin-price", "market-search"]);
const Bs = [2000, 4000, 8000];
const out: Record<string, Record<string, number>> = {};
for (const r of runs) {
  if (r.arm !== "on") continue;
  const dir = join(HOME, r.traceDir.replace(/^~\//, ""));
  const f = readdirSync(dir).find((x) => x.endsWith(".jsonl"))!;
  const ev = readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const think = ev.filter((e) => e.kind === "llm-exchange" && e.purpose === "think");
  const calledEver = new Set(ev.filter((e) => e.kind === "tool-call-start").map((e) => String(e.toolName).replace("/", "_")));
  const cpt = CPT[r.model]!;
  const w = W.on;
  const compactNative = r.model === "qwen3:4b";
  const tok = (n: string, kind: "compact" | "full") => w[n]![kind] / cpt[kind];
  const shippedKind = compactNative ? "compact" : "full";
  const acc: Record<string, number> = {};
  const add = (k: string, v: number) => (acc[k] = (acc[k] ?? 0) + v);
  const usedSoFar = new Set<string>();
  for (const e of think) {
    const names: string[] = (e.toolSchemaNames ?? []).filter((n: string) => w[n]);
    add("actual", names.reduce((s, n) => s + tok(n, shippedKind), 0));
    // P1 compact-then-expand: all compact, used-so-far (and own) full
    add("P1 compact+expand-used", names.reduce((s, n) => s + ((usedSoFar.has(n) || OWN.has(n)) ? tok(n, "full") : tok(n, "compact")), 0));
    // P2 absolute budget B: needed (own+used) full, others compact in shipped order while fit, rest index lines
    for (const B of Bs) {
      const needed = names.filter((n) => OWN.has(n) || usedSoFar.has(n));
      let spent = needed.reduce((s, n) => s + tok(n, "full"), 0);
      let idx = 0;
      let stop = false;
      for (const n of names) {
        if (needed.includes(n)) continue;
        const c = tok(n, "compact");
        if (!stop && spent + c <= B) spent += c; else { stop = true; idx++; }
      }
      add(`P2 budget ${B}`, spent + idx * INDEX_LINE_TOK);
      // was the run's eventually-needed write tool on the surface (schema) this turn?
    }
    // P3 oracle: tools ever called in the run, full
    add("P3 oracle called-only", names.filter((n) => calledEver.has(n)).reduce((s, n) => s + tok(n, "full"), 0));
    // record calls of this turn
    for (const tc of (e.response?.toolCalls ?? [])) usedSoFar.add(String(tc.name).replace("/", "_"));
    add("turns", 1);
    add("tokensIn", e.response?.tokensIn ?? 0);
  }
  const k = r.model;
  out[k] ??= {};
  for (const [kk, v] of Object.entries(acc)) out[k][kk] = (out[k][kk] ?? 0) + v;
  out[k].runs = (out[k].runs ?? 0) + 1;
}
for (const [m, o] of Object.entries(out)) {
  console.log(`\n${m} (on arm, ${o.runs} runs, ${(o.turns! / o.runs!).toFixed(2)} think turns/run, think tokensIn/run ${(o.tokensIn! / o.runs!).toFixed(0)})`);
  for (const [k, v] of Object.entries(o)) {
    if (["runs", "turns", "tokensIn"].includes(k)) continue;
    const perRun = v / o.runs!;
    const saved = (o.actual! - v) / o.runs!;
    console.log(`  ${k}: schema tok/run ${perRun.toFixed(0)}  saved/run ${saved.toFixed(0)} = ${((100 * saved) / (o.tokensIn! / o.runs!)).toFixed(1)}% of think input`);
  }
}
