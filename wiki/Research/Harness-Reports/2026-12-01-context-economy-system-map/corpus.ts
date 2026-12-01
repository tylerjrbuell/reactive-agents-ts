// Per-exchange composition over the recent trace corpus (one file at a time, streamed).
// Usage: bun corpus.ts <dir> <days> > corpus-rows.jsonl
import { createReadStream, readdirSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
const dir = process.argv[2]!;
const days = Number(process.argv[3] ?? 14);
const cutoff = Date.now() - days * 86400_000;
const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => join(dir, f)).filter((f) => statSync(f).mtimeMs >= cutoff);

const FACT = /https?:\/\/\S+|[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}|[0-9a-f]{32}|\$?\d[\d,]*\.\d+%?|\b\d{3,}(?:,\d{3})*\b/gi;
const facts = (s: string) => [...new Set((s.match(FACT) ?? []).map((f) => f.replace(/[,$]/g, "")).filter((f) => !/^(19|20)\d\d$/.test(f)))];
const text = (c: unknown): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => (typeof p?.text === "string" ? p.text : JSON.stringify(p))).join("") : JSON.stringify(c ?? ""));

function sysSplit(sp: string) {
  const o = { env: 0, goal: 0, index: 0, skills: 0, persona: 0 };
  if (!sp) return o;
  let rest = sp;
  const cut = (start: number, len: number) => { rest = rest.slice(0, start) + rest.slice(start + len); };
  const iIdx = rest.indexOf("More tools you may use");
  if (iIdx >= 0) { const lines = rest.slice(iIdx).split("\n"); let len = 0, n = 0; for (const l of lines) { if (n === 0 || l.startsWith("- ") || l.startsWith("  ")) { len += l.length + 1; n++; } else break; } o.index = len; cut(iIdx, len); }
  const iSk = rest.search(/\nSkills: call `activate-skill`|\n## Skills/);
  if (iSk >= 0) { const g = rest.indexOf("\nGoal:", iSk); const len = (g > iSk ? g : rest.length) - iSk; o.skills = len; cut(iSk, len); }
  const iGoal = rest.indexOf("\nGoal:");
  if (iGoal >= 0) { const g = rest.slice(iGoal + 1); const end = g.indexOf("\n\n"); const len = (end >= 0 ? end : g.length) + 1; o.goal = len; cut(iGoal, len); }
  const iYou = rest.search(/\n(You are|You're)/);
  if (rest.startsWith("Environment:") && iYou > 0) { o.env = iYou; rest = rest.slice(iYou); }
  o.persona = rest.length;
  return o;
}

async function scan(file: string) {
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  let model = "", provider = "", tier = "", status = "", output = "";
  const ex: any[] = [];
  const starts: string[] = []; // args JSON in order
  const exStartIdx: number[] = [];
  for await (const line of rl) {
    if (!line) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    switch (e.kind) {
      case "run-started": model ||= e.model ?? ""; provider ||= e.provider ?? ""; break;
      case "projection-rendered": tier ||= e.tier ?? ""; break;
      case "tool-call-start": starts.push(JSON.stringify(e.args ?? {})); break;
      case "run-completed": status = e.status ?? ""; output = String(e.output ?? "").slice(0, 20000); break;
      case "llm-exchange": {
        const sp: string = e.systemPrompt ?? "";
        const cat = { task: 0, assistant: 0, result: 0, replay: 0, refusal: 0, preview: 0, stub: 0, outstanding: 0, guidance: 0, harnessUser: 0 };
        const resultFacts: { chars: number; facts: string[] }[] = [];
        let firstUser = true;
        for (const m of e.messages ?? []) {
          const c = text(m.content);
          if (c.startsWith("[history compacted:")) { cat.stub += c.length; continue; }
          if (m.role === "user") {
            if (firstUser) { cat.task += c.length; firstUser = false; continue; }
            if (c.startsWith("Outstanding requirements") || c.includes("\nOutstanding requirements")) cat.outstanding += c.length;
            else if (c.startsWith("Guidance:")) cat.guidance += c.length;
            else cat.harnessUser += c.length;
          } else if (m.role === "assistant") cat.assistant += c.length;
          else if (m.role === "tool") {
            if (c.includes("Already done — do NOT repeat.") && c.includes("Already fetched at step")) cat.replay += c.length;
            else if (c.includes("Already done — do NOT repeat.") || c.includes("You have already called")) cat.refusal += c.length;
            else { cat.result += c.length; if (c.includes("result_ref=")) cat.preview += c.length; resultFacts.push({ chars: c.length, facts: facts(c).slice(0, 60) }); }
          }
        }
        const resp = e.response ?? {};
        ex.push({ purpose: e.purpose ?? "", iter: e.iter, nTools: (e.toolSchemaNames ?? []).length, tokensIn: resp.tokensIn ?? 0, tokensOut: resp.tokensOut ?? 0, sysLen: sp.length, sys: sysSplit(sp), cat, resultFacts, respText: (resp.content ?? "") + JSON.stringify(resp.toolCalls ?? []) });
        exStartIdx.push(starts.length);
        break;
      }
    }
  }
  // later-use: facts that appear in later tool args / responses / final output
  const out: any[] = [];
  ex.forEach((x, i) => {
    const later = starts.slice(exStartIdx[i]).join(" ") + " " + ex.slice(i).map((y) => y.respText).join(" ") + " " + output;
    let unusedChars = 0, factChars = 0;
    for (const r of x.resultFacts) { if (r.facts.length === 0) continue; factChars += r.chars; if (!r.facts.some((f: string) => later.includes(f))) unusedChars += r.chars; }
    const { resultFacts, respText, ...rest } = x;
    void resultFacts; void respText;
    out.push({ file: file.split("/").pop(), model, provider, tier, status, turn: i, ...rest, factChars, unusedChars });
  });
  for (const o of out) console.log(JSON.stringify(o));
}

for (const f of files) {
  try { await scan(f); } catch (err) { console.error(f, String(err)); }
}
