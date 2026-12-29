// Run: bun run repo test packages/benchmarks/src/spikes/catalyst-reality/trace-lint.test.ts
//
// Every lint rule has a happy path (no violation) and a deliberate violation. Traces are
// synthetic, but shaped from the real event types (`@reactive-agents/trace` events.ts).
import { afterAll, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseTrace, resolveTraceDir, type TraceEvent } from "@reactive-agents/trace"
import { isFoundFalse, lintEvents, normalizeArgs, ZERO_CHARS_FIT, type LintRuleId } from "./trace-lint.js"
import { leakReport, leakViolations, lintDir, runTrees, snapshotTraceDir, withIsolatedHome } from "./trace-lint-io.js"
import { computeSps, prefixStability, providerCacheHitRatio, summarize, terminatedByDistribution } from "./reality-metrics.js"

const scratch: string[] = []
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), "cr-lint-")); scratch.push(d); return d }
afterAll(() => { for (const d of scratch) rmSync(d, { recursive: true, force: true }) })

let seq = 0
/** Build a TraceEvent the lint reads; only the fields a rule consults are meaningful. */
const ev = (kind: string, fields: Record<string, unknown> = {}, runId = "root"): TraceEvent =>
  ({ kind, runId, rootRunId: "root", timestamp: ++seq, iter: 0, seq, depth: runId === "root" ? 0 : 1, ...fields }) as unknown as TraceEvent
const toolEnd = (toolName: string, args: unknown, extra: Record<string, unknown> = {}, runId = "root"): TraceEvent => ev("tool-call-end", { toolName, args, ok: true, ...extra }, runId)
const rules = (events: TraceEvent[], opts = {}): LintRuleId[] => lintEvents(events, opts).map((v) => v.rule)
const completed = (extra: Record<string, unknown> = {}): TraceEvent => ev("run-completed", { status: "success", output: "done", terminatedBy: "final_answer", ...extra })

describe("recall rules", () => {
  const surfaced = (handle: string): TraceEvent => ev("llm-exchange", { messages: [{ role: "tool", content: `stored as ${handle}` }], response: { content: "" }, toolSchemaNames: [] })

  it("happy: recall of a surfaced handle that is found", () => {
    expect(rules([surfaced("_tool_result_1"), toolEnd("recall", { key: "_tool_result_1" }, { result: { found: true, key: "_tool_result_1" } })])).toEqual([])
  })
  it("violation: found:false on a surfaced scratchpad handle", () => {
    expect(rules([surfaced("_tool_result_1"), toolEnd("recall", { key: "_tool_result_1" }, { result: '{"found":false,"key":"_tool_result_1"}' })])).toEqual(["recall-handle-not-found"])
  })
  it("violation: found:false on a surfaced res_<hex> ref is the un-recallable-ref rule", () => {
    expect(rules([surfaced("res_4b30faef566b"), toolEnd("recall", { key: "res_4b30faef566b" }, { result: { found: false, key: "res_4b30faef566b" } })])).toEqual(["unrecallable-ref"])
  })
  it("happy: found:false on a key the model invented is not a handle violation", () => {
    expect(rules([toolEnd("recall", { key: "my_notes" }, { result: { found: false, key: "my_notes" } })])).toEqual([])
  })
  it("violation: '0 chars fit' fires, '4000 chars fit' and '10 chars fit' do not", () => {
    expect(rules([toolEnd("recall", { key: "k" }, { result: "[recall k: showing chars 0-0 (0 chars fit in remaining context)]" })])).toEqual(["recall-zero-chars-fit"])
    expect(ZERO_CHARS_FIT.test("(4000 chars fit in remaining context")).toBe(false)
    expect(ZERO_CHARS_FIT.test("(10 chars fit in remaining context")).toBe(false)
    expect(ZERO_CHARS_FIT.test("(1,000 chars fit")).toBe(false)
    expect(rules([toolEnd("recall", { key: "k" }, { result: "(4000 chars fit in remaining context; capped" })])).toEqual([])
  })
  it("violation: JS-looking recall arguments; happy: a plain query", () => {
    expect(rules([toolEnd("recall", { key: "k", query: "items.filter(x => x.region)" }, { ok: false, error: "bad" })])).toEqual(["recall-js-hint"])
    expect(rules([toolEnd("recall", { key: "k", query: "emea" }, { result: { found: true } })])).toEqual([])
  })
  it("isFoundFalse reads an object, a JSON string and a truncated string", () => {
    expect(isFoundFalse({ found: false })).toBe(true)
    expect(isFoundFalse('{"found":false,"key":"x"}')).toBe(true)
    expect(isFoundFalse('{"found": false, "key": "x", "pad": "aaaa…[truncated')).toBe(true)
    expect(isFoundFalse({ found: true })).toBe(false)
    expect(isFoundFalse("plain text")).toBe(false)
  })
})

