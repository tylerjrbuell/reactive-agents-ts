// Zero-token scan: fail-then-succeed tool calls across recorded traces.
// Usage: bun scan.ts <out.json> <jsonl files...>   (cortex.db read separately via --db <path>)
import { readFileSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";

type Call = { iter: number; seq: number; tool: string; ok: boolean; args: unknown; error: string; llmCallId?: string };
type Run = { runId: string; source: string; provider?: string; model?: string; calls: Call[]; iterTokens: Map<number, number> };

const ARG_ERR = new RegExp(
  [
    "input validation", "validation (?:error|failed)", "invalid (?:arguments?|input|params?|parameters?)",
    "missing required (?:parameter|argument|field|property)", "unrecognized key", "unknown (?:parameter|argument|property)",
    "parameter \"[^\"]+\" (?:expected|must be)", "expected [a-z\"]+, (?:got|received)", "does not match (?:the )?schema", "-32602",
    "expects its arguments as a json object", "failed validation",
  ].join("|"), "i");

const runs = new Map<string, Run>();
const getRun = (id: string, source: string): Run => {
  let r = runs.get(id);
  if (!r) { r = { runId: id, source, calls: [], iterTokens: new Map() }; runs.set(id, r); }
  return r;
};

const args = process.argv.slice(2);
const out = args.shift()!;
let dbPaths: string[] = [];
const files: string[] = [];
for (let i = 0; i < args.length; i++) { if (args[i] === "--db") dbPaths.push(args[++i]!); else files.push(args[i]!); }

const seenCall = new Set<string>();
for (const f of files) {
  let text: string;
  try { text = readFileSync(f, "utf8"); } catch { continue; }
  for (const line of text.split("\n")) {
    if (!line.includes("\"kind\":\"tool-call-end\"") && !line.includes("\"kind\":\"llm-exchange\"") && !line.includes("\"kind\":\"run-started\"")) continue;
    let e: Record<string, unknown>;
    try { e = JSON.parse(line); } catch { continue; }
    const runId = String(e.runId ?? "");
    if (!runId) continue;
    const r = getRun(runId, f);
    if (e.kind === "run-started") { r.provider = String(e.provider ?? ""); r.model = String(e.model ?? ""); continue; }
    if (e.kind === "llm-exchange") {
      const resp = (e.response ?? {}) as Record<string, unknown>;
      const t = Number(resp.tokensIn ?? 0) + Number(resp.tokensOut ?? 0);
      const it = Number(e.iter ?? -1);
      r.iterTokens.set(it, (r.iterTokens.get(it) ?? 0) + t);
      continue;
    }
    const key = `${runId}:${e.seq}`;
    if (seenCall.has(key)) continue;
    seenCall.add(key);
    r.calls.push({ iter: Number(e.iter ?? -1), seq: Number(e.seq ?? 0), tool: String(e.toolName), ok: e.ok === true, args: e.args ?? {}, error: String(e.error ?? ""), llmCallId: e.llmCallId as string | undefined });
  }
}

for (const p of dbPaths) {
  const db = new Database(p, { readonly: true });
  const rows = db.query("select run_id, seq, type, payload from cortex_events where type in ('ToolCallCompleted','LLMRequestCompleted','AgentStarted') order by run_id, seq").all() as { run_id: string; seq: number; type: string; payload: string }[];
  for (const row of rows) {
    const e = JSON.parse(row.payload) as Record<string, unknown>;
    if (runs.has(row.run_id) && runs.get(row.run_id)!.source !== `db:${p}`) continue; // already from JSONL
    const r = getRun(row.run_id, `db:${p}`);
    if (row.type === "AgentStarted") { r.provider = String(e.provider ?? ""); r.model = String(e.model ?? ""); continue; }
    if (row.type === "LLMRequestCompleted") {
      const t = Number(e.tokensUsed ?? (Number(e.tokensIn ?? 0) + Number(e.tokensOut ?? 0)));
      const it = Number(e.iteration ?? -1);
      r.iterTokens.set(it, (r.iterTokens.get(it) ?? 0) + (Number.isFinite(t) ? t : 0));
      continue;
    }
    r.calls.push({ iter: Number(e.iteration ?? -1), seq: row.seq, tool: String(e.toolName), ok: e.success === true, args: e.args ?? {}, error: String(e.error ?? e.result ?? "") });
  }
}

// Shape of args: leaf path -> json type (values dropped; no user content leaves this script).
function shape(v: unknown, path = "", acc: Record<string, string> = {}): Record<string, string> {
  if (Array.isArray(v)) { if (v.length === 0) acc[path || "$"] = "array(empty)"; v.slice(0, 3).forEach((x) => shape(x, `${path}[]`, acc)); return acc; }
  if (v !== null && typeof v === "object") {
    const ent = Object.entries(v as Record<string, unknown>);
    if (ent.length === 0) acc[path || "$"] = "object(empty)";
    for (const [k, x] of ent) shape(x, path ? `${path}.${k}` : k, acc);
    return acc;
  }
  acc[path || "$"] = v === null ? "null" : typeof v;
  return acc;
}
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x));

