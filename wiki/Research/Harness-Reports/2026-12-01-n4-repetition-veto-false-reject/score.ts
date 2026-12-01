// Read-only scorer: N4 degenerate-repetition false-reject corpus.
// Archived verbatim from the 2026-11-30 audit (ablation-warden) so the audit
// stays reproducible. Usage: bun score.ts <out.json>. Reads ~/.reactive-agents/traces,
// ~/campaign-traces, packages/replay, packages/benchmarks and wiki/Research.
// Report: ../2026-12-01-n4-repetition-veto-false-reject.md
import { createReadStream, readdirSync, statSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { detectDegenerateRepetition } from "/home/tylerbuell/Documents/AIProjects/reactive-agents-ts/packages/reasoning/src/kernel/capabilities/verify/degenerate-repetition.ts";

const REPO = "/home/tylerbuell/Documents/AIProjects/reactive-agents-ts";
const OUT = process.argv[2]!;
const SPIKE = "01M8QKF4925NV5QTXJV377ZDMW";

type Rec = { src: string; file: string; words: number; score: number; runId?: string; status?: string; excerpt: string };
const finals = new Map<string, Rec>(); // dedup by hash
const perSrcRaw: Record<string, number> = {};
const turns = new Map<string, Rec>(); // secondary: all assistant turns >=300 words
const wc = (t: string) => t.split(/\s+/).filter((w) => w.length > 0).length;
const h = (t: string) => createHash("sha1").update(t).digest("hex");

function addFinal(src: string, file: string, text: unknown, runId?: string, status?: string) {
  if (typeof text !== "string") return;
  const words = wc(text);
  if (words < 300) return;
  perSrcRaw[src] = (perSrcRaw[src] ?? 0) + 1;
  const k = h(text);
  if (finals.has(k)) return;
  const r = detectDegenerateRepetition(text);
  finals.set(k, { src, file, words, score: r.repeatedShare, runId, status, excerpt: text.slice(0, 160).replace(/\s+/g, " ") });
}
function addTurn(file: string, text: unknown, runId?: string) {
  if (typeof text !== "string") return;
  const words = wc(text);
  if (words < 300) return;
  const k = h(text);
  if (turns.has(k) || finals.has(k)) return;
  const r = detectDegenerateRepetition(text);
  turns.set(k, { src: "llm-turn", file, words, score: r.repeatedShare, runId, excerpt: text.slice(0, 160).replace(/\s+/g, " ") });
}

// max_tokens stats
type Ex = { runId: string; iter: number; seq: number; maxTokens?: number; stop?: string; out?: number; model?: string; purpose?: string };
const mtStats: { file: string; model?: string; truncAt?: number; maxTokens?: number; nextMax?: number; nextOut?: number; nextStop?: string }[] = [];
let exchanges = 0;
const stopCounts: Record<string, number> = {};

function walk(dir: string, acc: string[], pred: (p: string) => boolean) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== ".git") walk(p, acc, pred); }
    else if (pred(p)) acc.push(p);
  }
  return acc;
}

async function scanJsonl(src: string, file: string) {
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  const exs: Ex[] = [];
  for await (const line of rl) {
    const isRC = line.includes('"run-completed"');
    const isEx = line.includes('"llm-exchange"');
    if (!isRC && !isEx) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.kind === "run-completed") addFinal(src, file, o.output, o.runId, o.status);
    else if (o.kind === "llm-exchange") {
      exchanges++;
      const r = o.response ?? {};
      stopCounts[r.stopReason ?? "?"] = (stopCounts[r.stopReason ?? "?"] ?? 0) + 1;
      exs.push({ runId: o.runId, iter: o.iter, seq: o.seq, maxTokens: o.maxTokens, stop: r.stopReason, out: r.tokensOut, model: o.model, purpose: o.purpose });
      addTurn(file, r.content, o.runId);
    }
  }
  for (let i = 0; i < exs.length; i++) {
    const e = exs[i]!;
    if (e.stop !== "max_tokens") continue;
    const n = exs.slice(i + 1).find((x) => x.runId === e.runId);
    mtStats.push({ file, model: e.model, truncAt: e.out, maxTokens: e.maxTokens, nextMax: n?.maxTokens, nextOut: n?.out, nextStop: n?.stop });
  }
}

function scanJsonValue(src: string, file: string, v: any) {
  if (Array.isArray(v)) { for (const x of v) scanJsonValue(src, file, x); return; }
  if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      if (typeof x === "string" && (k === "output" || k === "finalAnswer" || k === "final_answer" || k === "answer")) addFinal(src, file, x, (v as any).runId, (v as any).status);
      else scanJsonValue(src, file, x);
    }
  }
}

const sources: [string, string[]][] = [
  ["home-traces", walk(`${process.env.HOME}/.reactive-agents/traces`, [], (p) => p.endsWith(".jsonl"))],
  ["campaign-traces", walk(`${process.env.HOME}/campaign-traces`, [], (p) => p.endsWith(".jsonl"))],
  ["replay-fixtures", walk(`${REPO}/packages/replay`, [], (p) => p.endsWith(".jsonl"))],
  ["bench-jsonl", [...walk(`${REPO}/packages/benchmarks`, [], (p) => p.endsWith(".jsonl")), ...walk(`${REPO}/wiki/Research`, [], (p) => p.endsWith(".jsonl"))]],
];
for (const [src, files] of sources) for (const f of files) await scanJsonl(src, f);

const benchJson = [...walk(`${REPO}/packages/benchmarks`, [], (p) => p.endsWith(".json")), ...walk(`${REPO}/wiki/Research`, [], (p) => p.endsWith(".json")), ...walk(`${process.env.HOME}/campaign-traces`, [], (p) => p.endsWith(".json"))];
for (const f of benchJson) {
  if (statSync(f).size > 200_000_000) continue;
  let v: any;
  try { v = JSON.parse(readFileSync(f, "utf8")); } catch { continue; }
  scanJsonValue(f.includes("campaign-traces") ? "campaign-json" : "bench-json", f, v);
  v = null;
}

const fl = [...finals.values()].sort((a, b) => b.score - a.score);
const tl = [...turns.values()].sort((a, b) => b.score - a.score);
const bins = (xs: Rec[]) => { const b: Record<string, number> = {}; for (const r of xs) { const k = (Math.floor(r.score * 10) / 10).toFixed(1); b[k] = (b[k] ?? 0) + 1; } return b; };
const bySrc: Record<string, number> = {};
for (const r of fl) bySrc[r.src] = (bySrc[r.src] ?? 0) + 1;
const res = {
  finalsUnique: fl.length, perSrcRaw, perSrcUnique: bySrc, finalBins: bins(fl), finalTop: fl.slice(0, 25),
  spike: fl.filter((r) => r.runId === SPIKE),
  turnsUnique: tl.length, turnBins: bins(tl), turnTop: tl.slice(0, 25),
  exchanges, stopCounts, maxTokensEvents: mtStats.length, mtStats,
};
writeFileSync(OUT, JSON.stringify(res, null, 1));
console.log(JSON.stringify({ finalsUnique: fl.length, perSrcRaw, perSrcUnique: bySrc, finalBins: res.finalBins, turnsUnique: tl.length, turnBins: res.turnBins, exchanges, stopCounts, maxTokensEvents: mtStats.length }, null, 1));
