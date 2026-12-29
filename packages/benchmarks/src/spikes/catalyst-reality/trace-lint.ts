// File: src/spikes/catalyst-reality/trace-lint.ts
//
// Trace lint: pure rules over the events of ONE run tree (a root run plus the child runs
// it spawned). Each rule names a real failure from QA rounds 1-11; a violation is a
// finding about the HARNESS, never a model score. Directory reading, leak accounting and
// home isolation live in `trace-lint-io.ts`; summary metrics in `reality-metrics.ts`.
//
// Field names below were read off `@reactive-agents/trace` (events.ts) and a scripted
// run's JSONL, not guessed. Where a failure has no dedicated trace field, the rule is a
// stated PROXY (see each rule's comment and `LINT_LIMITS` for what the trace cannot say).
import {
  replacedReasonOf,
  type GuardFiredEvent,
  type RunCompletedEvent,
  type RunStartedEvent,
  type ToolCallEvent,
  type TraceEvent,
} from "@reactive-agents/trace"

export type LintRuleId =
  | "trace-leak"
  | "duplicate-continuation"
  | "unrecallable-ref"
  | "recall-handle-not-found"
  | "recall-zero-chars-fit"
  | "recall-js-hint"
  | "empty-arg-loop"
  | "terminal-status-override"
  | "repetition-false-block"
  | "path-guard-git-ref"
  | "recovered-error-failed-run"
  | "required-tool-missing"

export interface LintViolation {
  readonly rule: LintRuleId
  readonly runId: string
  /** Trace `seq` of the offending event, when the rule points at one. */
  readonly seq?: number
  readonly detail: string
}

export interface LintOptions {
  /** Tool names the scenario expects at least once (see `LintExpectations.requiredTools`). */
  readonly requiredTools?: ReadonlyArray<string>
  /** Consecutive iterations of the same tool with `{}` args that count as a loop. Default 2. */
  readonly emptyArgLoopMin?: number
}

/** What the trace cannot say, so a reader does not mistake a proxy for a field. */
export const LINT_LIMITS: ReadonlyArray<string> = [
  "Legacy traces without run-started.isContinuation/continuedFrom fall back to comparing child run-started counts to spawn/continue tool calls.",
  "No trace field marks a path-guard refusal: path-guard-git-ref matches a blocked shell call whose command names refs/(heads|tags|remotes)/ and whose refusal text mentions a path.",
  "The recall JS-hint error text is not defined in packages/tools/src/skills/recall.ts: recall-js-hint matches JS-looking recall arguments and error text naming JavaScript.",
  "A user-stop terminal_status_override is excluded by its reason, as cause.ts does.",
]

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** Stable, order-insensitive, whitespace-trimmed form of tool args, for "same call?" comparison. */
export function normalizeArgs(v: unknown): string {
  const walk = (x: unknown): unknown => {
    if (typeof x === "string") return x.trim()
    if (Array.isArray(x)) return x.map(walk)
    if (isRec(x)) return Object.fromEntries(Object.keys(x).sort().map((k) => [k, walk(x[k])]))
    return x
  }
  return JSON.stringify(walk(v)) ?? "undefined"
}

const asText = (v: unknown): string => (typeof v === "string" ? v : v === undefined ? "" : (JSON.stringify(v) ?? ""))

/** A recall result says `found:false`, whether it arrives as an object, a JSON string, or a truncated string. */
export function isFoundFalse(result: unknown): boolean {
  if (isRec(result)) return result["found"] === false
  if (typeof result !== "string") return false
  try {
    const parsed: unknown = JSON.parse(result)
    if (isRec(parsed)) return parsed["found"] === false
  } catch { /* truncated or not JSON: fall through to the textual form */ }
  return /"found"\s*:\s*false/.test(result)
}

const HANDLE = /\b(_tool_result_\d+|res_[0-9a-f]{8,})\b/g
const RES_REF = /^res_[0-9a-f]{8,}$/
/** "0 chars fit", never "4000 chars fit" or "10 chars fit". */
export const ZERO_CHARS_FIT = /(?<![\d,.])0 chars fit/

const toolEnds = (events: ReadonlyArray<TraceEvent>): ToolCallEvent[] =>
  events.filter((e): e is ToolCallEvent => e.kind === "tool-call-end")

const failed = (t: ToolCallEvent): boolean => t.ok === false || t.failureKind !== undefined