function errorPath(err: string): string {
  const m = err.match(/(?:arguments for tool [^:]+: )([a-zA-Z0-9_.\[\]]+):/) ?? err.match(/\b([a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+)+):\s*(?:Invalid|Required|Expected)/i) ?? err.match(/parameter "([^"]+)"/i) ?? err.match(/missing required (?:parameter|argument|field|property):? "?([a-zA-Z0-9_.]+)/i);
  return m ? m[1]!.replace(/\.\d+(?=\.|$)/g, ".*") : "";
}
function errorClass(err: string): string {
  const s = err.toLowerCase();
  if (s.includes("already done") || s.includes("already called") || s.includes("stop repeating") || s.includes("do not repeat")) return "harness-refusal";
  if (ARG_ERR.test(err)) return "argument-validation";
  if (s.includes("not in the allowed commands") || s.includes("not allowed") || s.includes("denied") || s.includes("blocked")) return "policy-denied";
  if (s.includes("enoent") || s.includes("no such file") || s.includes("not found")) return "not-found";
  if (s.includes("timeout") || s.includes("timed out")) return "timeout";
  if (s.includes("unavailable name") || s.includes("unknown tool")) return "unknown-tool";
  return "other";
}
const normErr = (err: string): string => err.replace(/\s+/g, " ").replace(/"[^"]{0,200}"/g, "\"…\"").replace(/\d+/g, "N").slice(0, 140);

// How the succeeding args relate to the failed args (values compared, never emitted).
function leaves(v: unknown, acc: unknown[] = []): unknown[] {
  if (Array.isArray(v)) v.forEach((x) => leaves(x, acc));
  else if (v !== null && typeof v === "object") Object.values(v as Record<string, unknown>).forEach((x) => leaves(x, acc));
  else acc.push(v);
  return acc;
}
function classifyTransform(fail: unknown, succ: unknown): string {
  const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x);
  if (!isObj(succ)) return "other";
  if (!isObj(fail)) {
    const vals = Object.values(succ);
    return vals.some((v) => canon(v) === canon(fail)) ? "wrap-raw-into-param" : "other";
  }
  const fk = Object.keys(fail).sort(), sk = Object.keys(succ).sort();
  // same values, renamed keys
  const fv = Object.values(fail).map(canon).sort(), sv = Object.values(succ).map(canon).sort();
  if (fk.join() !== sk.join() && fv.join("\u0000") === sv.join("\u0000")) return "key-rename";
  // collapse: some changed value in succ is a leaf string contained in the failed value at a matching path
  const diffs: string[] = [];
  const walk = (a: unknown, b: unknown, path: string): void => {
    if (canon(a) === canon(b)) return;
    if (isObj(a) && isObj(b)) { for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) walk(a[k], b[k], `${path}.${k}`); return; }
    if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) { a.forEach((x, i) => walk(x, b[i], `${path}[${i}]`)); return; }
    if ((typeof b === "string" || typeof b === "number") && a !== undefined && typeof a === "object" && leaves(a).some((l) => l === b)) { diffs.push("collapse"); return; }
    if (a === undefined) { diffs.push("added"); return; }
    if (b === undefined) { diffs.push("removed"); return; }
    if (typeof a !== typeof b) { diffs.push("retype"); return; }
    diffs.push("value");
  };
  walk(fail, succ, "");
  const kinds = new Set(diffs);
  if (kinds.has("collapse") && [...kinds].every((k) => k === "collapse" || k === "added" || k === "removed")) return "collapse-nested-to-leaf";
  if ([...kinds].every((k) => k === "value")) return "value-change-only";
  if ([...kinds].every((k) => k === "added")) return "add-missing-field";
  if ([...kinds].every((k) => k === "removed")) return "drop-field";
  if ([...kinds].every((k) => k === "retype")) return "retype";
  return "mixed";
}

