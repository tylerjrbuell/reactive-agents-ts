// Per-exchange composition rows for the 60 A/B runs. Streams one trace at a time.
// Usage: bun rows.ts <runs.jsonl> > rows.jsonl
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
const HOME = process.env.HOME!;
const S = import.meta.dir;
const wire: Record<string, Record<string, { compact: number; full: number }>> = {
  on: JSON.parse(readFileSync(join(S, "wire-on.json"), "utf8")),
  off: JSON.parse(readFileSync(join(S, "wire-off.json"), "utf8")),
};
const runs = readFileSync(process.argv[2]!, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

const FACT = /https?:\/\/\S+|[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}|[0-9a-f]{32}|\$?\d[\d,]*\.\d+%?|\b\d{3,}(?:,\d{3})*\b/gi;
const facts = (s: string) => new Set((s.match(FACT) ?? []).map((f) => f.replace(/[,$]/g, "")).filter((f) => !/^(19|20)\d\d$/.test(f)));

function splitSystem(sp: string) {
  const o = { env: 0, persona: 0, goal: 0, index: 0, other: 0 };
  if (!sp) return o;
  const iYou = sp.indexOf("\nYou are");
  const iGoal = sp.indexOf("\nGoal:");
  const iIdx = sp.indexOf("More tools you may use");
  const env = iYou > 0 ? iYou : 0;
  o.env = env;
  let rest = sp.slice(env);
  if (iIdx >= 0) {
    // index block: header + following "- " lines
    const after = sp.slice(iIdx);
    const lines = after.split("\n");
    let n = 0;
    let len = 0;
    for (const l of lines) {
      if (n === 0 || l.startsWith("- ") || l.startsWith("  ")) { len += l.length + 1; n++; } else break;
    }
    o.index = len;
    rest = sp.slice(env, iIdx) + after.slice(len);
  }
  const gi = rest.indexOf("\nGoal:");
  if (gi >= 0) {
    const g = rest.slice(gi + 1);
    const end = g.indexOf("\n\n");
    const glen = end >= 0 ? end : g.length;
    o.goal = glen;
    rest = rest.slice(0, gi) + g.slice(glen);
  }
  void iGoal;
  const pi = rest.indexOf("When a task requires multiple independent");
  o.persona = rest.length;
  return o;
}

for (const r of runs) {
  const dir = join(HOME, r.traceDir.replace(/^~\//, ""));
  const f = readdirSync(dir).filter((x) => x.endsWith(".jsonl"))[0];
  if (!f) continue;
  const ev = readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const ends = ev.filter((e) => e.kind === "tool-call-end");
  const called = new Set(ev.filter((e) => e.kind === "tool-call-start").map((e) => String(e.toolName).replace("/", "_")));
  const finalOut = String(ev.find((e) => e.kind === "run-completed")?.output ?? "");
  const tierCompact = r.model === "qwen3:4b";
  const W = wire[r.arm];
  // result -> tool lookup and later-use facts
  const resultTool = new Map<string, { tool: string; idx: number; dup: boolean }>();
  const seenCall = new Set<string>();
  ends.forEach((e, idx) => {
    const key = `${e.toolName}|${JSON.stringify(e.args)}`;
    const dup = seenCall.has(key);
    seenCall.add(key);
    const res = typeof e.result === "string" ? e.result : JSON.stringify(e.result ?? "");
    if (!resultTool.has(res.slice(0, 200))) resultTool.set(res.slice(0, 200), { tool: e.toolName, idx, dup });
  });
  const starts = ev.filter((e) => e.kind === "tool-call-start");
  const laterUse = (idx: number) => {
    const s = starts.slice(idx + 1).map((e) => JSON.stringify(e.args)).join(" ") + " " + finalOut;
    return facts(s);
  };
  const exchanges = ev.filter((e) => e.kind === "llm-exchange");
  let turn = 0;
  for (const e of exchanges) {
    const names: string[] = e.toolSchemaNames ?? [];
    let schemaChars = 0, schemaUnused = 0, unknown = 0;
    for (const n of names) {
      const w = W[n];
      if (!w) { unknown++; continue; }
      const c = tierCompact ? w.compact : w.full;
      schemaChars += c;
      if (!called.has(n)) schemaUnused += c;
    }
    const sys = splitSystem(e.systemPrompt ?? "");
    const cat = { task: 0, assistant: 0, result: 0, resultDup: 0, resultUnusedFacts: 0, resultPreview: 0, outstanding: 0, guidance: 0, harnessOther: 0 };
    let firstUser = true;
    for (const m of e.messages ?? []) {
      const c = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
      if (m.role === "user") {
        if (firstUser) { cat.task += c.length; firstUser = false; continue; }
        if (c.startsWith("Outstanding requirements")) cat.outstanding += c.length;
        else if (c.startsWith("Guidance:")) cat.guidance += c.length;
        else cat.harnessOther += c.length;
      } else if (m.role === "assistant") cat.assistant += c.length;
      else if (m.role === "tool") {
        cat.result += c.length;
        if (/result_ref=|\[preview|recall\(/.test(c)) cat.resultPreview += c.length;
        const info = resultTool.get(c.slice(0, 200));
        if (info?.dup) cat.resultDup += c.length;
        if (info) {
          const fs = facts(c);
          const used = laterUse(info.idx);
          const any = [...fs].some((x) => used.has(x));
          if (fs.size > 0 && !any) cat.resultUnusedFacts += c.length;
        }
      }
    }
    const sysLen = (e.systemPrompt ?? "").length;
    const msgLen = Object.entries(cat).filter(([k]) => ["task", "assistant", "result", "outstanding", "guidance", "harnessOther"].includes(k)).reduce((a, [, v]) => a + v, 0);
    console.log(JSON.stringify({
      arm: r.arm, model: r.model, task: r.taskId, rep: r.rep, passed: r.passed, endStatus: r.endStatus,
      purpose: e.purpose, iter: e.iter, turn: turn++, nTools: names.length, unknownTools: unknown,
      tokensIn: e.response?.tokensIn ?? null, tokensOut: e.response?.tokensOut ?? null,
      schemaChars, schemaUnused, sysLen, sys, msgLen, cat,
    }));
  }
}