describe("empty-arg loop", () => {
  it("violation: {} to the same tool in 2 consecutive iterations", () => {
    const e = [toolEnd("web-search", {}, { ok: false, iter: 1 }), toolEnd("web-search", {}, { ok: false, iter: 2 })]
    expect(rules(e)).toEqual(["empty-arg-loop"])
  })
  it("happy: one empty-arg refusal then a repaired call", () => {
    expect(rules([toolEnd("web-search", {}, { ok: false, iter: 1 }), toolEnd("web-search", { query: "x" }, { iter: 2 })])).toEqual([])
  })
  it("happy: empty-arg calls two iterations apart are not consecutive", () => {
    expect(rules([toolEnd("web-search", {}, { ok: false, iter: 1 }), toolEnd("web-search", {}, { ok: false, iter: 4 })])).toEqual([])
  })
  it("happy: a successful no-arg tool is not a refusal", () => {
    expect(rules([toolEnd("list-projects", {}, { iter: 1 }), toolEnd("list-projects", {}, { iter: 2 })])).toEqual([])
  })
})

describe("terminal_status_override", () => {
  const override = (reason: string): TraceEvent => ev("guard-fired", { guard: "terminal_status_override", outcome: "warn", reason })
  it("violation: override on a run that delivered an answer", () => {
    expect(rules([override("status-mismatch"), completed()])).toEqual(["terminal-status-override"])
  })
  it("happy: no override", () => { expect(rules([completed()])).toEqual([]) })
  it("happy: a user-stop override is excluded", () => { expect(rules([override("user-stop"), completed({ status: "cancelled", output: "" })])).toEqual([]) })
  it("happy: an override on a run with no delivered answer is not a recovered-answer override", () => {
    expect(rules([override("status-mismatch"), completed({ status: "failure", output: "" })])).toEqual([])
  })
})

describe("repetition_guard false block", () => {
  const start = (args: unknown): TraceEvent => ev("tool-call-start", { toolName: "shell-execute", args })
  it("violation: blocked call whose args match no earlier call", () => {
    const e = [start({ command: "git log -1" }), toolEnd("shell-execute", { command: "git tag --list" }, { ok: false, replaced: "repetition-guard" })]
    expect(rules(e)).toEqual(["repetition-false-block"])
  })
  it("happy: blocked call that really repeats an earlier one (whitespace and key order ignored)", () => {
    const e = [start({ command: "git log -1", cwd: "." }), toolEnd("shell-execute", { cwd: ".", command: " git log -1 " }, { ok: false, replaced: "repetition-guard" })]
    expect(rules(e)).toEqual([])
  })
  it("normalizeArgs is order- and whitespace-insensitive", () => { expect(normalizeArgs({ b: " 1 ", a: 2 })).toBe(normalizeArgs({ a: 2, b: "1" })) })
})

describe("path guard refusing a git ref", () => {
  it("violation: a blocked git show-ref call whose refusal talks about a path", () => {
    expect(rules([toolEnd("shell-execute", { command: "git show-ref refs/heads/main" }, { ok: false, failureKind: "not-executed", error: "path /heads/main is outside the allowed root" })])).toEqual(["path-guard-git-ref"])
  })
  it("happy: the same call succeeding", () => {
    expect(rules([toolEnd("shell-execute", { command: "git show-ref refs/heads/main" }, { result: "abc refs/heads/main" })])).toEqual([])
  })
  it("happy: a real out-of-root path refusal that names no git ref", () => {
    expect(rules([toolEnd("shell-execute", { command: "cat /etc/passwd" }, { ok: false, error: "path outside root" })])).toEqual([])
  })
})