type Pair = { transform: string; runId: string; provider?: string; model?: string; tool: string; errClass: string; errPath: string; errNorm: string; failures: number; failIters: number; tokensOnFailedIters: number; firstFailIter: number; successIter: number; shapeChanged: boolean; removedPaths: string[]; addedPaths: string[]; retypedPaths: string[]; nonAdjacent: boolean };
const pairs: Pair[] = [];
let runsWithCalls = 0, runsWithFailure = 0, totalCalls = 0, failedCalls = 0;
const failClassCounts: Record<string, number> = {};
for (const r of runs.values()) {
  if (r.calls.length === 0) continue;
  runsWithCalls++;
  r.calls.sort((a, b) => a.seq - b.seq);
  totalCalls += r.calls.length;
  const fails = r.calls.filter((c) => !c.ok);
  failedCalls += fails.length;
  for (const f of fails) { const k = errorClass(f.error); failClassCounts[k] = (failClassCounts[k] ?? 0) + 1; }
  if (fails.length > 0) runsWithFailure++;
  // per tool: first failure, then first later success with different args
  const byTool = new Map<string, Call[]>();
  for (const c of r.calls) { const l = byTool.get(c.tool) ?? []; l.push(c); byTool.set(c.tool, l); }
  for (const [tool, calls] of byTool) {
    let i = 0;
    while (i < calls.length) {
      if (calls[i]!.ok) { i++; continue; }
      // run of failures starting at i
      let j = i; const failSet: Call[] = [];
      while (j < calls.length && !calls[j]!.ok) { failSet.push(calls[j]!); j++; }
      if (j < calls.length) {
        const succ = calls[j]!;
        const lastFail = failSet[failSet.length - 1]!;
        const differs = failSet.every((f) => canon(f.args) !== canon(succ.args));
        if (differs) {
          const fs = shape(lastFail.args), ss = shape(succ.args);
          const removed = Object.keys(fs).filter((k) => !(k in ss));
          const added = Object.keys(ss).filter((k) => !(k in fs));
          const retyped = Object.keys(fs).filter((k) => k in ss && fs[k] !== ss[k]);
          const iters = new Set(failSet.map((f) => f.iter));
          const tok = [...iters].reduce((a, it) => a + (r.iterTokens.get(it) ?? 0), 0);
          const otherBetween = r.calls.some((c) => c.seq > failSet[0]!.seq && c.seq < succ.seq && c.tool !== tool);
          const transform = classifyTransform(lastFail.args, succ.args);
          pairs.push({ transform, runId: r.runId, provider: r.provider, model: r.model, tool, errClass: errorClass(failSet[0]!.error), errPath: errorPath(failSet[0]!.error), errNorm: normErr(failSet[0]!.error), failures: failSet.length, failIters: iters.size, tokensOnFailedIters: tok, firstFailIter: failSet[0]!.iter, successIter: succ.iter, shapeChanged: removed.length + added.length + retyped.length > 0, removedPaths: removed.slice(0, 6), addedPaths: added.slice(0, 6), retypedPaths: retyped.slice(0, 6), nonAdjacent: otherBetween });
        }
      }
      i = j;
    }
  }
}

const byClass: Record<string, number> = {};
for (const p of pairs) byClass[p.errClass] = (byClass[p.errClass] ?? 0) + 1;
const sigKey = (p: Pair) => `${p.tool} | ${p.errClass} | ${p.errPath || p.errNorm.slice(0, 80)}`;
const sig = new Map<string, { runs: Set<string>; pairs: number; failures: number; tokens: number }>();
for (const p of pairs) { const k = sigKey(p); const s = sig.get(k) ?? { runs: new Set(), pairs: 0, failures: 0, tokens: 0 }; s.runs.add(p.runId); s.pairs++; s.failures += p.failures; s.tokens += p.tokensOnFailedIters; sig.set(k, s); }
const recurring = [...sig].map(([k, s]) => ({ signature: k, runs: s.runs.size, pairs: s.pairs, failures: s.failures, tokens: s.tokens })).sort((a, b) => b.runs - a.runs || b.pairs - a.pairs);
const toolRecur = new Map<string, Set<string>>();
for (const p of pairs) { const s = toolRecur.get(p.tool) ?? new Set(); s.add(p.runId); toolRecur.set(p.tool, s); }

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)]! : 0; };
const runsWithPair = new Set(pairs.map((p) => p.runId)).size;
const summary = {
  corpus: { runsSeen: runs.size, runsWithToolCalls: runsWithCalls, runsWithAnyFailure: runsWithFailure, toolCalls: totalCalls, failedCalls, failedCallClasses: failClassCounts },
  failThenSucceed: {
    pairs: pairs.length, runsWithPair, pctOfRunsWithToolCalls: +(100 * runsWithPair / Math.max(1, runsWithCalls)).toFixed(1),
    byErrorClass: byClass,
    argumentValidationPairs: pairs.filter((p) => p.errClass === "argument-validation").length,
    shapeChangedPairs: pairs.filter((p) => p.shapeChanged).length,
    failedAttemptsTotal: pairs.reduce((a, p) => a + p.failures, 0),
    failedItersTotal: pairs.reduce((a, p) => a + p.failIters, 0),
    tokensOnFailedItersTotal: pairs.reduce((a, p) => a + p.tokensOnFailedIters, 0),
    medianFailuresPerPair: median(pairs.map((p) => p.failures)),
    medianTokensPerPair: median(pairs.map((p) => p.tokensOnFailedIters)),
    pairsWithErrorPath: pairs.filter((p) => p.errPath !== "").length,
  },
  recurrence: {
    signaturesTotal: recurring.length,
    signaturesInGe2Runs: recurring.filter((r) => r.runs >= 2).length,
    pairsCoveredBySignaturesInGe2Runs: recurring.filter((r) => r.runs >= 2).reduce((a, r) => a + r.pairs, 0),
    toolsWithPairsInGe2Runs: [...toolRecur].filter(([, s]) => s.size >= 2).length,
    topSignatures: recurring.slice(0, 25),
    topTools: [...toolRecur].map(([t, s]) => ({ tool: t, runs: s.size })).sort((a, b) => b.runs - a.runs).slice(0, 20),
  },
};
writeFileSync(out, JSON.stringify({ summary, pairs }, null, 1));
console.log(JSON.stringify(summary, null, 1));
