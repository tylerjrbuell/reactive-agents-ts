// Zero-token no-harm audit of every refusing / redirecting kernel guard.
// Read-only: walks local trace corpora, prints aggregate JSON. Run from the repo root:
//   bun wiki/Research/Harness-Reports/2026-12-02-guard-no-harm-audit/scan.ts > out.json
// Corpora: packages/benchmarks/benchmark-traces/{*.jsonl,h3*} (graded by eval-graded),
// the 2026-12-02-small-model-regression traces and ~/.reactive-agents/traces (Cortex; ungraded, harness status only).
// Per guard firing: the next think turn of the same run is classified as
//   repeat   = re-issues the refused call (call refusals) or answers again with no new work (answer vetoes)
//   new-work = a domain tool call other than the refused one
//   answer   = final-answer / prose with no domain call
//   empty    = no call, no text
//   end      = no later think turn (run ended)
// Selection check: affected graded runs vs the pass rate of UNaffected runs on the same tier + task.
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ROOT = process.cwd();
function walk(d: string, out: string[] = []): string[] {
  if (!existsSync(d)) return out;
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (n.endsWith(".jsonl") && n !== "results.jsonl" && !p.includes("mock-logs")) out.push(p);
  }
  return out;
}
type Corpus = { name: string; graded: boolean; files: string[] };
function corpora(): Corpus[] {
  const B = join(ROOT, "packages/benchmarks/benchmark-traces");
  const out: Corpus[] = [{ name: "bench-loose", graded: true, files: readdirSync(B).filter((n) => n.endsWith(".jsonl") && n !== "llm-direct.jsonl").map((n) => join(B, n)) }];
  for (const n of readdirSync(B)) if (n.startsWith("h3")) out.push({ name: n, graded: true, files: walk(join(B, n)) });
  out.push({ name: "regression", graded: false, files: walk(join(ROOT, "wiki/Research/Harness-Reports/2026-12-02-small-model-regression")) });
  out.push({ name: "cortex", graded: false, files: walk(join(homedir(), ".reactive-agents/traces")) });
  return out;
}
function load(f: string): any[] {
  const out: any[] = [];
  for (const line of readFileSync(f, "utf8").split("\n")) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* torn line */ }
  }
  return out;
}
const EXCL = new Set(["test-model", "test", "sentinel-model", "nope-model:1b", "?"]);
const META = new Set(["recall", "final-answer", "brief", "pulse", "find", "discover-tools", "activate-skill", "todo", "task-complete", "context-status", "checkpoint", "request_user_input", "session-control", "staticBriefInfo"]);
const canon = (v: unknown): string => {
  if (v === null || typeof v !== "object") return JSON.stringify(typeof v === "string" ? v.replace(/\s+/g, " ").trim() : v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(",")}}`;
};
const isTurn = (e: any) => e.kind === "llm-exchange" && (e.purpose === "think" || (e.purpose === undefined && (e.toolSchemaNames?.length ?? 0) > 0));
const TAG = "Already done — do NOT repeat.";

/** Which family a guard key belongs to (decides what "repeat" means). */
type Family = "call" | "answer" | "steer" | "terminate" | "advisory";
/** Map one trace event to zero or more guard firings. */
function firings(e: any): { key: string; family: Family; tool?: string; callId?: string; detail?: string }[] {
  if (e.kind === "guard-fired") {
    const k = `${e.guard}:${e.outcome}`;
    const m = e.metadata ?? {};
    switch (k) {
      case "duplicate_guard:redirect": case "duplicate_guard:block":
        return [{ key: "duplicate_guard", family: "call", tool: m.toolName, callId: m.toolCallId }];
      case "repetition_guard:block": case "side_effect_guard:block":
        return [{ key: e.guard, family: "call", tool: m.toolName, callId: m.toolCallId }];
      case "tool-gate:block":
        return [{ key: `tool-gate:${m.kind ?? "?"}`, family: "call", tool: m.toolName, callId: m.toolCallId }];
      case "plan-todo-churn:block":
        return [{ key: "plan-todo-churn", family: "call", tool: "todo", detail: m.cause }];
      case "posture-applied:block":
        return [{ key: "posture-applied:block", family: "call", tool: (m.blockedCalls ?? [])[0] }];
      case "budget_answer_turn:block":
        return [{ key: "budget_answer_turn", family: "steer" }];
      case "exit_gate:block":
        // detail "answer-only": every outstanding item asks only for the final answer, so answering complies.
        return [{ key: `exit_gate:block<${m.proposedBy ?? "?"}>`, family: "answer", detail: (m.outstanding ?? []).length > 0 && (m.outstanding as string[]).every((s) => s.startsWith("write the final answer")) ? "answer-only" : "work" }];
      case "strategy_delivery_gate:block":
        return [{ key: "strategy_delivery_gate", family: "answer" }];
      case "loop_guidance:redirect":
        return [{ key: `loop_guidance<${e.reason}>`, family: "steer" }];
      case "completion-gap:warn": case "open-work-advisory:warn":
        return [{ key: e.guard, family: "advisory" }];
      case "exit_gate:terminate": case "loop_resolution:terminate": case "stall_deliverable:terminate": case "low_delta_guard:terminate":
      case "dispatcher_early_stop:terminate": case "required_tool_quota:terminate": case "zero_evidence_stand_down:terminate": case "satisfiability-preflight:terminate":
        return [{ key: `${e.guard}:terminate${e.guard === "exit_gate" ? `<${m.proposedBy ?? "?"}>` : ""}`, family: "terminate" }];
      default: return [];
    }
  }
  if (e.kind === "harness-signal-injected") {
    const o: string = e.origin ?? "";
    const c: string = e.contentPreview ?? "";
    if (o === "exit-gate-answer-turn") return [{ key: "signal:answer-turn(tools withheld)", family: "steer" }];
    if (o === "unresolved-tool-call-guard") {
      const sub = c.startsWith("shaped reply") ? "shaped-reply strike" : c.includes("refused") ? "withheld-turn call refused" : "think with tools withheld";
      return [{ key: `signal:unresolved-tool-call<${sub}>`, family: sub === "withheld-turn call refused" ? "call" : "steer" }];
    }
    if (c.includes("Grounding required")) return [{ key: "signal:grounding-required", family: "answer" }];
    if (c.startsWith("Recovery required") || c.includes("Recovery required")) return [{ key: "signal:recovery-required", family: "steer" }];
    if (c.startsWith("Required tool quota") || c.startsWith("You have NOT called the required")) return [{ key: "signal:required-tool-nudge", family: "steer" }];
    if (o === "thinking-runaway") return [{ key: "signal:thinking-runaway", family: "steer" }];
    return [];
  }
  return [];
}

type Agg = Record<string, number>;
const inc = (o: Agg, k: string, n = 1) => { o[k] = (o[k] ?? 0) + n; };
// G[guard][model] aggregates
const G: Record<string, Record<string, Agg>> = {};
const runs: { model: string; corpus: string; graded: boolean; task: string; pass?: boolean; guards: Set<string>; file: string; status?: string }[] = [];
const tierOf: Record<string, string> = {};
const examples: Record<string, string[]> = {};
const ex = (k: string, s: string) => { const a = (examples[k] ??= []); if (a.length < 6) a.push(s); };

for (const c of corpora()) {
  for (const f of c.files) {
    const ev = load(f);
    const rs = ev.find((e) => e.kind === "run-started" && (e.depth ?? 0) === 0) ?? ev.find((e) => e.kind === "run-started");
    const turnsAll = ev.filter(isTurn);
    const model: string = rs?.model ?? turnsAll[0]?.model ?? "?";
    if (EXCL.has(model) || turnsAll.length === 0) continue;
    const cap = ev.find((e) => e.kind === "guard-fired" && e.guard === "capability-resolved");
    if (cap?.metadata?.tier) tierOf[model] ??= cap.metadata.tier;
    const rootId: string = rs?.runId ?? turnsAll[0].runId;
    const eg = ev.find((e) => e.kind === "eval-graded");
    const rc = [...ev].reverse().find((e) => e.kind === "run-completed" && e.runId === rootId) ?? [...ev].reverse().find((e) => e.kind === "run-completed");
    const status: string | undefined = rc?.status ?? (rc?.outcome?.success === true ? "success" : undefined);
    const pass: boolean | undefined = c.graded ? (eg ? !!eg.passed : undefined) : rc ? (rc.outcome?.success ?? rc.status === "success") : undefined;
    const pm = f.match(/ra-[^/]+\/([^/]+)\/run\d+\//);
    const task = pm ? pm[1] : String(rs?.task ?? "").replace(/\.bench-run-[^\s/]+/g, "").replace(/\d+/g, "#").slice(0, 160);
    // Graded (H3 eval-graded) and ungraded (harness status) runs never share a row.
    const mk = c.graded ? model : `${model} [status]`;
    const run = { model: mk, corpus: c.name, graded: c.graded, task, pass, guards: new Set<string>(), file: f, status };
    runs.push(run);

    // args lookup by call id
    const argsById = new Map<string, string>();
    for (const t of ev) if (t.kind === "llm-exchange") for (const x of t.response?.toolCalls ?? []) if (x.id) argsById.set(x.id, x.name + canon(x.arguments ?? {}));
    const textIters = new Set(ev.filter((e) => e.kind === "guard-fired" && e.guard === "tool_call_extracted" && e.metadata?.source === "text" && (e.metadata?.callCount ?? 0) > 0).map((e) => `${e.runId}:${e.iter}`));

    // Older traces: duplicate tag / gather-dedup text with no event. Synthesize a firing at the first turn that carries it.
    const hasDupEvent = ev.some((e) => e.kind === "guard-fired" && e.guard === "duplicate_guard");
    const synthetic: any[] = [];
    let seenTag = false, seenDedup = false;
    for (const t of turnsAll) {
      const s = JSON.stringify(t.messages ?? []) + (t.systemPrompt ?? "");
      if (!hasDupEvent && !seenTag && s.includes(TAG)) { seenTag = true; synthetic.push({ seq: (t.seq ?? 0) - 0.5, runId: t.runId, f: { key: "duplicate_guard", family: "call" as Family } }); }
      if (!seenDedup && s.includes("Duplicate gather detected")) { seenDedup = true; synthetic.push({ seq: (t.seq ?? 0) - 0.5, runId: t.runId, f: { key: "gather-dedup(text)", family: "steer" as Family } }); }
    }
    const all: { seq: number; runId: string; f: ReturnType<typeof firings>[number] }[] = [...synthetic];
    for (const e of ev) for (const f2 of firings(e)) all.push({ seq: e.seq ?? 0, runId: e.runId, f: f2 });

    const firstPerKey = new Set<string>();
    for (const { seq, runId, f: fr } of all) {
      const a = ((G[fr.key] ??= {})[mk] ??= {});
      inc(a, "fires");
      run.guards.add(fr.key);
      if (!firstPerKey.has(fr.key)) { firstPerKey.add(fr.key); inc(a, "runs"); if (pass !== undefined) { inc(a, "graded"); if (pass) inc(a, "passed"); } }
      if (fr.family === "terminate" || fr.family === "advisory") {
        if (fr.family === "terminate") {
          // was the run still making progress? new domain call in the last 2 think turns, distinct from earlier calls
          const tt = turnsAll.filter((t) => t.runId === runId && (t.seq ?? 0) < seq);
          const sigs = tt.map((t) => (t.response?.toolCalls ?? []).filter((x: any) => !META.has(x.name)).map((x: any) => x.name + canon(x.arguments ?? {})));
          const before = new Set(sigs.slice(0, -2).flat());
          const progressing = sigs.slice(-2).flat().some((s) => !before.has(s));
          if (progressing) { inc(a, "progressing"); if (pass === false) { inc(a, "progressingFailed"); ex(fr.key + "|progressing-failed", `${mk}${run.task.slice(0, 40)} ${f.split("/").pop()}`); } }
        }
        continue;
      }
      // next think turn of the same run after this event
      const next = turnsAll.find((t) => t.runId === runId && (t.seq ?? 0) > seq);
      let cls: string;
      if (!next) cls = "end";
      else {
        const calls = (next.response?.toolCalls ?? []) as any[];
        const dom = calls.filter((x) => !META.has(x.name));
        const refused = fr.callId ? argsById.get(fr.callId) : undefined;
        const content = String(next.response?.content ?? "").trim();
        // No tool on the event (text-only duplicate tag in older traces): the refused call is one of the previous turn's calls.
        const prev = [...turnsAll].reverse().find((t) => t.runId === runId && (t.seq ?? 0) < seq);
        const prevSigs = new Set(((prev?.response?.toolCalls ?? []) as any[]).map((x) => x.name + canon(x.arguments ?? {})));
        if (fr.family === "call" && !fr.tool && dom.some((x) => prevSigs.has(x.name + canon(x.arguments ?? {})))) cls = "repeat";
        else if (fr.family === "call" && fr.tool && dom.some((x) => (refused ? x.name + canon(x.arguments ?? {}) === refused : x.name === fr.tool))) cls = "repeat";
        else if (fr.family === "call" && fr.tool === "todo" && calls.some((x) => x.name === "todo")) cls = "repeat";
        else if (dom.length > 0 || textIters.has(`${next.runId}:${next.iter}`)) cls = "new-work";
        else if (calls.some((x) => x.name === "final-answer") || content.length > 0) cls = fr.family === "answer" && fr.detail !== "answer-only" ? "repeat" : "answer";
        else cls = "empty";
      }
      inc(a, `next_${cls}`);
      if (pass === false && (cls === "repeat" || cls === "empty")) ex(`${fr.key}|${cls}-failed`, `${mk} ${run.task.slice(0, 40)} ${f.split("/").pop()}`);
      if (pass === true && cls === "new-work") ex(`${fr.key}|new-work-passed`, `${mk} ${run.task.slice(0, 40)} ${f.split("/").pop()}`);
    }
  }
}

// Task-matched selection check (graded and ungraded separately): expected pass = mean over affected runs of the
// pass rate among unaffected runs on the same model + task.
const byCell = new Map<string, typeof runs>();
for (const r of runs) if (r.pass !== undefined) { const k = `${r.model}|${r.graded}|${r.task}`; (byCell.get(k) ?? byCell.set(k, []).get(k)!).push(r); }
for (const [key, perModel] of Object.entries(G)) for (const [model, a] of Object.entries(perModel)) {
  let n = 0, exp = 0, act = 0, nU = 0, pU = 0;
  for (const r of runs) {
    if (r.model !== model || r.pass === undefined) continue;
    if (!r.guards.has(key)) { nU++; if (r.pass) pU++; continue; }
    const peers = (byCell.get(`${r.model}|${r.graded}|${r.task}`) ?? []).filter((p) => !p.guards.has(key));
    if (peers.length === 0) continue;
    n++; exp += peers.filter((p) => p.pass).length / peers.length; act += r.pass ? 1 : 0;
  }
  a.unaffected = nU; a.unaffectedPassed = pU;
  a.matchedN = n; a.matchedExpected = Math.round(exp * 10) / 10; a.matchedActual = act;
}
const models: Record<string, Agg> = {};
for (const r of runs) { const m = (models[r.model] ??= {}); inc(m, "runs"); inc(m, `corpus_${r.corpus}`); if (r.pass !== undefined) { inc(m, "graded"); if (r.pass) inc(m, "passed"); } }
console.log(JSON.stringify({ tierOf, models, G, examples }, null, 1));
