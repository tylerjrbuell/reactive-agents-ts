// Zero-token efficiency waste census. Read-only: walks recorded trace corpora, classifies every model call and
// every tool call as productive or waste, and sizes the candidate efficiency levers (L1-L9).
// Run from the repo root:
//   bun wiki/Research/Harness-Reports/2026-12-02-efficiency-waste-census/census.ts [--refresh]
// (--refresh re-scans every corpus and rewrites included-traces.txt; without it the pinned run list is used.)
// Writes, beside this script: runs.jsonl (one row per run, repo-relative trace path, no task text),
// census.json (aggregates per tier) and census.txt (the tables the report quotes).
//
// Definitions (one model call = one iteration in the ontology; a run is one agent.run):
//   main-loop call   = llm-exchange purpose "think" (the kernel's reasoning step).
//   non-loop call    = any other llm-exchange: plan-execute planner (completeStructured), plan step
//                      (synthesize, "OVERALL GOAL"), plan final synthesis (synthesize, "Task:"), terminal
//                      synthesis (synthesize on a reactive run), verify.
//   Per main-loop call, first match wins:
//     runaway      no call and no visible text, or a thinking-runaway signal follows (output cap hit in thinking)
//     malformed    no call parsed, extraction warned / unresolved-tool-call-guard follows (call written as text)
//     final        the run's last main-loop call, no call: the answer that shipped
//                  (split: answer-graded task = productive; artifact-graded task = answer round-trip, lever L8)
//     veto         no call, an answer-veto follows before the next call (exit gate block, stall/claim block,
//                  grounding "do not finalize" redirect, required-tool quota)
//     narration    no call, nothing vetoed it (prose, plan talk, loop guidance)
//     refused      every call it made was refused by a guard or never ran
//     duplicate    every executed call repeats an earlier identical successful call (rest refused)
//     failed       no call succeeded new work (errors, ENOENT, wrong language), mixed with dup/refused
//     productive   at least one call did needed new work
//   Per tool call: needed | duplicate | refused | failed | never-ran (issued, no tool-call-end, no guard named it).
//   Batchable miss (L2): a read-only call in call t whose string inputs all appear in the task text or in results
//   returned before call t-1, when call t-1 also made a tool call. It could have ridden in call t-1.
import { readFileSync, readdirSync, statSync, existsSync, writeFileSync } from "node:fs";
import { join, relative, basename } from "node:path";

const HERE = import.meta.dir;
const ROOT = join(HERE, "../../../..");
const BT = "packages/benchmarks/benchmark-traces";
const CORPORA: ReadonlyArray<{ name: string; dir: string; frontierResults?: string }> = [
  { name: "h3-release-head", dir: `${BT}/h3-release-head` },
  { name: "h3-release-head-14b", dir: `${BT}/h3-release-head-14b` },
  { name: "h3-finished-work", dir: `${BT}/h3-finished-work` },
  { name: "h3-finished-work-s5000", dir: `${BT}/h3-finished-work-s5000` },
  { name: "aoa-retry-seeded-on", dir: `${BT}/aoa-retry-seeded/on` },
  { name: "aoa-retry-seeded-off", dir: `${BT}/aoa-retry-seeded/off` },
  { name: "h3-claim-correction", dir: `${BT}/h3-claim-correction` },
  {
    name: "frontier-gemini-mcp",
    dir: "wiki/Research/Harness-Reports/2026-12-02-h3-merged-fixes/frontier/traces",
    frontierResults: "wiki/Research/Harness-Reports/2026-12-02-h3-merged-fixes/frontier/results.jsonl",
  },
];

type J = Record<string, unknown>;
type Ev = J & { kind: string; seq: number; iter: number; timestamp: number };
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const obj = (v: unknown): J => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as J) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function walk(d: string, out: string[] = []): string[] {
  if (!existsSync(d)) return out;
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (n.endsWith(".jsonl") && n !== "results.jsonl" && !p.includes("mock-logs")) out.push(p);
  }
  return out;
}

function readEvents(file: string): Ev[] {
  const out: Ev[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      out.push(JSON.parse(line) as Ev);
    } catch {
      // a run still being written can end on a partial line
    }
  }
  return out.sort((a, b) => num(a.seq) - num(b.seq));
}

