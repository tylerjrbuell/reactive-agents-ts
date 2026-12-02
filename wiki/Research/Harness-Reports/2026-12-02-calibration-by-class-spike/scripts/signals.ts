// Read-only trace scan: live failure signals per model (aggregate only, no raw content printed).
import * as fs from "node:fs";
import * as path from "node:path";

const roots = process.argv.slice(2);
const files: string[] = [];
const walk = (d: string) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith(".jsonl")) files.push(p);
  }
};
for (const r of roots) walk(r);

type Agg = {
  runs: number; thinks: number; extracted: number; parallelTurns: number; runsWithParallel: number;
  dialect: Record<string, number>; hintTurns: number; runsWithHint: number; parallelAfterHint: number;
  calEffects: Record<string, number>; profileOverrides: number;
  noCallTurns: number; exitGateBlocks: number; runsWithExitBlock: number;
  recallCalls: number; recallFails: number; toolCalls: number; toolFails: number;
  aoaSource: Record<string, number>; aoaMode: Record<string, number>; hintMode: Record<string, number>; calibrationMode: Record<string, number>;
  forcedRequests: number;
};
const by = new Map<string, Agg>();
const get = (m: string): Agg => {
  let a = by.get(m);
  if (!a) {
    a = { runs: 0, thinks: 0, extracted: 0, parallelTurns: 0, runsWithParallel: 0, dialect: {}, hintTurns: 0, runsWithHint: 0, parallelAfterHint: 0, calEffects: {}, profileOverrides: 0, noCallTurns: 0, exitGateBlocks: 0, runsWithExitBlock: 0, recallCalls: 0, recallFails: 0, toolCalls: 0, toolFails: 0, aoaSource: {}, aoaMode: {}, hintMode: {}, calibrationMode: {}, forcedRequests: 0 };
    by.set(m, a);
  }
  return a;
};
const inc = (o: Record<string, number>, k: string) => { o[k] = (o[k] ?? 0) + 1; };

let parsed = 0;
for (const f of files) {
  let lines: string[];
  try { lines = fs.readFileSync(f, "utf8").trim().split("\n"); } catch { continue; }
  const evs: Array<Record<string, any>> = [];
  for (const l of lines) { try { evs.push(JSON.parse(l)); } catch { /* skip */ } }
  const rs = evs.find((e) => e.kind === "run-started" && (e.depth ?? 0) === 0);
  if (!rs || typeof rs.model !== "string") continue;
  parsed++;
  const a = get(`${rs.provider ?? "?"}/${rs.model}`);
  a.runs++;
  const mech = rs.config?.mechanisms ?? {};
  inc(a.aoaSource, String(mech.actOrAnswerSource ?? "-"));
  inc(a.aoaMode, String(mech.actOrAnswer ?? "-"));
  inc(a.hintMode, String(mech.parallelToolHint ?? "-"));
  inc(a.calibrationMode, String(rs.config?.builder?.calibration ?? "-"));
  let par = false, hint = false, block = false, hintSeen = false;
  for (const e of evs) {
    if (e.kind === "llm-exchange") {
      a.thinks++;
      const tc = e.response?.toolCalls;
      if (!Array.isArray(tc) || tc.length === 0) a.noCallTurns++;
      if (e.toolChoice === "required" || e.request?.toolChoice === "required") a.forcedRequests++;
    }
    if (e.kind === "guard-fired") {
      if (e.guard === "tool_call_extracted") {
        a.extracted++;
        inc(a.dialect, String(e.metadata?.dialect ?? "?"));
        if ((e.metadata?.callCount ?? 0) >= 2) { a.parallelTurns++; par = true; if (hintSeen) a.parallelAfterHint++; }
      }
      if (e.guard === "calibration-effect") inc(a.calEffects, `${e.metadata?.field}->${e.metadata?.consumer}`);
      if (e.guard === "profile-overrides-applied") a.profileOverrides++;
      if (e.guard === "act-or-answer") { a.forcedRequests++; inc(a.calEffects, `aoa:${e.metadata?.result ?? e.reason}`); }
      if (e.guard === "exit_gate" && e.outcome === "block") { a.exitGateBlocks++; block = true; }
    }
    if (e.kind === "harness-signal-injected" && e.origin === "parallel-tool-hint") { a.hintTurns++; hint = true; hintSeen = true; }
    if (e.kind === "harness-signal-injected" && typeof e.origin === "string" && e.origin.includes("act-or-answer")) a.forcedRequests++;
    if (e.kind === "tool-call-end") {
      a.toolCalls++;
      const ok = e.ok;
      if (ok === false) a.toolFails++;
      if (e.toolName === "recall" || e.tool === "recall") { a.recallCalls++; if (ok === false) a.recallFails++; }
    }
  }
  if (par) a.runsWithParallel++;
  if (hint) a.runsWithHint++;
  if (block) a.runsWithExitBlock++;
}
console.log({ files: files.length, parsedRuns: parsed });
const rows = [...by.entries()].filter(([, a]) => a.runs >= 3).sort((x, y) => y[1].runs - x[1].runs).map(([m, a]) => ({
  model: m, runs: a.runs, thinks: a.thinks,
  parTurns: a.parallelTurns, parRuns: a.runsWithParallel, hintRuns: a.runsWithHint, parAfterHint: a.parallelAfterHint,
  dialect: Object.entries(a.dialect).map(([k, v]) => `${k}:${v}`).join(" "),
  noCall: a.noCallTurns, exitBlocks: a.exitGateBlocks, exitBlockRuns: a.runsWithExitBlock,
  recall: `${a.recallCalls}/${a.recallFails}f`, tools: `${a.toolCalls}/${a.toolFails}f`,
  calFx: Object.entries(a.calEffects).map(([k, v]) => `${k}:${v}`).join(" "),
  ovr: a.profileOverrides,
  aoa: Object.entries(a.aoaMode).map(([k, v]) => `${k}:${v}`).join(" "),
  hint: Object.entries(a.hintMode).map(([k, v]) => `${k}:${v}`).join(" "),
  forced: a.forcedRequests,
}));
console.log(JSON.stringify(rows, null, 0).replace(/\},\{/g, "},\n{"));