/** Handles the model could see before `seq`: scratchpad keys and `res_` refs in messages and tool results. */
function surfacedHandles(events: ReadonlyArray<TraceEvent>, beforeSeq: number, runId: string): Set<string> {
  const seen = new Set<string>()
  const scan = (s: string): void => { for (const m of s.matchAll(HANDLE)) seen.add(m[1]!) }
  for (const e of events) {
    if (e.runId !== runId || e.seq >= beforeSeq) continue
    if (e.kind === "llm-exchange") for (const m of e.messages) scan(m.content)
    else if (e.kind === "tool-call-end") scan(asText(e.result))
  }
  return seen
}

function recallRules(events: ReadonlyArray<TraceEvent>): LintViolation[] {
  const out: LintViolation[] = []
  for (const t of toolEnds(events).filter((x) => x.toolName === "recall")) {
    const args = isRec(t.args) ? t.args : {}
    const key = typeof args["key"] === "string" ? args["key"] : undefined
    const text = asText(t.result)
    if (key !== undefined && isFoundFalse(t.result) && surfacedHandles(events, t.seq, t.runId).has(key)) {
      out.push({
        rule: RES_REF.test(key) ? "unrecallable-ref" : "recall-handle-not-found", runId: t.runId, seq: t.seq,
        detail: `recall({key:"${key}"}) -> found:false on a handle the harness surfaced earlier in this run`,
      })
    }
    if (ZERO_CHARS_FIT.test(text)) out.push({ rule: "recall-zero-chars-fit", runId: t.runId, seq: t.seq, detail: "recall result says 0 chars fit in remaining context" })
    const argText = asText(t.args)
    if (/\.(slice|filter|map)\(|JSON\.parse|=>/.test(argText) || /javascript/i.test(`${t.error ?? ""} ${text}`)) {
      out.push({ rule: "recall-js-hint", runId: t.runId, seq: t.seq, detail: "recall received JS-looking arguments or answered with a JavaScript hint" })
    }
  }
  return out
}

function emptyArgLoops(events: ReadonlyArray<TraceEvent>, min: number): LintViolation[] {
  const out: LintViolation[] = []
  const byTool = new Map<string, ToolCallEvent[]>()
  for (const t of toolEnds(events)) byTool.set(`${t.runId}|${t.toolName}`, [...(byTool.get(`${t.runId}|${t.toolName}`) ?? []), t])
  for (const calls of byTool.values()) {
    let streak: ToolCallEvent[] = []
    const flush = (): void => {
      if (streak.length >= min) {
        const first = streak[0]!
        out.push({ rule: "empty-arg-loop", runId: first.runId, seq: first.seq, detail: `${first.toolName} called with {} in ${streak.length} consecutive iterations (iter ${streak.map((c) => c.iter).join(",")})` })
      }
      streak = []
    }
    for (const c of calls) {
      const empty = (isRec(c.args) && Object.keys(c.args).length === 0) && failed(c)
      const last = streak.at(-1)
      if (empty && (last === undefined || c.iter === last.iter || c.iter === last.iter + 1)) streak.push(c)
      else { flush(); if (empty) streak.push(c) }
    }
    flush()
  }
  return out
}

function terminalOverride(events: ReadonlyArray<TraceEvent>): LintViolation[] {
  const out: LintViolation[] = []
  const done = (rid: string): RunCompletedEvent | undefined => events.find((e): e is RunCompletedEvent => e.kind === "run-completed" && e.runId === rid)
  for (const g of events.filter((e): e is GuardFiredEvent => e.kind === "guard-fired" && e.guard === "terminal_status_override")) {
    if (g.reason === "user-stop" || /user-stop/.test(g.reason)) continue
    const rc = done(g.runId)
    const recovered = rc !== undefined && rc.status === "success" && (rc.output ?? "").trim().length > 0
    if (recovered) out.push({ rule: "terminal-status-override", runId: g.runId, seq: g.seq, detail: `terminal_status_override fired (${g.reason}) on a run that completed with a delivered answer` })
  }
  return out
}

/** A repetition-guard block is false when the blocked call's args differ from every earlier call of that tool. */
function repetitionFalseBlocks(events: ReadonlyArray<TraceEvent>): LintViolation[] {
  const out: LintViolation[] = []
  const starts = events.filter((e): e is ToolCallEvent => e.kind === "tool-call-start")
  for (const t of toolEnds(events).filter((x) => replacedReasonOf(x) === "repetition-guard")) {
    const mine = normalizeArgs(t.args)
    const earlier = starts.filter((s) => s.runId === t.runId && s.toolName === t.toolName && s.seq < t.seq)
    if (!earlier.some((s) => normalizeArgs(s.args) === mine)) {
      out.push({ rule: "repetition-false-block", runId: t.runId, seq: t.seq, detail: `repetition_guard blocked ${t.toolName} whose args match no earlier call: ${mine.slice(0, 120)}` })
    }
  }
  return out
}

function pathGuardGitRef(events: ReadonlyArray<TraceEvent>): LintViolation[] {
  return toolEnds(events)
    .filter((t) => failed(t) && /refs\/(heads|tags|remotes)\/|\/heads\/\w+/.test(asText(t.args)) && /\b(path|outside|root|traversal|escape)\b/i.test(`${t.error ?? ""} ${asText(t.result)}`))
    .map((t) => ({ rule: "path-guard-git-ref" as const, runId: t.runId, seq: t.seq, detail: `a path guard refused a git ref: ${asText(t.args).slice(0, 120)}` }))
}

const PRIMARY_TARGET_KEYS = ["path", "file", "filePath", "url", "command", "cmd", "id", "agentId", "key", "name"] as const

/** Primary target argument for matching a failing tool call to its recovery (e.g. path, file, url, command, id). */
export function primaryTargetArg(args: unknown): string | undefined {
  if (!isRec(args)) return undefined
  for (const k of PRIMARY_TARGET_KEYS) {
    const v = args[k]
    if (typeof v === "string" && v.trim().length > 0) return v.trim()
  }
  return undefined
}

/** A failed run whose every failing tool later succeeded: the error was recovered, the run still failed. */
function recoveredErrorFailedRun(events: ReadonlyArray<TraceEvent>): LintViolation[] {
  const out: LintViolation[] = []
  const isRoot = (e: TraceEvent): boolean => e.depth === undefined || e.depth === 0
  for (const rc of events.filter((e): e is RunCompletedEvent => e.kind === "run-completed" && isRoot(e))) {
    if (rc.status !== "failure") continue
    // The QA failure was the EXIT GATE failing a recovered run. A run that simply ran out of
    // iterations or time is a budget outcome, not a gate verdict, and is left alone.
    if (/max[_-]?iter|timeout|stop_requested/i.test(rc.terminatedBy ?? "")) continue
    if (!events.some((e) => e.kind === "guard-fired" && e.runId === rc.runId && (e.guard === "exit_gate" || e.guard === "strategy_delivery_gate") && e.outcome !== "pass")) continue
    const ends = toolEnds(events).filter((t) => t.runId === rc.runId)
    const failing = ends.filter(failed)
    if (failing.length === 0) continue
    const recovered = failing.every((f) => {
      const fTarget = primaryTargetArg(f.args)
      return ends.some((o) => {
        if (o.toolName !== f.toolName || o.seq <= f.seq || failed(o)) return false
        return fTarget === undefined || primaryTargetArg(o.args) === fTarget
      })
    })
    if (recovered) out.push({ rule: "recovered-error-failed-run", runId: rc.runId, seq: rc.seq, detail: `run failed (${rc.terminatedBy ?? "?"}) though every failing tool call was later redone successfully` })
  }
  return out
}

const continueTargetOf = (args: Record<string, unknown>): string | undefined => {
  for (const k of ["id", "agentId", "name"] as const) {
    const v = args[k]
    if (typeof v === "string" && v.trim().length > 0) return v.trim()
  }
  return undefined
}

/** Child run-started rows per parent run vs the spawn / continue calls that can justify them. */
function duplicateContinuations(events: ReadonlyArray<TraceEvent>): LintViolation[] {
  const out: LintViolation[] = []
  const children = events.filter((e): e is RunStartedEvent => e.kind === "run-started" && e.parentRunId !== undefined)
  const byParent = new Map<string, RunStartedEvent[]>()
  for (const c of children) byParent.set(c.parentRunId!, [...(byParent.get(c.parentRunId!) ?? []), c])
  for (const [parent, kids] of byParent) {
    // A child file linted without its parent's file cannot be judged: no spawn calls are in view.
    if (!events.some((e) => e.runId === parent)) continue
    const calls = toolEnds(events).filter((t) => t.runId === parent)
    let spawnAllowed = 0
    let continueAllowed = 0
    const continueAllowedByTarget = new Map<string, number>()
    const names: string[] = []
    for (const t of calls) {
      const a = isRec(t.args) ? t.args : {}
      if (t.toolName === "spawn-agent") { spawnAllowed += 1; if (typeof a["name"] === "string") names.push(a["name"]) }
      if (t.toolName === "spawn-agents" && Array.isArray(a["tasks"])) {
        spawnAllowed += a["tasks"].length
        for (const x of a["tasks"]) if (isRec(x) && typeof x["name"] === "string") names.push(x["name"])
      }
      if (t.toolName === "manage-agents" && a["action"] === "continue" && t.ok !== false) {
        continueAllowed += 1
        const target = continueTargetOf(a)
        if (target !== undefined) continueAllowedByTarget.set(target, (continueAllowedByTarget.get(target) ?? 0) + 1)
      }
    }
    const hasExplicit = kids.some((k) => k.isContinuation !== undefined || k.continuedFrom !== undefined)
    if (hasExplicit) {
      const continuations = kids.filter((k) => k.isContinuation === true || k.continuedFrom !== undefined)
      const spawns = kids.filter((k) => k.isContinuation !== true && k.continuedFrom === undefined)
      if (spawns.length > spawnAllowed) {
        out.push({ rule: "duplicate-continuation", runId: parent, detail: `${spawns.length} spawned child runs started but only ${spawnAllowed} spawn calls account for them` })
      }
      let targetDuplicateFlagged = false
      const byTarget = new Map<string, RunStartedEvent[]>()
      for (const k of continuations) {
        if (k.continuedFrom !== undefined) byTarget.set(k.continuedFrom, [...(byTarget.get(k.continuedFrom) ?? []), k])
      }
      const maxPerTarget = [...continueAllowedByTarget.values()].reduce((m, n) => Math.max(m, n), 0)
      for (const [target, targetKids] of byTarget) {
        const directAllowed = continueAllowedByTarget.get(target)
        const limit = directAllowed !== undefined ? directAllowed : Math.max(maxPerTarget, continueAllowed === 0 ? 0 : 1)
        if (targetKids.length > limit) {
          targetDuplicateFlagged = true
          const extra = targetKids[limit]
          out.push({
            rule: "duplicate-continuation",
            runId: parent,
            ...(extra !== undefined ? { seq: extra.seq } : {}),
            detail: `${targetKids.length} continuation child runs started for "${target}" but only ${limit} continue call(s) account for them`,
          })
        }
      }
      if (!targetDuplicateFlagged && continuations.length > continueAllowed) {
        out.push({ rule: "duplicate-continuation", runId: parent, detail: `${continuations.length} continuation child runs started but only ${continueAllowed} continue calls account for them` })
      }
    } else {
      const allowed = spawnAllowed + continueAllowed
      if (kids.length > allowed) out.push({ rule: "duplicate-continuation", runId: parent, detail: `${kids.length} child runs started but only ${allowed} spawn/continue calls account for them` })
    }
    const dupTask = kids.find((k, i) => kids.findIndex((o) => o.task === k.task) !== i)
    if (dupTask) out.push({ rule: "duplicate-continuation", runId: parent, seq: dupTask.seq, detail: "two child runs started with an identical task text" })
    const dupName = names.find((n, i) => names.indexOf(n) !== i)
    if (dupName !== undefined) out.push({ rule: "duplicate-continuation", runId: parent, detail: `sub-agent "${dupName}" was spawned twice instead of continued` })
  }
  return out
}

function requiredToolsMissing(events: ReadonlyArray<TraceEvent>, required: ReadonlyArray<string>): LintViolation[] {
  const called = new Set(toolEnds(events).map((t) => t.toolName))
  const rid = events.find((e) => e.kind === "run-started")?.runId ?? "unknown"
  return required.filter((n) => !called.has(n)).map((n) => ({ rule: "required-tool-missing" as const, runId: rid, detail: `${n} was never called (a scripted turn can be eaten by a classifier while the output still looks right)` }))
}

/** Lint one run tree. Order is stable: rule order, then trace order. */
export function lintEvents(events: ReadonlyArray<TraceEvent>, opts: LintOptions = {}): LintViolation[] {
  return [
    ...duplicateContinuations(events),
    ...recallRules(events),
    ...emptyArgLoops(events, opts.emptyArgLoopMin ?? 2),
    ...terminalOverride(events),
    ...repetitionFalseBlocks(events),
    ...pathGuardGitRef(events),
    ...recoveredErrorFailedRun(events),
    ...requiredToolsMissing(events, opts.requiredTools ?? []),
  ]
}
