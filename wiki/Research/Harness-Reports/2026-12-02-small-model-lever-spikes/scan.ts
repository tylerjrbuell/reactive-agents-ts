// Zero-token lever spike scan (L1 stall rate, L2 read-only-turn tokens, S1 duplicate re-reads).
// Read-only: walks local trace corpora, prints aggregate JSON. Run from the repo root:
//   bun wiki/Research/Harness-Reports/2026-12-02-small-model-lever-spikes/scan.ts > /tmp/out.json
// Corpora: packages/benchmarks/benchmark-traces/{*.jsonl,h3*} (not h3-v020-rc, a live mission's dir),
// the 2026-12-02-small-model-regression results-* dirs, and ~/.reactive-agents/traces (Cortex runs).
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ROOT = process.cwd();
function walk(d: string, out: string[] = []): string[] {
  if (!existsSync(d)) return out;
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (n.endsWith(".jsonl")) out.push(p);
  }
  return out;
}
function corpora(): { name: string; files: string[] }[] {
  const B = join(ROOT, "packages/benchmarks/benchmark-traces");
  const out = [{ name: "bench-loose", files: readdirSync(B).filter((n) => n.endsWith(".jsonl")).map((n) => join(B, n)) }];
  for (const n of readdirSync(B)) if (n.startsWith("h3") && n !== "h3-v020-rc") out.push({ name: n, files: walk(join(B, n)) });
  const W = join(ROOT, "wiki/Research/Harness-Reports/2026-12-02-small-model-regression");
  for (const n of readdirSync(W)) if (n.startsWith("results-") && statSync(join(W, n)).isDirectory()) out.push({ name: `regr-${n}`, files: walk(join(W, n)) });
  out.push({ name: "cortex", files: walk(join(homedir(), ".reactive-agents/traces")) });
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
const BOOK = new Set(["todo", "final-answer", "activate-skill", "session-control", "request_user_input"]);
const READ_EXACT = new Set(["file-read", "web-search", "web_search", "recall", "discover-tools", "list-directory", "grep", "find", "http-get", "brief", "crypto-price", "get-hn-posts", "signal/receive_message"]);
const isRead = (n: string): boolean =>
  READ_EXACT.has(n) ||
  /^(umami[/_]|minecraft-wiki\/|youtube_transcript\/|reactive-agents-docs\/|context7\/|airbnb\/)/.test(n) ||
  /^notion\/notion-(search|fetch|list|get|memory-search|search-agents)/.test(n);
const canon = (v: unknown): string => {
  if (v === null || typeof v !== "object") return JSON.stringify(typeof v === "string" ? v.replace(/\s+/g, " ").trim() : v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(",")}}`;
};
const TAG = "Already done — do NOT repeat.";
type T = Record<string, number>;
const inc = (o: T, k: string, n = 1) => { o[k] = (o[k] ?? 0) + n; };
const isTurn = (e: any) => e.kind === "llm-exchange" && (e.purpose === "think" || (e.purpose === undefined && (e.toolSchemaNames?.length ?? 0) > 0));

const L1: Record<string, T> = {}, L1C: Record<string, T> = {}, L2: Record<string, T> = {}, S1: Record<string, T> = {};
for (const c of corpora()) {
  for (const f of c.files) {
    const ev = load(f);
    const rs = ev.find((e) => e.kind === "run-started" && (e.depth ?? 0) === 0) ?? ev.find((e) => e.kind === "run-started");
    const turns = ev.filter(isTurn);
    const model: string = rs?.model ?? turns[0]?.model ?? "?";
    if (EXCL.has(model) || turns.length === 0) continue;
    const mech = rs?.config?.mechanisms;
    const eg = ev.find((e) => e.kind === "eval-graded");
    const rc = [...ev].reverse().find((e) => e.kind === "run-completed");
    const pass: boolean | undefined = eg ? !!eg.passed : rc ? (rc.outcome?.success ?? rc.status === "success") : undefined;
    const textIters = new Set(ev.filter((e) => e.kind === "guard-fired" && e.guard === "tool_call_extracted" && e.metadata?.source === "text" && (e.metadata?.callCount ?? 0) > 0).map((e) => `${e.runId}:${e.iter}`));

    // L1: idle non-final think turns while a domain tool was on the wire.
    const l1 = (L1[model] ??= {});
    const l1c = (L1C[`${c.name}|${model}|${JSON.stringify(mech?.actOrAnswer)}/${mech?.actOrAnswerSource}`] ??= {});
    const both = (k: string) => { inc(l1, k); inc(l1c, k); };
    inc(l1, "runs");
    const domainCall = turns.map((t) => (t.response?.toolCalls ?? []).some((x: any) => !META.has(x.name)) || textIters.has(`${t.runId}:${t.iter}`));
    let stalls = 0;
    turns.forEach((t, i) => {
      if (!(t.toolSchemaNames ?? []).some((n: string) => !META.has(n)) || i === turns.length - 1) return;
      both("turns");
      if ((t.response?.toolCalls ?? []).length > 0) return both("native");
      if (textIters.has(`${t.runId}:${t.iter}`)) return both("text");
      if (t.response?.stopReason === "max_tokens") return both("cutoff");
      both("idleLoose");
      if (domainCall.slice(i + 1).some(Boolean)) { both("idleStrict"); stalls++; if (i === 0) inc(l1, "idleStrictFirstTurn"); }
    });
    if (pass !== undefined) { inc(l1, "graded"); if (!pass) inc(l1, "failed"); if (stalls > 0) { inc(l1, "gradedWithStall"); if (!pass) inc(l1, "failedWithStall"); } }

    // L2: output/thinking spend by what the turn's calls were.
    const l2 = (L2[model] ??= {});
    for (const e of ev) if (e.kind === "llm-exchange") {
      inc(l2, "billedAll", (e.response?.tokensIn ?? 0) + (e.response?.tokensOut ?? 0));
      inc(l2, "outAll", e.response?.tokensOut ?? 0);
      inc(l2, "thinkAll", e.response?.thinkingChars ?? 0);
      inc(l2, "msAll", e.response?.durationMs ?? 0);
    }
    for (const t of turns) {
      const calls: string[] = (t.response?.toolCalls ?? []).map((x: any) => x.name);
      const cls = calls.length === 0 ? "none" : calls.every(isRead) ? "read" : calls.every((n) => BOOK.has(n)) ? "book" : calls.some(isRead) ? "mixed" : "act";
      inc(l2, `turns_${cls}`); inc(l2, `out_${cls}`, t.response?.tokensOut ?? 0);
      inc(l2, `think_${cls}`, t.response?.thinkingChars ?? 0); inc(l2, `ms_${cls}`, t.response?.durationMs ?? 0);
    }

    // S1: identical read-only call repeated (no non-bookkeeping call between), and the steering signals.
    const s1 = (S1[model] ??= {});
    const seen = new Set<string>();
    let repeat = 0;
    for (const t of turns) for (const x of t.response?.toolCalls ?? []) {
      if (!isRead(x.name)) { if (!BOOK.has(x.name)) seen.clear(); continue; }
      const sig = x.name + canon(x.arguments ?? {});
      if (seen.has(sig)) repeat++; else seen.add(sig);
    }
    let tag = false, dedup = false, loopMsg = false;
    for (const t of turns) {
      const s = JSON.stringify(t.messages ?? []) + (t.systemPrompt ?? "");
      if (s.includes(TAG)) tag = true;
      if (s.includes("Duplicate gather detected")) dedup = true;
      if (s.includes("Loop detected:")) loopMsg = true;
    }
    const guard = (g: string) => ev.some((e) => e.kind === "guard-fired" && e.guard === g);
    const loop = loopMsg || guard("loop_guidance") || guard("loop_resolution") || ev.some((e) => e.kind === "harness-signal-injected" && e.metadata?.trigger === "loop");
    const dedupAny = dedup || ev.some((e) => e.kind === "ledger-entry" && JSON.stringify(e).includes("gather-dedup"));
    const anySig = tag || dedupAny || loop || guard("duplicate_guard") || guard("repetition_guard");
    if (tag) { inc(s1, "runsTag"); if (pass === false) inc(s1, "runsTagFailed"); }
    if (dedupAny) inc(s1, "runsGatherDedup");
    if (loop) inc(s1, "runsLoopSignal");
    const grp = repeat === 0 ? (anySig ? "noRepeat_sig" : "noRepeat") : anySig ? "repeat_sig" : "repeat_nosig";
    inc(s1, grp); if (pass !== undefined) inc(s1, `${grp}_graded`); if (pass === false) inc(s1, `${grp}_failed`);
  }
}
console.log(JSON.stringify({ L1, L1C, L2, S1 }, null, 1));