describe("recovered error failing the run", () => {
  const gate = ev("guard-fired", { guard: "exit_gate", outcome: "terminate", reason: "unmet-requirements" })
  it("violation: exit gate failed a run whose failing tool call was later redone successfully", () => {
    const e = [toolEnd("file-write", { path: "a" }, { ok: false, error: "x" }), toolEnd("file-write", { path: "a" }, {}), gate, completed({ status: "failure", terminatedBy: "exit_gate" })]
    expect(rules(e)).toEqual(["recovered-error-failed-run"])
  })
  it("happy: running out of iterations is a budget outcome, not an exit-gate verdict", () => {
    const e = [toolEnd("file-write", { path: "a" }, { ok: false, error: "x" }), toolEnd("file-write", { path: "a" }, {}), gate, completed({ status: "failure", terminatedBy: "max_iterations:5" })]
    expect(rules(e)).toEqual([])
  })
  it("happy: a failed run with no exit-gate verdict is left to the other rules", () => {
    const e = [toolEnd("file-write", { path: "a" }, { ok: false, error: "x" }), toolEnd("file-write", { path: "a" }, {}), completed({ status: "failure", terminatedBy: "llm_error" })]
    expect(rules(e)).toEqual([])
  })
  it("happy: failed run whose error was never recovered", () => {
    expect(rules([toolEnd("file-write", { path: "a" }, { ok: false, error: "x" }), gate, completed({ status: "failure" })])).toEqual([])
  })
  it("happy: refused outside-root write followed by successful ./report.md write is NOT a recovered error (Fault #3)", () => {
    const e = [
      toolEnd("file-write", { path: "/outside-root/notes.md", content: "x" }, { ok: false, error: "outside root" }),
      toolEnd("file-write", { path: "./report.md", content: "ok" }, {}),
      gate,
      completed({ status: "failure", terminatedBy: "exit_gate" }),
    ]
    expect(rules(e)).toEqual([])
  })
  it("happy: failed shell command followed by a different successful shell command is NOT a recovered error (Fault #3)", () => {
    const e = [
      toolEnd("shell-execute", { command: "git show-ref refs/heads/main" }, { ok: false, error: "blocked" }),
      toolEnd("shell-execute", { command: "git tag --list" }, {}),
      gate,
      completed({ status: "failure", terminatedBy: "exit_gate" }),
    ]
    expect(rules(e)).toEqual([])
  })
  it("happy: successful run with a recovered error", () => {
    expect(rules([toolEnd("file-write", { path: "a" }, { ok: false, error: "x" }), toolEnd("file-write", { path: "a" }, {}), completed()])).toEqual([])
  })
})

describe("duplicate continuation rows", () => {
  const child = (id: string, task: string, extra: Record<string, unknown> = {}): TraceEvent =>
    ev("run-started", { parentRunId: "root", task, origin: "subagent", ...extra }, id)
  const spawn = (names: string[]): TraceEvent => toolEnd("spawn-agents", { tasks: names.map((name) => ({ name, task: `do ${name}` })) })
  const cont = (id: string, extra: Record<string, unknown> = {}): TraceEvent =>
    toolEnd("manage-agents", { action: "continue", id, message: "again" }, extra)

  it("happy: two spawned, one continued in place -> three child runs", () => {
    expect(rules([spawn(["a", "b"]), child("c1", "do a"), child("c2", "do b"), cont("a"), child("c3", "do a + follow-up")])).toEqual([])
  })
  it("happy: explicit continuation identity matching its continue call", () => {
    expect(
      rules([
        spawn(["a", "b"]),
        child("c1", "do a"),
        child("c2", "do b"),
        cont("a"),
        child("c3", "do a + follow-up", { isContinuation: true, continuedFrom: "a" }),
      ]),
    ).toEqual([])
  })
  it("happy: explicit continuation referencing prior child runId while continue used agent name", () => {
    expect(
      rules([
        spawn(["a"]),
        child("c1", "do a"),
        cont("a"),
        child("c2", "do a + follow-up", { isContinuation: true, continuedFrom: "c1" }),
      ]),
    ).toEqual([])
  })
  it("violation: two explicit continuations for the same target when only one continue targeted it (even if another target was continued)", () => {
    expect(
      rules([
        spawn(["a", "b"]),
        child("c1", "do a"),
        child("c2", "do b"),
        cont("a"),
        cont("b"),
        child("c3", "follow-up 1", { isContinuation: true, continuedFrom: "a" }),
        child("c4", "follow-up 2", { isContinuation: true, continuedFrom: "a" }),
      ]),
    ).toEqual(["duplicate-continuation"])
  })
  it("violation: explicit continuation with no successful continue call (failed continue)", () => {
    expect(
      rules([
        spawn(["a"]),
        child("c1", "do a"),
        cont("a", { ok: false, error: "not-found", result: { ok: false, reason: "not-found" } }),
        child("c2", "follow-up", { isContinuation: true, continuedFrom: "a" }),
      ]),
    ).toEqual(["duplicate-continuation"])
  })
  it("happy: a child run whose parent is not in view cannot be judged (no false positive)", () => {
    expect(rules([child("c1", "orphan")])).toEqual([])
  })
  it("violation: a continue produced two child runs", () => {
    expect(rules([spawn(["a"]), child("c1", "do a"), cont("a"), child("c2", "x1"), child("c3", "x2")])).toEqual(["duplicate-continuation"])
  })
  it("violation: the same sub-agent name spawned twice instead of continued", () => {
    expect(lintEvents([spawn(["a"]), spawn(["a"]), child("c1", "t1"), child("c2", "t2")]).map((v) => v.detail).join("|")).toContain('"a" was spawned twice')
  })
  it("violation: two child runs with identical task text", () => {
    expect(rules([spawn(["a", "b"]), child("c1", "same"), child("c2", "same")])).toEqual(["duplicate-continuation"])
  })
})