// Read-only tools: never change the workspace or an external system.
const READ_ONLY = /^(file-read|recall|web-search|crypto-price|discover-tools|.*(search|fetch|get|list|read|query|find|retrieve).*)$/i;
const MUTATING = /(write|create|update|delete|append|move|comment|execute|post|send)/i;
const isReadOnly = (t: string): boolean => READ_ONLY.test(t) && !MUTATING.test(t.replace(/^.*\//, "").replace(/read/i, ""));
// Harness bookkeeping tools: a call whose only new work is one of these did no task work (reported, not waste).
const BOOKKEEPING = /^(todo|checklist|scratchpad.*|plan-update)$/;
const REFUSAL_TEXT = /^(⚠️ You have already called|Not written:|\[code-execute did not run)/;
const TRIVIAL_ARG_KEYS = new Set(["encoding", "language", "mode", "format", "limit"]);

type CallClass =
  | "productive" | "bookkeeping" | "final-answer" | "answer-roundtrip" | "veto" | "narration" | "malformed" | "runaway" | "empty"
  | "refused" | "duplicate" | "failed";
const WASTE_CLASSES: ReadonlySet<CallClass> = new Set(["veto", "narration", "malformed", "runaway", "empty", "refused", "duplicate", "failed"]);
type ToolClass = "needed" | "duplicate" | "refused" | "failed" | "never-ran";
type NonLoop = "planner" | "plan-step" | "plan-final-synthesis" | "terminal-synthesis" | "verify" | "other";

interface ThinkRow {
  idx: number;
  iter: number;
  cls: CallClass;
  tokIn: number;
  tokOut: number;
  thinkTok: number;
  runaway: boolean;
  ms: number;
  maxTokens: number;
  toolCalls: Array<{ name: string; cls: ToolClass; batchable: boolean; taskNamedRead: boolean; reason: string }>;
  sections: Record<string, number>;
  schemaTok: number;
  prefixShare: number | null; // actual stable-prefix share of this request vs the previous main-loop request
  prefixShareReordered: number | null; // if the volatile system part moved to the tail
  prefixShareReorderedStableTools: number | null; // plus a stable tool list
  prefixBreak: "first" | "system" | "tools" | "messages" | "none";
  staleResultTok: number;
  toolNames: string[];
  afterDeliverable: boolean;
}

interface RunRow {
  corpus: string;
  trace: string;
  model: string;
  task: string;
  strategy: string;
  grader: string;
  artifactGraded: boolean;
  solved: boolean | null;
  status: string;
  terminatedBy: string;
  wallMs: number;
  llmMs: number;
  toolMs: number;
  think: ThinkRow[];
  nonLoop: Array<{ kind: NonLoop; tokIn: number; tokOut: number; ms: number }>;
  harnessToolCalls: number; // tool calls run with no model call (plan-execute tool_call steps)
}

function lcp(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

function normPath(v: string, workDir: string): string {
  let s = v;
  if (workDir !== "" && s.startsWith(workDir)) s = s.slice(workDir.length);
  return s.replace(/^\/+/, "").replace(/^\.\//, "");
}

function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as J;
    return `{${Object.keys(o).sort().map((k) => `${k}:${canon(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

function stringArgs(args: J): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (TRIVIAL_ARG_KEYS.has(k)) continue;
    if (typeof v === "string" && v.length >= 2) out.push(v);
    else if (Array.isArray(v)) for (const x of v) if (typeof x === "string" && x.length >= 2) out.push(x);
  }
  return out;
}

function parseRun(file: string, corpus: string, frontier: Map<string, boolean>): RunRow | null {
  const ev = readEvents(file);
  const started = ev.find((e) => e.kind === "run-started");
  const completed = ev.find((e) => e.kind === "run-completed");
  if (started === undefined || completed === undefined) return null; // in-flight or truncated
  if (num(started.depth) > 0) return null; // sub-agent traces are counted through their parent
  const cfg = obj(started.config);
  const builder = obj(cfg.builder);
  const task = str(started.task);
  const graded = ev.find((e) => e.kind === "eval-graded");
  const grader = graded !== undefined ? str(graded.grader) : "frontier-write-log";
  const artifactGraded = grader.startsWith("verifiable") || grader === "frontier-write-log";
  const relTrace = relative(ROOT, file);
  let taskId = graded !== undefined ? str(graded.taskId) : "";
  if (taskId === "") taskId = relTrace.includes("mcp-auto") ? "mcp-auto" : relTrace.includes("mcp-discover") ? "mcp-discover" : "?";
  let solved: boolean | null = graded !== undefined ? graded.passed === true : null;
  if (graded === undefined) {
    const tag = relTrace.split("/").slice(-2, -1)[0] ?? "";
    solved = frontier.get(tag) ?? null;
  }
  const workDirMatch = /Working directory for this task: (\S+)/.exec(task);
  const workDir = workDirMatch !== null ? `${workDirMatch[1]}/` : "";

  const exchanges = ev.filter((e) => e.kind === "llm-exchange");
  const thinkEv = exchanges.filter((e) => e.purpose === "think");
  const thinkIdx = ev.map((e, i) => (e.kind === "llm-exchange" && e.purpose === "think" ? i : -1)).filter((i) => i >= 0);

  // Tool-call-end by model call id, in order.
  const endsByCall = new Map<string, Ev[]>();
  let harnessToolCalls = 0;
  let toolMs = 0;
  for (const e of ev) {
    if (e.kind !== "tool-call-end") continue;
    toolMs += num(e.durationMs);
    const id = str(e.llmCallId);
    if (id === "") {
      harnessToolCalls++;
      continue;
    }
    const list = endsByCall.get(id) ?? [];
    list.push(e);
    endsByCall.set(id, list);
  }

  // Known-input text for L1/L2: the task, then each call's results as they return.
  const taskText = task;
  const resultsByThink: string[] = [];
  const succeededCalls = new Set<string>();
  const writtenPaths = new Set<string>();
  let lastDeliverableIdx = -1;

  const think: ThinkRow[] = [];
  let prev: { sys: string; toolHash: string; msgs: string; toolChars: number } | null = null;
  for (let j = 0; j < thinkIdx.length; j++) {
    const i = thinkIdx[j]!;
    const x = ev[i]!;
    const nextI = j + 1 < thinkIdx.length ? thinkIdx[j + 1]! : ev.length;
    const between = ev.slice(i + 1, nextI);
    const resp = obj(x.response);
    const calls = arr(resp.toolCalls).map((c) => obj(c));
    const content = str(resp.content);
    const tokIn = num(resp.tokensIn);
    const tokOut = num(resp.tokensOut);
    const maxTokens = num(x.maxTokens);
    const visibleChars = content.length + JSON.stringify(calls).length * (calls.length > 0 ? 1 : 0);
    const thinkingChars = num(resp.thinkingChars);
    // Thinking tokens: the output not explained by visible text (3.5 chars per token), when the call thought at all.
    const visibleTok = Math.round(visibleChars / 3.5);
    // Only calls that report thinking count; thinking leaked into visible text (thinking off) is not counted here.
    const thinkTok = thinkingChars > 0 ? Math.max(0, tokOut - visibleTok) : 0;
    const runawaySignal = between.some((e) => e.kind === "harness-signal-injected" && e.origin === "thinking-runaway");
    const prevRow = think[j - 1];
    const runaway =
      runawaySignal ||
      (calls.length === 0 && maxTokens > 0 && tokOut >= 0.95 * maxTokens) ||
      // the recovery retry of a runaway in the same iteration that again made no call
      (calls.length === 0 && prevRow !== undefined && prevRow.runaway && prevRow.iter === x.iter);
    const empty = calls.length === 0 && content.trim() === "";

    // Tool calls of this model call.
    const ends = [...(endsByCall.get(str(x.callId)) ?? [])];
    const blocks = between.filter((e) => e.kind === "guard-fired" && (e.outcome === "block" || e.outcome === "redirect") && str(obj(e.metadata).toolName) !== "");
    const resultsThis: string[] = [];
    const toolCalls: ThinkRow["toolCalls"] = [];
    const known = taskText + "\n" + resultsByThink.slice(0, Math.max(0, j - 1)).join("\n");
    const prevMadeCall = j > 0 && think[j - 1] !== undefined && think[j - 1]!.toolCalls.length > 0;
    const pairs: Array<{ name: string; args: J; end: Ev | undefined }> = calls.map((c) => {
      const name = str(c.name);
      const k = ends.findIndex((e) => e.toolName === name);
      const end = k >= 0 ? ends.splice(k, 1)[0] : undefined;
      return { name, args: obj(c.arguments), end };
    });
    for (const e of ends) pairs.push({ name: str(e.toolName), args: obj(e.args), end: e }); // executed beyond the parsed list
    for (const p of pairs) {
      const key = `${p.name}|${canon(p.args)}`;
      let cls: ToolClass;
      let reason = "";
      if (p.end === undefined) {
        const guard = blocks.find((b) => obj(b.metadata).toolName === p.name);
        cls = guard !== undefined ? "refused" : "never-ran";
        reason = guard !== undefined ? `guard ${str(guard.guard)}${str(obj(guard.metadata).kind) !== "" ? `/${str(obj(guard.metadata).kind)}` : ""}` : "no end, no guard";
      } else if (p.end.ok !== true) {
        const err = str(p.end.error);
        cls = REFUSAL_TEXT.test(err) ? "refused" : "failed";
        reason = (workDir !== "" ? err.split(workDir.replace(/\/$/, "")).join("<wd>") : err)
          .replace(/\/\S*\/\.bench-run[^\s'"]*/g, "<wd>")
          .replace(/\d+ times/, "N times")
          .slice(0, 70);
      } else if (succeededCalls.has(key)) {
        cls = "duplicate";
      } else {
        cls = "needed";
      }
      if (p.end !== undefined && p.end.ok === true) {
        succeededCalls.add(key);
        resultsThis.push(str(p.end.result));
        if (!isReadOnly(p.name) && cls === "needed") lastDeliverableIdx = j;
        const path = str(p.args.path);
        if (!isReadOnly(p.name) && path !== "") writtenPaths.add(normPath(path, workDir));
      }
      const sArgs = stringArgs(p.args).map((v) => normPath(v, workDir));
      const readOnly = isReadOnly(p.name);
      const target = normPath(str(p.args.path), workDir);
      const notOwnOutput = target === "" || !writtenPaths.has(target) || cls !== "needed";
      const inputsKnown = sArgs.length > 0 && sArgs.every((v) => known.includes(v));
      const batchable = readOnly && j > 0 && prevMadeCall && inputsKnown && notOwnOutput && cls === "needed";
      const taskNamedRead = readOnly && p.name === "file-read" && cls === "needed" && target !== "" && taskText.includes(target);
      toolCalls.push({ name: p.name, cls, batchable, taskNamedRead, reason });
    }
    resultsByThink.push(resultsThis.join("\n"));

    // Main-loop call class.
    let cls: CallClass;
    const isLast = j === thinkIdx.length - 1;
    const answerViaTool = calls.length > 0 && calls.every((c) => str(c.name) === "final-answer");
    const nonAnswerCalls = toolCalls.filter((t) => t.name !== "final-answer");
    const vetoAfter = between.some(
      (e) =>
        (e.kind === "guard-fired" &&
          ((e.outcome === "block" &&
            ["exit_gate", "stall_deliverable", "unverified_execution_claim", "deliverable_decision", "strategy_delivery_gate", "dispatcher_early_stop", "ri-early-stop"].includes(str(e.guard))))) ||
        (e.kind === "harness-signal-injected" &&
          /applyGroundedTerminalGate|runner\.ts:8(75|97)|repeated-identical-failure|exit-gate-answer-turn/.test(str(e.origin))),
    );
    const malformedAfter = between.some(
      (e) => (e.kind === "guard-fired" && e.guard === "tool_call_extracted" && e.outcome === "warn") || (e.kind === "harness-signal-injected" && e.origin === "unresolved-tool-call-guard"),
    );
    if (runaway && nonAnswerCalls.length === 0) cls = "runaway";
    else if (empty) cls = "empty";
    else if (nonAnswerCalls.length === 0 && (calls.length === 0 || answerViaTool)) {
      if (isLast) cls = artifactGraded ? "answer-roundtrip" : "final-answer";
      else if (malformedAfter) cls = "malformed";
      else if (vetoAfter) cls = "veto";
      else cls = "narration";
    } else {
      const c = nonAnswerCalls.map((t) => t.cls);
      const neededNames = nonAnswerCalls.filter((t) => t.cls === "needed").map((t) => t.name);
      if (neededNames.length > 0 && neededNames.every((n) => BOOKKEEPING.test(n))) cls = "bookkeeping";
      else if (c.some((k) => k === "needed")) cls = "productive";
      else if (c.every((k) => k === "refused" || k === "never-ran")) cls = "refused";
      else if (c.every((k) => k === "duplicate" || k === "refused" || k === "never-ran")) cls = "duplicate";
      else cls = "failed";
    }

    // Prompt composition (trace estimates) and prefix stability (wire order: system, tools, messages).
    const ctx = obj(x.context);
    const sections: Record<string, number> = {};
    for (const s of arr(ctx.sections)) {
      const so = obj(s);
      sections[str(so.section)] = (sections[str(so.section)] ?? 0) + num(so.tokens);
    }
    const ts = obj(x.toolSchemas);
    const toolList = arr(ts.tools).map(obj);
    const schemaTok = toolList.reduce((a, t) => a + num(t.tokens), 0);
    const toolChars = toolList.reduce((a, t) => a + num(t.wireChars), 0);
    const sys = str(x.systemPrompt);
    const msgsArr = arr(x.messages);
    const msgs = JSON.stringify(msgsArr);
    const toolHash = str(ts.hash) !== "" ? str(ts.hash) : str(x.toolSurfaceHash);
    const total = sys.length + toolChars + msgs.length;
    let prefixShare: number | null = null;
    let prefixShareReordered: number | null = null;
    let prefixShareReorderedStableTools: number | null = null;
    let prefixBreak: ThinkRow["prefixBreak"] = "first";
    if (prev !== null && total > 0) {
      const sysL = lcp(prev.sys, sys);
      const msgL = lcp(prev.msgs, msgs);
      const sameSys = sysL === sys.length && sysL === prev.sys.length;
      const sameTools = prev.toolHash === toolHash;
      let actual: number;
      if (!sameSys) {
        actual = sysL;
        prefixBreak = "system";
      } else if (!sameTools) {
        actual = sys.length;
        prefixBreak = "tools";
      } else {
        actual = sys.length + toolChars + msgL;
        prefixBreak = msgL === msgs.length ? "none" : "messages";
      }
      // Reordered: the part of the system prompt that changed moves to the tail; what stays stable is
      // the common prefix plus the common suffix of the two system prompts.
      let suf = 0;
      while (suf < Math.min(prev.sys.length, sys.length) - sysL && prev.sys.charCodeAt(prev.sys.length - 1 - suf) === sys.charCodeAt(sys.length - 1 - suf)) suf++;
      const sysStable = sameSys ? sys.length : sysL + suf;
      const reordered = sysStable + (sameTools ? toolChars + msgL : 0);
      const reorderedStable = sysStable + toolChars + msgL;
      prefixShare = actual / total;
      prefixShareReordered = Math.max(actual, reordered) / total;
      prefixShareReorderedStableTools = Math.max(actual, reorderedStable) / total;
    }
    prev = { sys, toolHash, msgs, toolChars };

    // Stale tool results: tool messages from before the last assistant message (older than one call).
    let lastAssistant = -1;
    msgsArr.forEach((m, k) => {
      if (obj(m).role === "assistant") lastAssistant = k;
    });
    let staleChars = 0;
    msgsArr.forEach((m, k) => {
      const mo = obj(m);
      if (mo.role === "tool" && k < lastAssistant) staleChars += JSON.stringify(mo.content ?? "").length;
    });
    const textChars = sys.length + msgs.length;
    const textTokIn = Math.max(0, tokIn - schemaTok);
    const staleResultTok = textChars > 0 ? Math.round((staleChars / textChars) * textTokIn) : 0;

    think.push({
      idx: j,
      iter: x.iter,
      cls,
      tokIn,
      tokOut,
      thinkTok,
      runaway,
      ms: num(resp.durationMs),
      maxTokens,
      toolCalls,
      sections,
      schemaTok,
      prefixShare,
      prefixShareReordered,
      prefixShareReorderedStableTools,
      prefixBreak,
      staleResultTok,
      toolNames: arr(x.toolSchemaNames).map(str),
      afterDeliverable: false,
    });
  }
  for (const t of think) t.afterDeliverable = lastDeliverableIdx >= 0 && t.idx > lastDeliverableIdx;

  const nonLoop: RunRow["nonLoop"] = exchanges
    .filter((e) => e.purpose !== "think")
    .map((e) => {
      const r = obj(e.response);
      const first = str(obj(arr(e.messages)[0]).content);
      let kind: NonLoop = "other";
      if (e.requestKind === "completeStructured") kind = "planner";
      else if (e.purpose === "verify") kind = "verify";
      else if (e.purpose === "synthesize") {
        if (str(builder.strategy).startsWith("plan-execute")) kind = first.startsWith("OVERALL GOAL") ? "plan-step" : "plan-final-synthesis";
        else kind = "terminal-synthesis";
      }
      return { kind, tokIn: num(r.tokensIn), tokOut: num(r.tokensOut), ms: num(r.durationMs) };
    });
  const llmMs = exchanges.reduce((a, e) => a + num(obj(e.response).durationMs), 0);
  return {
    corpus,
    trace: relTrace,
    model: str(started.model),
    task: taskId,
    strategy: str(builder.strategy),
    grader,
    artifactGraded,
    solved,
    status: str(completed.status),
    terminatedBy: str(completed.terminatedBy),
    wallMs: num(completed.timestamp) - num(started.timestamp),
    llmMs,
    toolMs,
    think,
    nonLoop,
    harnessToolCalls,
  };
}

// ---------- collect ----------
// Pinned corpus: h3-claim-correction was still being written when the report was cut. included-traces.txt lists
// the complete runs the report used; without --refresh only those are read, so the numbers reproduce.
const PIN = join(HERE, "included-traces.txt");
const refresh = process.argv.includes("--refresh") || !existsSync(PIN);
const pinned = refresh ? null : new Set(readFileSync(PIN, "utf8").split("\n").filter((l) => l !== ""));
const runs: RunRow[] = [];
for (const c of CORPORA) {
  const frontier = new Map<string, boolean>();
  if (c.frontierResults !== undefined && existsSync(join(ROOT, c.frontierResults))) {
    for (const line of readFileSync(join(ROOT, c.frontierResults), "utf8").split("\n")) {
      if (line.trim() === "") continue;
      const r = JSON.parse(line) as J;
      frontier.set(str(r.tag), r.failed !== true && r.writeOk === true);
    }
  }
  for (const f of walk(join(ROOT, c.dir))) {
    if (pinned !== null && !pinned.has(relative(ROOT, f))) continue;
    const r = parseRun(f, c.name, frontier);
    if (r !== null) runs.push(r);
  }
}
if (refresh) writeFileSync(PIN, runs.map((r) => r.trace).join("\n") + "\n");

// ---------- aggregate ----------
const tierOf = (r: RunRow): string => r.model;
const tiers = [...new Set(runs.map(tierOf))].sort();
const lines: string[] = [];
const out: Record<string, unknown> = {};
const pct = (a: number, b: number): string => (b > 0 ? `${((100 * a) / b).toFixed(1)}%` : "n/a");
const k = (n: number): string => (Math.abs(n) >= 10000 ? `${(n / 1000).toFixed(1)}K` : `${Math.round(n)}`);
const sec = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;
const sum = <T>(xs: T[], f: (x: T) => number): number => xs.reduce((a, x) => a + f(x), 0);
const callTok = (t: ThinkRow): number => t.tokIn + t.tokOut;

// Decode / prefill rates per tier: least squares ms = a + b*tokIn + c*tokOut over main-loop calls.
function fitRates(rows: ThinkRow[]): { a: number; b: number; c: number } {
  const X = rows.filter((t) => t.ms > 0 && t.tokIn > 0).map((t) => [1, t.tokIn, t.tokOut, t.ms] as const);
  const M = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const v = [0, 0, 0];
  for (const r of X) {
    for (let p = 0; p < 3; p++) {
      v[p]! += r[p]! * r[3];
      for (let q = 0; q < 3; q++) M[p]![q]! += r[p]! * r[q]!;
    }
  }
  // Gaussian elimination.
  const A = M.map((row, i) => [...row, v[i]!]);
  for (let p = 0; p < 3; p++) {
    let piv = p;
    for (let q = p + 1; q < 3; q++) if (Math.abs(A[q]![p]!) > Math.abs(A[piv]![p]!)) piv = q;
    [A[p], A[piv]] = [A[piv]!, A[p]!];
    if (Math.abs(A[p]![p]!) < 1e-9) return { a: 0, b: 0, c: 0 };
    for (let q = 0; q < 3; q++) {
      if (q === p) continue;
      const f = A[q]![p]! / A[p]![p]!;
      for (let s = p; s < 4; s++) A[q]![s]! -= f * A[p]![s]!;
    }
  }
  return { a: A[0]![3]! / A[0]![0]!, b: A[1]![3]! / A[1]![1]!, c: A[2]![3]! / A[2]![2]! };
}

const CLASS_ORDER: CallClass[] = ["productive", "bookkeeping", "final-answer", "answer-roundtrip", "narration", "veto", "malformed", "runaway", "empty", "refused", "duplicate", "failed"];
const NONLOOP_ORDER: NonLoop[] = ["planner", "plan-step", "plan-final-synthesis", "terminal-synthesis", "verify", "other"];

lines.push("# Efficiency waste census (zero-token). Generated by census.ts; do not hand-edit.");
lines.push("");
lines.push("## Corpus");
const corpusRows: string[] = [];
for (const c of CORPORA) {
  const rs = runs.filter((r) => r.corpus === c.name);
  if (rs.length === 0) continue;
  const models = [...new Set(rs.map((r) => r.model))].join(", ");
  corpusRows.push(`| ${c.name} | ${rs.length} | ${models} |`);
}
lines.push("| corpus | complete runs | models |", "|---|---|---|", ...corpusRows, "");
lines.push(
  "## Summary per tier",
  "| tier | runs | solved | model calls per solved | tokens per solved | model wall per solved | waste share of calls | of tokens | of model wall |",
  "|---|---|---|---|---|---|---|---|---|",
);
const summaryAt = lines.length;
const summaryRows: string[] = [];
lines.push("");

for (const tier of tiers) {
  const rs = runs.filter((r) => tierOf(r) === tier);
  const th = rs.flatMap((r) => r.think);
  const nl = rs.flatMap((r) => r.nonLoop);
  const solved = rs.filter((r) => r.solved === true).length;
  const totTok = sum(th, callTok) + sum(nl, (n) => n.tokIn + n.tokOut);
  const totMs = sum(th, (t) => t.ms) + sum(nl, (n) => n.ms);
  const wall = sum(rs, (r) => r.wallMs);
  const rates = fitRates(th);
  const T: Record<string, unknown> = { runs: rs.length, solved, thinkCalls: th.length, nonLoopCalls: nl.length, totTok, llmMs: totMs, wallMs: wall, rates };
  lines.push(`## Tier ${tier}`);
  lines.push(
    `runs ${rs.length}, solved ${solved}; main-loop calls ${th.length} (${(th.length / rs.length).toFixed(2)}/run), non-loop calls ${nl.length}; ` +
      `model tokens ${k(totTok)} (${k(totTok / Math.max(1, solved))}/solved); model wall ${sec(totMs)}, run wall ${sec(wall)} ` +
      `(${sec(wall / Math.max(1, solved))}/solved); tool time ${sec(sum(rs, (r) => r.toolMs))}`,
  );
  lines.push(`fit ms = ${rates.a.toFixed(0)} + ${rates.b.toFixed(3)}*tokIn + ${rates.c.toFixed(2)}*tokOut (main-loop calls)`);
  lines.push("");
  lines.push("| call class | calls | share of calls | tokens | share of tokens | model wall | share of wall |", "|---|---|---|---|---|---|---|");
  const byClass: Record<string, unknown> = {};
  for (const c of CLASS_ORDER) {
    const xs = th.filter((t) => t.cls === c);
    if (xs.length === 0) continue;
    const tok = sum(xs, callTok);
    const ms = sum(xs, (t) => t.ms);
    byClass[c] = { calls: xs.length, tok, ms };
    lines.push(`| ${c}${WASTE_CLASSES.has(c) ? " (waste)" : ""} | ${xs.length} | ${pct(xs.length, th.length + nl.length)} | ${k(tok)} | ${pct(tok, totTok)} | ${sec(ms)} | ${pct(ms, totMs)} |`);
  }
  for (const c of NONLOOP_ORDER) {
    const xs = nl.filter((n) => n.kind === c);
    if (xs.length === 0) continue;
    const tok = sum(xs, (n) => n.tokIn + n.tokOut);
    const ms = sum(xs, (n) => n.ms);
    byClass[`nonloop:${c}`] = { calls: xs.length, tok, ms };
    lines.push(`| non-loop: ${c} | ${xs.length} | ${pct(xs.length, th.length + nl.length)} | ${k(tok)} | ${pct(tok, totTok)} | ${sec(ms)} | ${pct(ms, totMs)} |`);
  }
  const waste = th.filter((t) => WASTE_CLASSES.has(t.cls));
  const overhead = nl.filter((n) => n.kind === "planner" || n.kind === "terminal-synthesis" || n.kind === "verify");
  const wasteTok = sum(waste, callTok) + sum(overhead, (n) => n.tokIn + n.tokOut);
  const wasteMs = sum(waste, (t) => t.ms) + sum(overhead, (n) => n.ms);
  lines.push(
    `| **waste total** (waste classes + planner/terminal-synthesis/verify) | ${waste.length + overhead.length} | ${pct(waste.length + overhead.length, th.length + nl.length)} | ${k(wasteTok)} | ${pct(wasteTok, totTok)} | ${sec(wasteMs)} | ${pct(wasteMs, totMs)} |`,
  );
  T.byClass = byClass;
  T.waste = { calls: waste.length + overhead.length, tok: wasteTok, ms: wasteMs };
  const sv = Math.max(1, solved);
  summaryRows.push(
    `| ${tier} | ${rs.length} | ${solved} | ${((th.length + nl.length) / sv).toFixed(1)} | ${k(totTok / sv)} | ${sec(totMs / sv)} | ` +
      `${pct(waste.length + overhead.length, th.length + nl.length)} | ${pct(wasteTok, totTok)} | ${pct(wasteMs, totMs)} |`,
  );

  // Solved vs failed runs: waste share.
  const ws = (sub: RunRow[]): string => {
    const t2 = sub.flatMap((r) => r.think);
    const all = sum(t2, callTok);
    return `${sub.length} runs, ${(t2.length / Math.max(1, sub.length)).toFixed(1)} calls/run, waste ${pct(sum(t2.filter((t) => WASTE_CLASSES.has(t.cls)), callTok), all)} of main-loop tokens`;
  };
  lines.push("", `solved: ${ws(rs.filter((r) => r.solved === true))}; not solved: ${ws(rs.filter((r) => r.solved !== true))}`);

  // Tool calls.
  const tc = th.flatMap((t) => t.toolCalls);
  const tcls: Record<string, number> = {};
  for (const t of tc) tcls[t.cls] = (tcls[t.cls] ?? 0) + 1;
  const batchable = tc.filter((t) => t.batchable).length;
  lines.push(
    "",
    `tool calls ${tc.length} (+${sum(rs, (r) => r.harnessToolCalls)} run by the harness without a model call): ` +
      Object.entries(tcls)
        .sort((a, b) => b[1] - a[1])
        .map(([c, n]) => `${c} ${n} (${pct(n, tc.length)})`)
        .join(", ") +
      `; batchable misses ${batchable} (${pct(batchable, tc.length)})`,
  );
  const reasons = new Map<string, number>();
  for (const t of tc) if (t.cls === "refused" || t.cls === "failed" || t.cls === "never-ran") reasons.set(`${t.cls} ${t.name}: ${t.reason}`, (reasons.get(`${t.cls} ${t.name}: ${t.reason}`) ?? 0) + 1);
  lines.push(
    "top refused/failed/never-ran reasons: " +
      [...reasons]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([r, n]) => `${n}x ${r}`)
        .join(" | "),
  );
  const parallel = th.filter((t) => t.toolCalls.length > 1).length;
  const withCalls = th.filter((t) => t.toolCalls.length > 0).length;
  lines.push(`calls with tools ${withCalls}; with >1 tool call ${parallel} (${pct(parallel, withCalls)}); mean tools per tool-making call ${(tc.length / Math.max(1, withCalls)).toFixed(2)}`);
  T.toolCalls = { total: tc.length, byClass: tcls, batchable, parallelCalls: parallel, callsWithTools: withCalls };

  // Prompt composition.
  const secNames = ["environment", "persona", "goal", "other", "task", "history", "tool-results", "standing-frame", "guidance"];
  const withCtx = th.filter((t) => Object.keys(t.sections).length > 0);
  if (withCtx.length > 0) {
    const parts = secNames.map((s) => `${s} ${Math.round(sum(withCtx, (t) => t.sections[s] ?? 0) / withCtx.length)}`);
    lines.push(
      `prompt per main-loop call (trace estimates, mean over ${withCtx.length}): ${parts.join(", ")}, schemas ${Math.round(sum(withCtx, (t) => t.schemaTok) / withCtx.length)}; ` +
        `provider tokensIn mean ${Math.round(sum(withCtx, (t) => t.tokIn) / withCtx.length)}`,
    );
  }
  // Prefix stability.
  const pairs = th.filter((t) => t.prefixShare !== null);
  const brk: Record<string, number> = {};
  for (const t of pairs) brk[t.prefixBreak] = (brk[t.prefixBreak] ?? 0) + 1;
  const wIn = sum(pairs, (t) => t.tokIn);
  const shareW = (f: (t: ThinkRow) => number | null): number => sum(pairs, (t) => (f(t) ?? 0) * t.tokIn) / Math.max(1, wIn);
  const pNow = shareW((t) => t.prefixShare);
  const pRe = shareW((t) => t.prefixShareReordered);
  const pReS = shareW((t) => t.prefixShareReorderedStableTools);
  lines.push(
    `prefix stability over ${pairs.length} consecutive main-loop pairs (tokensIn-weighted): now ${(100 * pNow).toFixed(1)}%, ` +
      `volatile system text moved to tail ${(100 * pRe).toFixed(1)}%, plus stable tool list ${(100 * pReS).toFixed(1)}%; first break: ` +
      Object.entries(brk)
        .map(([b, n]) => `${b} ${n}`)
        .join(", "),
  );
  T.prefix = { pairs: pairs.length, now: pNow, reordered: pRe, reorderedStableTools: pReS, breaks: brk, pairTokIn: wIn };
  // What changed in the tool list when the tools broke the prefix.
  const diffs = new Map<string, number>();
  for (const r of rs) {
    for (let q = 1; q < r.think.length; q++) {
      const t = r.think[q]!;
      if (t.prefixBreak !== "tools") continue;
      const a = new Set(r.think[q - 1]!.toolNames);
      const b = new Set(t.toolNames);
      const add = [...b].filter((n) => !a.has(n)).map((n) => `+${n}`);
      const del = [...a].filter((n) => !b.has(n)).map((n) => `-${n}`);
      const key = [...add, ...del].join(" ") || "same names, schema changed";
      diffs.set(key, (diffs.get(key) ?? 0) + 1);
    }
  }
  lines.push(
    `tool-list changes behind the tools breaks: ${[...diffs].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([d, n]) => `${n}x ${d}`).join(" | ")}`,
  );

  // Thinking.
  const thinkTok = sum(th, (t) => t.thinkTok);
  const outTok = sum(th, (t) => t.tokOut);
  const runaways = th.filter((t) => t.runaway);
  const capOver = (cap: number): number => sum(th, (t) => Math.max(0, t.thinkTok - cap));
  lines.push(
    `thinking ~${k(thinkTok)} of ${k(outTok)} main-loop output tokens (${pct(thinkTok, outTok)}); of all main-loop tokens ${pct(thinkTok, sum(th, callTok))}; ` +
      `runaway calls ${runaways.length} (${k(sum(runaways, callTok))} tok, ${sec(sum(runaways, (t) => t.ms))}); ` +
      `thinking above cap: 1024 ${k(capOver(1024))}, 2048 ${k(capOver(2048))}, 4096 ${k(capOver(4096))}`,
  );
  const thinkSolved = rs.filter((r) => r.solved === true).flatMap((r) => r.think);
  const thinkFailed = rs.filter((r) => r.solved !== true).flatMap((r) => r.think);
  lines.push(
    `mean thinking per main-loop call: solved runs ${Math.round(sum(thinkSolved, (t) => t.thinkTok) / Math.max(1, thinkSolved.length))}, not solved ${Math.round(sum(thinkFailed, (t) => t.thinkTok) / Math.max(1, thinkFailed.length))}`,
  );
  T.thinking = { thinkTok, outTok, runaways: runaways.length, runawayTok: sum(runaways, callTok), runawayMs: sum(runaways, (t) => t.ms), over1024: capOver(1024), over2048: capOver(2048), over4096: capOver(4096) };

  // ---------- levers ----------
  // L1: first main-loop call whose every tool call is a needed read of a task-named file: removable by prefetch.
  const l1Runs = rs.filter((r) => {
    const t0 = r.think[0];
    return t0 !== undefined && t0.toolCalls.length > 0 && t0.toolCalls.every((t) => t.taskNamedRead);
  });
  const l1Calls = l1Runs.map((r) => r.think[0]!);
  const taskNamedReads = tc.filter((t) => t.taskNamedRead).length;
  const firstCallReads = rs.filter((r) => (r.think[0]?.toolCalls ?? []).some((t) => t.taskNamedRead)).length;
  // L2: calls whose every tool call is a batchable miss.
  const l2Calls = th.filter((t) => t.toolCalls.length > 0 && t.toolCalls.every((x) => x.batchable));
  // L7: solved artifact runs, calls after the last needed mutating call, excluding the final answer.
  const art = rs.filter((r) => r.artifactGraded && r.solved === true);
  const l7 = art.flatMap((r) => r.think.filter((t) => t.afterDeliverable && t.cls !== "answer-roundtrip"));
  const l7mix = new Map<string, number>();
  for (const t of l7) l7mix.set(t.cls, (l7mix.get(t.cls) ?? 0) + 1);
  // L8: the final answer call on artifact-graded runs, plus plan final synthesis.
  const l8 = th.filter((t) => t.cls === "answer-roundtrip");
  const l8nl = nl.filter((n) => n.kind === "plan-final-synthesis");
  // L6: planner, terminal synthesis, verify.
  // L9: stale tool-result tokens re-sent.
  const stale = sum(th, (t) => t.staleResultTok);
  const tokPerSolved = (x: number): string => k(x / Math.max(1, solved));
  const lever = (id: string, calls: number, tok: number, ms: number, note: string): void => {
    lines.push(`| ${id} | ${calls} | ${k(tok)} | ${pct(tok, totTok)} | ${tokPerSolved(tok)} | ${sec(ms)} | ${pct(ms, totMs)} | ${note} |`);
    (T.levers as Record<string, unknown>)[id] = { calls, tok, ms };
  };
  T.levers = {};
  lines.push("", "| lever | calls removable | tokens | share of tokens | tokens per solved | model wall | share of wall | basis |", "|---|---|---|---|---|---|---|---|");
  lever("L1 prefetch task-named inputs", l1Calls.length, sum(l1Calls, callTok), sum(l1Calls, (t) => t.ms), `${l1Runs.length}/${rs.length} runs open with only task-named reads; ${firstCallReads} runs read a task-named file in call 1; ${taskNamedReads} task-named reads in all`);
  lever("L2 batch independent reads", l2Calls.length, sum(l2Calls, callTok), sum(l2Calls, (t) => t.ms), `${batchable} batchable read calls in ${l2Calls.length} model calls that held nothing else`);
  const runawayRetryTok = sum(runaways, callTok);
  lever("L5 thinking cap 2048 (+ runaway calls)", runaways.length, capOver(2048) + runawayRetryTok, sum(runaways, (t) => t.ms) + capOver(2048) * rates.c, "excess thinking tokens above 2048 per call, plus whole runaway calls; wall via fitted decode rate");
  const ov = overhead;
  lever("L6 deterministic overhead calls", ov.length, sum(ov, (n) => n.tokIn + n.tokOut), sum(ov, (n) => n.ms), ov.map((n) => n.kind).reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>()).size > 0 ? [...ov.map((n) => n.kind).reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>())].map(([a, b]) => `${a} ${b}`).join(", ") : "none");
  lever("L7 finish when deliverables exist", l7.length, sum(l7, callTok), sum(l7, (t) => t.ms), `solved artifact runs: calls after the last needed mutating call, by class: ${[...l7mix].map(([a, b]) => `${a} ${b}`).join(", ") || "none"}`);
  lever("L8 answer round-trip", l8.length + l8nl.length, sum(l8, callTok) + sum(l8nl, (n) => n.tokIn + n.tokOut), sum(l8, (t) => t.ms) + sum(l8nl, (n) => n.ms), "final answer call on artifact-graded runs + plan final synthesis");
  const prefixTok = sum(pairs, (t) => ((t.prefixShareReordered ?? 0) - (t.prefixShare ?? 0)) * t.tokIn);
  const prefixTokS = sum(pairs, (t) => ((t.prefixShareReorderedStableTools ?? 0) - (t.prefixShare ?? 0)) * t.tokIn);
  // Prefill wall is not estimated: the fitted per-input-token coefficient is <= 0 on every tier (prefill time is
  // below the noise of whole-call durations), so L3 and L9 wall reads 0 here, not "measured zero".
  lever("L3 stable prefix (prefill tokens newly cacheable)", 0, prefixTok, 0, `with stable tool list too: ${k(prefixTokS)} tok; prefill tokens, not billed on Ollama; wall not resolvable`);
  lever("L9 compact stale tool results", 0, stale, 0, "tool results older than the previous call, re-sent each call (input tokens); wall not resolvable");
  lines.push("");
  // Lever detail: floors, composition and where each lever's calls sit.
  const noThink = (xs: ThinkRow[]): number => sum(xs, (t) => t.tokIn + t.tokOut - t.thinkTok);
  lines.push(
    `L1 floor (removed call's input + visible output, its thinking assumed to move to the next call): ${k(noThink(l1Calls))} tok; ` +
      `tasks: ${[...l1Runs.reduce((m, r) => m.set(r.task, (m.get(r.task) ?? 0) + 1), new Map<string, number>())].map(([a, b]) => `${a} ${b}`).join(", ")}`,
  );
  lines.push(
    `L8 answer calls: mean ${Math.round(sum(l8, (t) => t.tokOut) / Math.max(1, l8.length))} output tok, of which thinking ${Math.round(sum(l8, (t) => t.thinkTok) / Math.max(1, l8.length))}; ` +
      `mean ${sec(sum(l8, (t) => t.ms) / Math.max(1, l8.length))} per call; thinking-off answer floor would keep ${k(noThink(l8))} of ${k(sum(l8, callTok))} tok ` +
      `and save ~${sec(sum(l8, (t) => t.thinkTok) * rates.c)} of model wall (${pct(sum(l8, (t) => t.thinkTok) * rates.c, totMs)}, fitted decode rate)`,
  );
  const l7tasks = new Map<string, number>();
  for (const r of art) for (const t of r.think) if (t.afterDeliverable && t.cls !== "answer-roundtrip") l7tasks.set(r.task, (l7tasks.get(r.task) ?? 0) + 1);
  lines.push(`L7 calls by task: ${[...l7tasks].map(([a, b]) => `${a} ${b}`).join(", ") || "none"}`);
  const firstCls = new Map<string, number>();
  for (const r of rs) if (r.think[0] !== undefined) firstCls.set(r.think[0].cls, (firstCls.get(r.think[0].cls) ?? 0) + 1);
  lines.push(`first main-loop call class: ${[...firstCls].sort((a, b) => b[1] - a[1]).map(([a, b]) => `${a} ${b}`).join(", ")}`);
  // Runaway early abort: a runaway call stopped once thinking reaches 2048 tokens, then the existing retry.
  const runawayAbort = sum(runaways, (t) => Math.max(0, t.tokOut - 2048));
  lines.push(`runaway early-abort at 2048 output tokens would save ${k(runawayAbort)} tok, ~${sec(runawayAbort * rates.c)} (fitted decode rate ${rates.c.toFixed(2)} ms/tok)`);
  // Falsifier for a hard thinking cap: long-thinking calls that were not runaways and sat in solved runs.
  for (const cap of [2048, 4096]) {
    const solvedLong = rs.filter((r) => r.solved === true).flatMap((r) => r.think.filter((t) => !t.runaway && t.thinkTok > cap));
    const allLong = th.filter((t) => !t.runaway && t.thinkTok > cap);
    lines.push(`non-runaway calls thinking > ${cap} tok: ${allLong.length} (${solvedLong.length} in solved runs; classes ${[...allLong.reduce((m, t) => m.set(t.cls, (m.get(t.cls) ?? 0) + 1), new Map<string, number>())].map(([a, b]) => `${a} ${b}`).join(", ") || "-"})`);
  }
  const batchTaskNamed = tc.filter((t) => t.batchable && t.taskNamedRead).length;
  lines.push(`batchable misses that are task-named reads (L1 covers them): ${batchTaskNamed} of ${batchable}`);
  lines.push("");
  out[tier] = T;
}

// Per-task view (all tiers): calls per run and waste share, to locate where waste concentrates.
lines.splice(summaryAt, 0, ...summaryRows);
// Per corpus x tier: the act-or-answer arms (aoa-retry-seeded on/off) are a ready A/B for the no-call classes.
lines.push(
  "## Per corpus and tier",
  "| corpus | tier | runs | solved | main-loop calls/run | tokens per solved | model wall per solved | waste share of main-loop tokens | no-call waste calls/run (narration+empty+veto+malformed+runaway) |",
  "|---|---|---|---|---|---|---|---|---|",
);
for (const c of CORPORA) {
  for (const tier of tiers) {
    const rs = runs.filter((r) => r.corpus === c.name && tierOf(r) === tier);
    if (rs.length === 0) continue;
    const th = rs.flatMap((r) => r.think);
    const nl = rs.flatMap((r) => r.nonLoop);
    const sv = Math.max(1, rs.filter((r) => r.solved === true).length);
    const noCall = th.filter((t) => ["narration", "empty", "veto", "malformed", "runaway"].includes(t.cls)).length;
    lines.push(
      `| ${c.name} | ${tier} | ${rs.length} | ${rs.filter((r) => r.solved === true).length} | ${(th.length / rs.length).toFixed(2)} | ` +
        `${k((sum(th, callTok) + sum(nl, (n) => n.tokIn + n.tokOut)) / sv)} | ${sec((sum(th, (t) => t.ms) + sum(nl, (n) => n.ms)) / sv)} | ` +
        `${pct(sum(th.filter((t) => WASTE_CLASSES.has(t.cls)), callTok), sum(th, callTok))} | ${(noCall / rs.length).toFixed(2)} |`,
    );
  }
}
lines.push("");
lines.push("## Per task (all tiers)", "| task | runs | solved | main-loop calls/run | model tokens/run | model wall/run | waste share of main-loop tokens | top waste class |", "|---|---|---|---|---|---|---|---|");
for (const task of [...new Set(runs.map((r) => r.task))].sort()) {
  const rs = runs.filter((r) => r.task === task);
  const th = rs.flatMap((r) => r.think);
  const all = sum(th, callTok);
  const byC = new Map<string, number>();
  for (const t of th) if (WASTE_CLASSES.has(t.cls)) byC.set(t.cls, (byC.get(t.cls) ?? 0) + callTok(t));
  const top = [...byC].sort((a, b) => b[1] - a[1])[0];
  lines.push(
    `| ${task} | ${rs.length} | ${rs.filter((r) => r.solved === true).length} | ${(th.length / rs.length).toFixed(1)} | ` +
      `${k((all + sum(rs.flatMap((r) => r.nonLoop), (n) => n.tokIn + n.tokOut)) / rs.length)} | ` +
      `${sec((sum(th, (t) => t.ms) + sum(rs.flatMap((r) => r.nonLoop), (n) => n.ms)) / rs.length)} | ${pct(sum([...byC.values()], (x) => x), all)} | ${top !== undefined ? `${top[0]} ${pct(top[1], all)}` : "-"} |`,
  );
}

writeFileSync(join(HERE, "census.txt"), lines.join("\n") + "\n");
writeFileSync(join(HERE, "census.json"), JSON.stringify(out, null, 1) + "\n");
writeFileSync(
  join(HERE, "runs.jsonl"),
  runs
    .map((r) =>
      JSON.stringify({
        corpus: r.corpus,
        trace: r.trace,
        model: r.model,
        task: r.task,
        solved: r.solved,
        status: r.status,
        terminatedBy: r.terminatedBy,
        wallMs: r.wallMs,
        calls: r.think.map((t) => `${t.cls}${t.toolCalls.length > 0 ? `[${t.toolCalls.map((x) => `${x.name}:${x.cls}${x.batchable ? "*" : ""}`).join(",")}]` : ""}`),
        nonLoop: r.nonLoop.map((n) => n.kind),
      }),
    )
    .join("\n") + "\n",
);
console.log(lines.join("\n"));
