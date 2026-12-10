// P7 sample selection and labelling cards. Run from the repo root:
//   bun wiki/Research/Harness-Reports/2026-12-10-p7-diagnose-cause-accuracy/scripts/select-and-cards.ts
// Reads RAW trace JSON only (no diagnose or trace-package code), so labels
// written from the cards never see a `cause` verdict. Prints the sample
// (as in ../sample.json) and one card per case to stdout. Strata, order and
// picks follow the report's "Sample" section.
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Ev = Record<string, unknown>;
const fnv = (s: string): number => { let h = 0x811c9dc5; for (const c of s) { h ^= c.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; } return h; };
const load = (p: string): Ev[] =>
  readFileSync(p, "utf8").split("\n").filter((l) => l.trim()).flatMap((l) => { try { return [JSON.parse(l) as Ev]; } catch { return []; } });

function stratum(ev: Ev[]): string | undefined {
  const starts = ev.filter((e) => e.kind === "run-started");
  if (starts.length !== 1) return undefined;
  const s = starts[0]!;
  if (String(s.model ?? "").startsWith("test") || s.provider === "test") return undefined;
  const done = ev.find((e) => e.kind === "run-completed");
  const ab = ev.find((e) => e.kind === "run-aborted");
  const paused = ev.find((e) => e.kind === "run-paused");
  const td = [...ev].reverse().find((e) => e.kind === "guard-fired" && e.guard === "terminal_decision");
  const md = (td?.metadata ?? {}) as Ev;
  const end = done ? `done:${done.status}:${done.terminatedBy ?? "-"}` : ab ? `aborted:${ab.causeClass ?? "-"}` : paused ? "paused" : "no-end";
  if (end === "done:success:end_turn" || end === "done:success:final_answer" || end === "done:success:llm_end_turn") return undefined;
  return `${end}|${md.authority ?? "-"}|${done?.error ? "err" : "noerr"}`;
}

function strata(root: string): Map<string, string[]> {
  const by = new Map<string, string[]>();
  for (const f of (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith(".jsonl") && !f.endsWith("llm-direct.jsonl"))) {
    const k = stratum(load(join(root, f)));
    if (k) by.set(k, [...(by.get(k) ?? []), join(root, f)]);
  }
  for (const v of by.values()) v.sort((a, b) => fnv(a) - fnv(b));
  return by;
}

// FNV order is over the path as passed here; the 2026-12-10 run used absolute
// paths, so re-running from another checkout location can pick other cases.
const repo = strata("wiki/Research/Harness-Reports");
const home = strata(join(homedir(), ".reactive-agents/traces"));
const sample: { path: string; set: string; stratum: string }[] = [];
for (const [k, v] of repo) { sample.push({ path: v[0]!, set: "repo", stratum: k }); if (v.length >= 10) sample.push({ path: v[1]!, set: "repo", stratum: k }); }
for (const [k, v] of home) if (v.length >= 5 && !repo.has(k)) sample.push({ path: v[0]!, set: "home", stratum: k });
for (const f of readdirSync("packages/benchmarks/golden").filter((f) => f.endsWith(".jsonl"))) sample.push({ path: join("packages/benchmarks/golden", f), set: "golden", stratum: "control" });

const cut = (v: unknown, n: number): string => String(typeof v === "string" ? v : JSON.stringify(v ?? "")).replace(/\s+/g, " ").slice(0, n);
sample.forEach((c, i) => {
  const ev = load(c.path);
  const s = ev.find((e) => e.kind === "run-started") ?? {};
  const done = ev.find((e) => e.kind === "run-completed") ?? ev.find((e) => e.kind === "run-aborted") ?? ev.find((e) => e.kind === "run-paused");
  const td = [...ev].reverse().find((e) => e.kind === "guard-fired" && e.guard === "terminal_decision");
  const guards = new Map<string, number>();
  for (const e of ev) if (e.kind === "guard-fired" && e.outcome !== "pass" && e.guard !== "terminal_decision") { const k = `${e.guard}:${e.outcome}:${cut(e.reason, 30)}`; guards.set(k, (guards.get(k) ?? 0) + 1); }
  const tools = ev.filter((e) => e.kind === "tool-call-end");
  const tnames = new Map<string, string>();
  for (const t of tools) tnames.set(String(t.toolName), (tnames.get(String(t.toolName)) ?? "") + (t.ok === false ? "x" : "."));
  const firstErr = tools.find((t) => t.ok === false);
  const vv = [...ev].reverse().find((e) => e.kind === "verifier-verdict");
  const eg = ev.find((e) => e.kind === "eval-graded");
  const lx = [...ev].reverse().find((e) => e.kind === "llm-exchange");
  const resp = (lx?.response ?? {}) as Ev;
  console.log(`#${i} [${c.set}] ${String(s.runId ?? "")} ${s.model} | ${c.stratum} | ${c.path}`);
  console.log(`  task: ${cut(s.task, 110)}`);
  console.log(`  end: ${done?.kind} st=${done?.status ?? done?.causeClass ?? ""} by=${done?.terminatedBy ?? ""} err=${cut(done?.error ?? done?.reason, 200)}`);
  if (td) console.log(`  td: ${cut(td.reason, 40)} ${cut(td.metadata, 160)}`);
  if (guards.size) console.log(`  guards: ${[...guards].map(([k, n]) => `${k}x${n}`).join("; ").slice(0, 300)}`);
  console.log(`  tools: ${[...tnames].map(([k, v]) => `${k}${v}`).join(" ").slice(0, 200) || "none"}${firstErr ? ` | 1st err ${firstErr.toolName}: ${cut(firstErr.error ?? firstErr.result, 120)}` : ""}`);
  if (vv) console.log(`  verifier: verified=${vv.verified} ${cut(vv.summary, 140)}`);
  if (eg) console.log(`  eval: ${cut({ ...eg, kind: undefined, runId: undefined, timestamp: undefined, seq: undefined, iter: undefined }, 160)}`);
  console.log(`  last text: ${cut(resp.content ?? resp.text ?? done?.output, 160)}`);
});