describe("required tools", () => {
  it("violation: a required tool never called; happy: called", () => {
    expect(rules([toolEnd("file-write", {})], { requiredTools: ["file-write", "recall"] })).toEqual(["required-tool-missing"])
    expect(rules([toolEnd("file-write", {})], { requiredTools: ["file-write"] })).toEqual([])
  })
})

describe("leaks and home isolation", () => {
  const traceLine = (runId: string, task = "some task"): string => JSON.stringify({ kind: "run-started", runId, rootRunId: runId, timestamp: 1, iter: -1, seq: 1, task, model: "m", provider: "p", config: {} })

  it("a planted suite file in the watched dir is a leak; a foreign file is reported, not a violation", () => {
    const watched = tmp()
    const before = snapshotTraceDir(watched)
    writeFileSync(join(watched, "ours.jsonl"), `${traceLine("RUN-OURS")}\n`)
    writeFileSync(join(watched, "theirs.jsonl"), `${traceLine("RUN-OTHER")}\n`)
    const report = leakReport(before, watched, { runIds: new Set(["RUN-OURS"]), taskMarkers: [] })
    expect(report.leaked).toEqual(["ours.jsonl"])
    expect(report.foreign).toEqual(["theirs.jsonl"])
    expect(leakViolations(report).map((v) => v.rule)).toEqual(["trace-leak"])
  })
  it("happy: files present before the run, or none new, leak nothing", () => {
    const watched = tmp()
    writeFileSync(join(watched, "old.jsonl"), `${traceLine("RUN-OURS")}\n`)
    const before = snapshotTraceDir(watched)
    expect(leakReport(before, watched, { runIds: new Set(["RUN-OURS"]), taskMarkers: [] })).toEqual({ leaked: [], foreign: [] })
    expect(snapshotTraceDir(join(watched, "missing")).size).toBe(0)
  })
  it("a suite task marker identifies a leak even without a shared run id", () => {
    const watched = tmp()
    const before = snapshotTraceDir(watched)
    writeFileSync(join(watched, "m.jsonl"), `${traceLine("X", "A tiny git repository MARKER-1")}\n`)
    expect(leakReport(before, watched, { runIds: new Set(), taskMarkers: ["MARKER-1"] }).leaked).toEqual(["m.jsonl"])
  })
  it("withIsolatedHome sets BOTH variables, redirects the trace dir, restores them and removes the dir", async () => {
    const prev = { h: process.env["REACTIVE_AGENTS_HOME"], t: process.env["REACTIVE_AGENTS_TRACE_DIR"] }
    let seen = ""
    await withIsolatedHome(async ({ home, traceDir }) => {
      seen = home
      expect(process.env["REACTIVE_AGENTS_HOME"]).toBe(home)
      expect(resolveTraceDir()).toBe(traceDir)
      mkdirSync(traceDir, { recursive: true })
      writeFileSync(join(traceDir, "t.jsonl"), "")
    })
    expect(existsSync(seen)).toBe(false)
    expect(process.env["REACTIVE_AGENTS_HOME"]).toBe(prev.h)
    expect(process.env["REACTIVE_AGENTS_TRACE_DIR"]).toBe(prev.t)
  })
  it("withIsolatedHome cleans up when the body throws", async () => {
    let seen = ""
    await expect(withIsolatedHome(async ({ home }) => { seen = home; throw new Error("boom") })).rejects.toThrow("boom")
    expect(existsSync(seen)).toBe(false)
  })
})

describe("reading a directory as run trees", () => {
  it("joins a child file to its root and lints the whole tree", () => {
    const dir = tmp()
    const line = (e: Record<string, unknown>): string => JSON.stringify({ timestamp: ++seq, iter: 0, seq, ...e })
    writeFileSync(join(dir, "root.jsonl"), [
      line({ kind: "run-started", runId: "R", rootRunId: "R", depth: 0, task: "t", model: "m", provider: "p", config: {} }),
      line({ kind: "tool-call-end", runId: "R", rootRunId: "R", depth: 0, toolName: "spawn-agents", args: { tasks: [{ name: "a", task: "x" }] }, ok: true }),
    ].join("\n"))
    writeFileSync(join(dir, "child.jsonl"), [
      line({ kind: "run-started", runId: "C1", rootRunId: "R", parentRunId: "R", depth: 1, task: "x", model: "m", provider: "p", config: {} }),
      line({ kind: "run-started", runId: "C2", rootRunId: "R", parentRunId: "R", depth: 1, task: "y", model: "m", provider: "p", config: {} }),
    ].join("\n"))
    expect([...runTrees(dir).keys()]).toEqual(["R"])
    expect(lintDir(dir).map((v) => v.rule)).toEqual(["duplicate-continuation"])
  })

  it("real traces: only run-started carries rootRunId, so a child's other rows still join the root tree", () => {
    const dir = tmp()
    const line = (e: Record<string, unknown>): string => JSON.stringify({ timestamp: ++seq, iter: 0, seq, ...e })
    writeFileSync(join(dir, "root.jsonl"), [
      line({ kind: "run-started", runId: "R", rootRunId: "R", depth: 0, task: "t", model: "m", provider: "p", config: {} }),
      line({ kind: "tool-call-end", runId: "R", toolName: "spawn-agents", args: { tasks: [{ name: "a", task: "x" }] }, ok: true }),
    ].join("\n"))
    writeFileSync(join(dir, "child.jsonl"), [
      line({ kind: "run-started", runId: "C1", rootRunId: "R", parentRunId: "R", depth: 1, task: "x", model: "m", provider: "p", config: {} }),
      line({ kind: "tool-call-end", runId: "C1", toolName: "file-read", args: {}, ok: true }),
    ].join("\n"))
    expect([...runTrees(dir).keys()]).toEqual(["R"])
    expect(lintDir(dir, () => ({ requiredTools: ["spawn-agents"] }))).toEqual([])
  })
})

describe("metrics", () => {
  const ex = (runId: string, hash: string | undefined, tokensIn?: number, cacheRead?: number): TraceEvent =>
    ev("llm-exchange", { promptPrefixHash: hash, messages: [], toolSchemaNames: [], response: { content: "", tokensIn, cacheReadTokensIn: cacheRead } }, runId)

  it("prefix stability: share of consecutive equal hashes; null without hashes", () => {
    expect(prefixStability([ex("r", "a"), ex("r", "a"), ex("r", "b"), ex("r", "b")]).stableShare).toBeCloseTo(2 / 3)
    expect(prefixStability([ex("r", undefined)]).stableShare).toBeNull()
    expect(prefixStability([]).stableShare).toBeNull()
  })
  it("provider cache hit ratio is separate from prefix stability and null when never reported", () => {
    expect(providerCacheHitRatio([ex("r", "a", 100, 80), ex("r", "a", 100, 0)])).toBeCloseTo(0.4)
    expect(providerCacheHitRatio([ex("r", "a", 100)])).toBeNull()
  })
  it("SpS = total wall seconds over all cells / solves; null at 0 solves (R4A: 1956.8 / 26 = 75.26)", () => {
    expect(computeSps([{ solved: true, billedTokens: 1, tokens: 1, durationMs: 60_000 }, { solved: false, billedTokens: 1, tokens: 1, durationMs: 40_000 }])).toBe(100)
    expect(computeSps([{ solved: false, billedTokens: 1, tokens: 1, durationMs: 1000 }])).toBeNull()
    expect(computeSps([])).toBeNull()
  })
  it("terminatedBy distribution counts root completions only", () => {
    const child = ev("run-completed", { terminatedBy: "final_answer" }, "c1")
    expect(terminatedByDistribution([completed(), completed({ terminatedBy: "max_iterations" }), completed({ terminatedBy: undefined }), child])).toEqual({ final_answer: 1, max_iterations: 1, none: 1 })
  })
  it("summarize carries solve rate, BTpS, SpS and null for what is absent", () => {
    const s = summarize([{ solved: true, billedTokens: 1000, tokens: 1, durationMs: 10_000 }, { solved: false, billedTokens: 500, tokens: 1, durationMs: 10_000 }], [])
    expect(s).toMatchObject({ cells: 2, solveRate: 0.5, btps: 1500, sps: 20, providerCacheHitRatio: null })
    expect(summarize([], []).solveRate).toBeNull()
  })
})

describe("parseTrace compatibility", () => {
  it("a real JSONL line parses into the shapes the rules read", () => {
    const line = JSON.stringify({ kind: "tool-call-end", runId: "r", timestamp: 1, iter: 0, seq: 1, toolName: "recall", args: { key: "k" }, ok: true, result: { found: false } })
    expect(parseTrace(line).events).toHaveLength(1)
  })
})
