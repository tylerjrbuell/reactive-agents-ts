// packages/trace/src/trace-lint.ts
// Zero-token deterministic trace invariant linter (Path C Wave 8a).

import type {
  ContractCompiledEvent, LLMExchangeEvent, RunStartedEvent,
  ToolCallEvent, ToolSurfaceResolvedEvent, TraceEvent, VerifierVerdictEvent,
} from "./events.js"
import { loadTrace } from "./replay.js"
import { verdictRejected } from "./verdict-severity.js"

/** Canonical identifier for one of the 15 deterministic Path C trace invariant lint rules. */
export type TraceLintRuleId =
  | "turn0-surface-bloat" | "prefix-hash-drift" | "utility-thinking-runaway"
  | "silent-tool-extraction-stall" | "shell-error-marked-ok" | "premature-low-pressure-masking"
  | "false-success-zero-ok-or-rejected" | "empty-args-repeat" | "short-horizon-todo-thrash"
  | "uninspected-spill-verified"
  | "false-success-uninspected-spill" | "false-success-masked-or-explicit-failure"
  | "pre-synthesis-context-wipe" | "runaway-max-tokens-escalation"
  | "history-prefix-churn"

/** Severity level of a trace lint finding. */
export type TraceLintSeverity = "error" | "warn"

/** A single invariant violation detected in a trace. */
export interface TraceLintViolation {
  readonly ruleId: TraceLintRuleId
  readonly severity: TraceLintSeverity
  readonly runId: string
  readonly model: string
  readonly seq?: number
  readonly iter?: number
  readonly detail: string
}

/** Optional thresholds and metadata overrides for {@link lintTraceEvents} and {@link lintTraceFile}. */
export interface TraceLintOptions {
  readonly filePath?: string
  readonly runId?: string
  readonly model?: string
  readonly maxTurn0Tools?: number
  readonly maxUtilityTokensOut?: number
  readonly maxUtilityDurationMs?: number
  readonly modestResultMaxChars?: number
  readonly lowPressureMaxRatio?: number
  readonly minHistoryMutationTurns?: number
}

/** Complete lint result for a single trace. */
export interface TraceLintReport {
  readonly runId: string
  readonly model: string
  readonly filePath?: string
  readonly eventCount: number
  readonly errorCount: number
  readonly warnCount: number
  readonly clean: boolean
  readonly violations: readonly TraceLintViolation[]
}

/** Aggregated cluster of violations grouped by `(ruleId, model)` and ranked by impact. */
export interface TraceLintCluster {
  readonly ruleId: TraceLintRuleId
  readonly model: string
  readonly severity: TraceLintSeverity
  readonly affectedRuns: number
  readonly affectedModels: number
  readonly impact: number
  readonly sampleRunIds: readonly string[]
}

/** Cohort-wide summary returned by {@link clusterTraceLintResults}. */
export interface TraceLintClusterSummary {
  readonly totalRuns: number
  readonly cleanRuns: number
  readonly errorCount: number
  readonly warnCount: number
  readonly topClusters: readonly TraceLintCluster[]
}

const MAIN_PURPOSES: ReadonlySet<string> = new Set(["think", "main", "reason"])
const UTILITY_PURPOSES: readonly string[] = ["extract", "classify", "verify", "title", "summarize", "compression", "judgment"]
const ARGS_REQUIRED_TOOLS: ReadonlySet<string> = new Set([
  "shell-execute", "file-read", "file-write", "http-get", "web-search", "code-execute",
  "recall", "find", "grep", "glob", "edit-file", "spawn-agent", "spawn-agents", "manage-agents", "todo",
])
const SPILL_HANDLE_RE = /\b(_tool_result_\d+|res_[0-9a-f]{8,})\b/g
const SPILL_PATH_RE = /spilled\s+to\s+([^\s,)'"]+)/gi
const SPILLED_INSPECT_CHECK_NAMES: ReadonlySet<string> = new Set([
  "spilled-observation-inspected",
  "uninspected-spilled-observation",
])
const MASKED_OR_EXPLICIT_FAILURE_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: "masked placeholder", re: /\[(?:details\s+|observation\s+|content\s+)?masked(?:\s+[^\]]{0,30})?\]/i },
  { label: "explicit failed attempt", re: /\battempt(?:s)?\s+to\s+(?:fetch|retrieve|read|load|access|query|get|inspect|obtain)\b[^.\n]{0,80}\bfailed\b/i },
  { label: "data not yet retrieved", re: /\bdata\s+not\s+yet\s+retrieved\b/i },
  { label: "unretrieved data abstention", re: /\b(?:data|content|payload|response|file|output|result|commits?|records?)\s+(?:has\s+)?not\s+(?:yet\s+)?been\s+(?:retrieved|fetched|loaded|inspected|obtained|read)\b/i },
  { label: "explicit fetch/retrieve failure", re: /\b(?:unable\s+to|could\s+not|failed\s+to)\s+(?:fetch|retrieve|load|access|obtain|inspect)\s+(?:the\s+)?(?:data|payload|response|commits?|records?|file|endpoint|url)\b/i },
]

const MASKED_OBSERVATION_STUB_RE = /^\s*\[observation masked:/i
const VOLATILE_TAIL_PREFIXES: readonly string[] = [
  "[Harness status; not the user]",
  "Goal: ",
  "Guidance:",
  "Outstanding requirements:",
  "[Prefetched inputs above; answer the user's request]",
]

type ModelLookup = (runId: string) => string
type ExchangeMessage = LLMExchangeEvent["messages"][number]
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const isEmptyObj = (v: unknown): boolean => isRec(v) && Object.keys(v).length === 0
const isRoot = (e: TraceEvent): boolean => e.depth === undefined || e.depth === 0
const asText = (v: unknown): string => (typeof v === "string" ? v : v === undefined ? "" : (JSON.stringify(v) ?? ""))

const isMainEx = (e: LLMExchangeEvent): boolean => {
  const p: string | undefined = e.purpose
  return p === undefined || MAIN_PURPOSES.has(p.toLowerCase())
}

const isUtilityEx = (e: LLMExchangeEvent): boolean => {
  const p: string | undefined = e.purpose
  return p !== undefined && UTILITY_PURPOSES.some((u) => p.toLowerCase() === u || p.toLowerCase().includes(u))
}

const viol = (
  ruleId: TraceLintRuleId,
  severity: TraceLintSeverity,
  e: { readonly runId: string; readonly seq?: number; readonly iter?: number },
  modelOf: ModelLookup,
  detail: string,
): TraceLintViolation => ({
  ruleId, severity, runId: e.runId, model: modelOf(e.runId),
  ...(e.seq !== undefined ? { seq: e.seq } : {}), ...(e.iter !== undefined ? { iter: e.iter } : {}), detail,
})

function readCfg(config: Record<string, unknown> | undefined, key: string): unknown {
  if (!config) return undefined
  if (key in config) return config[key]
  for (const k of ["mechanisms", "builder"] as const) {
    const sub = config[k]
    if (isRec(sub) && key in sub) return sub[key]
  }
  return undefined
}

const isWideToolset = (cfg: Record<string, unknown> | undefined): boolean =>
  readCfg(cfg, "toolSurfaceMode") === "all" || readCfg(cfg, "toolPosture") === "all" ||
  readCfg(cfg, "explicitTools") === true || readCfg(cfg, "toolsMode") === "all"

function resolveHorizon(events: readonly TraceEvent[], runId: string): string | undefined {
  const c = events.find((e): e is ContractCompiledEvent => e.kind === "contract-compiled" && e.runId === runId)
  if (c && c.horizon.length > 0) return c.horizon
  const s = events.find((e): e is RunStartedEvent => e.kind === "run-started" && e.runId === runId)
  const h = readCfg(s?.config, "horizon")
  return typeof h === "string" && h.length > 0 ? h : undefined
}

function buildModelLookup(events: readonly TraceEvent[], fallback: string): ModelLookup {
  const map = new Map<string, string>()
  for (const e of events) {
    if ((e.kind === "run-started" || e.kind === "llm-exchange") && e.model.length > 0 && !map.has(e.runId)) {
      map.set(e.runId, e.model)
    }
  }
  return (runId) => map.get(runId) ?? fallback
}

function lintTurn0SurfaceBloat(events: readonly TraceEvent[], rootRunId: string, modelOf: ModelLookup, maxTools: number): TraceLintViolation[] {
  if (resolveHorizon(events, rootRunId) !== "short") return []
  const started = events.find((e): e is RunStartedEvent => e.kind === "run-started" && e.runId === rootRunId)
  if (isWideToolset(started?.config)) return []
  const surfaces = events.filter((e): e is ToolSurfaceResolvedEvent => e.kind === "tool-surface-resolved" && isRoot(e) && e.iter <= 1)
  if (surfaces.some((s) => s.allocation?.mode === "all")) return []
  const firstMain = events.find((e): e is LLMExchangeEvent => e.kind === "llm-exchange" && isRoot(e) && isMainEx(e))
  if (firstMain) {
    const count = firstMain.toolSchemas?.tools.length ?? firstMain.toolSchemaNames.length
    return count > maxTools ? [viol("turn0-surface-bloat", "error", firstMain, modelOf, `Turn-0 short-horizon exchange shipped ${count} tools (max ${maxTools})`)] : []
  }
  const s0 = surfaces[0]
  return s0 && s0.visible.length > maxTools ? [viol("turn0-surface-bloat", "error", s0, modelOf, `Turn-0 short-horizon surface exposed ${s0.visible.length} tools (max ${maxTools})`)] : []
}

function lintPrefixHashDrift(events: readonly TraceEvent[], modelOf: ModelLookup): TraceLintViolation[] {
  const out: TraceLintViolation[] = []
  const byRun = new Map<string, LLMExchangeEvent[]>()
  for (const e of events) {
    if (e.kind !== "llm-exchange" || !isMainEx(e)) continue
    const list = byRun.get(e.runId)
    if (list) list.push(e)
    else byRun.set(e.runId, [e])
  }
  for (const runExchanges of byRun.values()) {
    const ordered = [...runExchanges].sort((a, b) => a.seq - b.seq || a.timestamp - b.timestamp)
    let firstHash: string | undefined
    let drifted = false
    for (const e of ordered) {
      const hash = typeof e.promptPrefixHash === "string" ? e.promptPrefixHash.trim() : ""
      if (hash.length > 0) {
        if (firstHash === undefined) firstHash = hash
        else if (hash !== firstHash && !drifted) {
          drifted = true
          out.push(viol("prefix-hash-drift", "error", e, modelOf, `promptPrefixHash drifted from "${firstHash}" to "${hash}"`))
        }
      }
      if (e.systemPromptChars === undefined || e.systemPromptChars <= 0) {
        out.push(viol("prefix-hash-drift", "error", e, modelOf, `Main exchange missing or non-positive systemPromptChars (${String(e.systemPromptChars)})`))
      }
    }
  }
  return out
}

function lintUtilityThinkingRunaway(events: readonly TraceEvent[], modelOf: ModelLookup, maxTokensOut: number, maxDurationMs: number): TraceLintViolation[] {
  const out: TraceLintViolation[] = []
  for (const e of events) {
    if (e.kind !== "llm-exchange" || !isUtilityEx(e)) continue
    const tokensOut = e.response.tokensOut ?? e.response.usage?.outputTokens ?? 0
    const timings = e.response.timings
    const effectiveDurationMs =
      timings?.loadMs !== undefined
        ? (timings.decodeMs ?? (e.response.durationMs !== undefined ? Math.max(0, e.response.durationMs - timings.loadMs) : undefined))
        : e.response.durationMs
    const reasons: string[] = []
    if (e.response.thinkingChars !== undefined && e.response.thinkingChars > 0) reasons.push(`thinkingChars=${e.response.thinkingChars}`)
    if (e.response.stopReason?.toLowerCase() === "max_tokens") reasons.push("stopReason=max_tokens")
    if (tokensOut > maxTokensOut) reasons.push(`tokensOut=${tokensOut} > ${maxTokensOut}`)
    if (e.maxTokens !== undefined && e.maxTokens > 0 && tokensOut > e.maxTokens * 1.25) reasons.push(`tokensOut=${tokensOut} > 1.25*maxTokens(${e.maxTokens})`)
    if (effectiveDurationMs !== undefined && effectiveDurationMs > maxDurationMs) {
      const label = timings?.loadMs !== undefined ? "decodeMs" : "durationMs"
      reasons.push(`${label}=${effectiveDurationMs} > ${maxDurationMs}`)
    }
    if (reasons.length > 0) out.push(viol("utility-thinking-runaway", "error", e, modelOf, `Utility (${e.purpose}) runaway: ${reasons.join(", ")}`))
  }
  return out
}

function lintSilentToolExtractionStall(events: readonly TraceEvent[], modelOf: ModelLookup): TraceLintViolation[] {
  const out: TraceLintViolation[] = []
  const byRun = new Map<string, TraceEvent[]>()
  for (const e of events) { const l = byRun.get(e.runId); if (l) l.push(e); else byRun.set(e.runId, [e]) }
  for (const runEvents of byRun.values()) {
    const started = runEvents.find((e): e is RunStartedEvent => e.kind === "run-started")
    if (readCfg(started?.config, "observationSummary") === true) continue
    const ordered = [...runEvents].sort((a, b) => a.seq - b.seq || a.timestamp - b.timestamp)
    const open: string[] = []
    for (const e of ordered) {
      if (e.kind === "tool-call-start") open.push(e.toolName)
      else if (e.kind === "tool-call-end") {
        const idx = open.indexOf(e.toolName)
        if (idx >= 0) open.splice(idx, 1); else if (open.length > 0) open.pop()
      } else if (e.kind === "llm-exchange" && typeof e.purpose === "string" && e.purpose.toLowerCase() === "extract" && open.length > 0) {
        out.push(viol("silent-tool-extraction-stall", "error", e, modelOf, `extract exchange fired while tool(s) in flight: ${open.join(", ")}`))
      }
    }
  }
  return out
}

function extractShellText(payload: unknown, extra?: Record<string, unknown>): string {
  if (typeof payload === "string") return payload
  const parts: string[] = []
  if (isRec(payload)) {
    for (const k of ["output", "stdout", "stderr", "result", "summary", "message", "text"] as const) {
      if (typeof payload[k] === "string" && payload[k].length > 0) parts.push(payload[k])
    }
    if (parts.length === 0) parts.push(asText(payload))
  }
  if (parts.length === 0 && extra) {
    for (const k of ["output", "summary", "result", "preview"] as const) {
      if (typeof extra[k] === "string" && extra[k].length > 0) parts.push(extra[k])
    }
  }
  return parts.join("\n")
}

function detectShellErrorReason(payload: unknown, extra?: Record<string, unknown>): string | undefined {
  const rec = isRec(payload) ? payload : undefined
  if (rec?.["timedOut"] === true || extra?.["timedOut"] === true) return "shell-execute marked ok despite timedOut=true"
  if (rec?.["denied"] === true || extra?.["denied"] === true) return "shell-execute marked ok despite denied=true"
  const text = extractShellText(payload, extra)
  if (/\btimed?\s*out\b/i.test(text) || /\[exit code (124|137)\]/i.test(text)) return "shell-execute marked ok despite timeout/kill signal"
  if (/\b(approval\s+denied|denied\s+by\s+(user|human|policy)|user\s+denied)\b/i.test(text)) return "shell-execute marked ok despite human/policy denial"
  const rawExit = typeof rec?.["exitCode"] === "number" ? rec["exitCode"] : typeof extra?.["exitCode"] === "number" ? extra["exitCode"] : undefined
  const m = /\[exit code (\d+)\]/i.exec(text)
  const code = rawExit ?? (m ? Number(m[1]) : undefined)
  if (code === 124 || code === 137) return `shell-execute marked ok despite timeout/kill exit code ${code}`
  if (code !== undefined && code >= 2) return `shell-execute marked ok despite exit code ${code}`
  if (code === 1) {
    if (rec && (typeof rec["stderr"] === "string" || typeof rec["stdout"] === "string")) {
      const hasErr = typeof rec["stderr"] === "string" && rec["stderr"].trim().length > 0
      const hasOut = typeof rec["stdout"] === "string" && rec["stdout"].trim().length > 0
      return hasErr && !hasOut ? "shell-execute marked ok despite exit code 1 with non-empty stderr and no stdout" : undefined
    }
    const sm = /\[stderr\]/i.exec(text)
    if (sm) {
      const before = text.slice(0, sm.index).replace(/\[exit code \d+\]/gi, "").trim()
      const after = text.slice(sm.index + sm[0].length).replace(/\[exit code \d+\]/gi, "").trim()
      if (after.length > 0 && before.length === 0) return "shell-execute marked ok despite exit code 1 with non-empty [stderr] and no stdout"
    }
  }
  return undefined
}

function lintShellErrorMarkedOk(events: readonly TraceEvent[], modelOf: ModelLookup): TraceLintViolation[] {
  const out: TraceLintViolation[] = []
  for (const e of events) {
    if (e.kind === "tool-call-end" && e.toolName === "shell-execute" && e.ok === true) {
      const reason = detectShellErrorReason(e.result)
      if (reason) out.push(viol("shell-error-marked-ok", "error", e, modelOf, reason))
    } else if (e.kind === "ledger-entry") {
      for (const entry of e.entries) {
        if ((entry["tool"] ?? entry["toolName"]) !== "shell-execute" || (entry["ok"] !== true && entry["success"] !== true)) continue
        const reason = detectShellErrorReason(entry["result"] ?? entry["output"], entry)
        if (reason) out.push(viol("shell-error-marked-ok", "error", e, modelOf, `${reason} (ledger-entry)`))
      }
    }
  }
  return out
}

function lintPrematureLowPressureMasking(events: readonly TraceEvent[], modelOf: ModelLookup, modestMaxChars: number, lowPressureMaxRatio: number): TraceLintViolation[] {
  const out: TraceLintViolation[] = []
  const exchanges = events.filter((e): e is LLMExchangeEvent => e.kind === "llm-exchange")
  const nearestEx = (runId: string, seq: number, iter: number): LLMExchangeEvent | undefined => {
    let best: LLMExchangeEvent | undefined
    let bestDist = Number.POSITIVE_INFINITY
    for (const ex of exchanges) {
      if (ex.runId !== runId) continue
      const d = Math.abs(ex.seq - seq) + (ex.iter === iter ? 0 : 10_000)
      if (d < bestDist) { bestDist = d; best = ex }
    }
    return best
  }
  for (const e of events) {
    if (e.kind === "projection-rendered" && e.compressions && e.compressions.length > 0) {
      const near = nearestEx(e.runId, e.seq, e.iter)
      const win = typeof e.window === "number" && e.window > 0 ? e.window : near?.contextWindow?.tokens
      if (!win || win <= 0) continue
      const ratio = (near?.response.tokensIn ?? near?.response.usage?.inputTokens ?? Math.ceil(e.chars / 4)) / win
      if (ratio >= lowPressureMaxRatio) continue
      for (const c of e.compressions) {
        if (c.rawChars <= modestMaxChars && c.shownChars < c.rawChars) {
          out.push(viol("premature-low-pressure-masking", "error", e, modelOf, `Projection compressed ${c.tool} (${c.rawChars}->${c.shownChars} chars) at ${(ratio * 100).toFixed(1)}% pressure`))
        }
      }
    } else if (e.kind === "llm-exchange" && e.context?.changes && e.contextWindow && e.contextWindow.tokens > 0) {
      const secTok = e.context.sections.reduce((s, x) => s + x.tokens, 0)
      const ratio = (e.response.tokensIn ?? e.response.usage?.inputTokens ?? secTok) / e.contextWindow.tokens
      if (ratio >= lowPressureMaxRatio) continue
      for (const ch of e.context.changes) {
        if (ch.change !== "compressed" && ch.change !== "compacted" && ch.change !== "dropped") continue
        const rec: Record<string, unknown> = isRec(ch) ? ch : {}
        const rawChars = ch.charsBefore ?? (typeof rec["rawChars"] === "number" ? rec["rawChars"] : typeof rec["chars"] === "number" ? rec["chars"] : undefined)
        const rawTokens = typeof rec["tokens"] === "number" ? rec["tokens"] : undefined
        const modest =
          (rawChars !== undefined && rawChars <= modestMaxChars && (ch.change === "dropped" || ch.charsAfter === undefined || ch.charsAfter < rawChars)) ||
          (rawChars === undefined && rawTokens !== undefined && rawTokens <= Math.ceil(modestMaxChars / 4))
        if (modest) out.push(viol("premature-low-pressure-masking", "error", e, modelOf, `Context item (${ch.tool ?? ch.section}) ${ch.change} at ${(ratio * 100).toFixed(1)}% pressure`))
      }
    }
  }
  return out
}

function lintFalseSuccess(events: readonly TraceEvent[], modelOf: ModelLookup): TraceLintViolation[] {
  const out: TraceLintViolation[] = []
  for (const rc of events) {
    if (rc.kind !== "run-completed" || rc.status !== "success") continue
    const verdicts = events.filter((e): e is VerifierVerdictEvent => e.kind === "verifier-verdict" && e.runId === rc.runId && e.terminal === true)
    const reasons: string[] = []
    if (verdicts.some((v) => v.severity === "reject" || verdictRejected(v))) reasons.push("terminal verifier-verdict rejected output")
    const term = rc.terminatedBy ?? rc.outcome?.terminatedBy
    if (term === "dispatcher_early_stop" || term === "controller_early_stop") {
      const tools = events.filter((e): e is ToolCallEvent => (e.kind === "tool-call-start" || e.kind === "tool-call-end") && e.runId === rc.runId)
      if (tools.length > 0 && !tools.some((t) => t.kind === "tool-call-end" && t.ok === true)) reasons.push(`${term} with 0 ok tool calls`)
    }
    if (verdicts.length > 0 && rc.outcome !== undefined && rc.outcome.verifierVerdict === null) reasons.push("terminal verifier-verdict ran but outcome.verifierVerdict is null")
    if (reasons.length > 0) out.push(viol("false-success-zero-ok-or-rejected", "error", rc, modelOf, `run-completed success despite: ${reasons.join("; ")}`))
  }
  return out
}

function lintEmptyArgsRepeat(events: readonly TraceEvent[], modelOf: ModelLookup): TraceLintViolation[] {
  const out: TraceLintViolation[] = []
  const starts = new Map<string, ToolCallEvent[]>()
  const ends = new Map<string, ToolCallEvent[]>()
  for (const e of events) {
    if (e.kind !== "tool-call-start" && e.kind !== "tool-call-end") continue
    const map = e.kind === "tool-call-start" ? starts : ends
    const k = `${e.runId}\0${e.toolName}`
    const l = map.get(k); if (l) l.push(e); else map.set(k, [e])
  }
  for (const k of new Set<string>([...starts.keys(), ...ends.keys()])) {
    const endList = ends.get(k) ?? []
    const startList = starts.get(k) ?? []
    const calls = endList.length > 0 ? endList : startList
    const empty = calls.filter((c, i) => isEmptyObj(c.args !== undefined ? c.args : startList[i]?.args) && (ARGS_REQUIRED_TOOLS.has(c.toolName) || c.ok === false))
    if (empty.length >= 1) {
      const distinctIters = new Set(empty.map((c) => (typeof c.iter === "number" && c.iter >= 0 ? `iter:${c.iter}` : `seq:${c.seq}`)))
      if (empty.length === 1 && distinctIters.size === 1) {
        const firstEmpty = empty[0]!
        if (endList.some((c) => c.ok === true && c.seq > firstEmpty.seq)) continue
      }
      const last = empty[empty.length - 1]!
      out.push(
        viol(
          "empty-args-repeat",
          distinctIters.size >= 2 ? "error" : "warn",
          last,
          modelOf,
          `${last.toolName} called with {} ${empty.length} time(s) across ${distinctIters.size} iteration(s)`,
        ),
      )
    }
  }
  return out
}

function lintShortHorizonTodoThrash(events: readonly TraceEvent[], modelOf: ModelLookup): TraceLintViolation[] {
  const out: TraceLintViolation[] = []
  for (const runId of new Set(events.map((e) => e.runId))) {
    if (resolveHorizon(events, runId) !== "short") continue
    const ends = events.filter((e): e is ToolCallEvent => e.kind === "tool-call-end" && e.runId === runId && e.toolName === "todo")
    const calls = ends.length > 0 ? ends : events.filter((e): e is ToolCallEvent => e.kind === "tool-call-start" && e.runId === runId && e.toolName === "todo")
    if (calls.length >= 2) out.push(viol("short-horizon-todo-thrash", "error", calls[1]!, modelOf, `todo called ${calls.length} times on a short-horizon run`))
  }
  return out
}

function runClaimsVerified(events: readonly TraceEvent[], runId: string): boolean {
  return events.some((e) => {
    if (e.runId !== runId) return false
    if (e.kind === "verifier-verdict" && e.terminal === true) return e.verified === true || e.checks.some((c) => c.name === "tool-grounded" && c.passed === true)
    return e.kind === "run-completed" && (e.outcome?.verifierVerdict?.verified === true || e.outcome?.provenance === "tool-artifact")
  })
}

function lintUninspectedSpillVerified(events: readonly TraceEvent[], modelOf: ModelLookup): TraceLintViolation[] {
  const out: TraceLintViolation[] = []
  for (const runId of new Set(events.map((e) => e.runId))) {
    if (!runClaimsVerified(events, runId)) continue
    const spills: { readonly seq: number; readonly iter: number; readonly ref?: string }[] = []
    const seen = new Set<string>()
    const add = (seq: number, iter: number, ref?: string): void => {
      if (ref !== undefined) { if (seen.has(ref)) return; seen.add(ref) }
      spills.push({ seq, iter, ...(ref !== undefined ? { ref } : {}) })
    }
    for (const e of events) {
      if (e.runId !== runId) continue
      if (e.kind === "llm-exchange" && e.context?.changes) {
        for (const ch of e.context.changes) if (ch.change === "spilled") add(e.seq, e.iter, ch.ref)
      } else if (e.kind === "tool-call-end") {
        const text = asText(e.result)
        for (const m of text.matchAll(SPILL_HANDLE_RE)) add(e.seq, e.iter, m[1])
        for (const m of text.matchAll(SPILL_PATH_RE)) add(e.seq, e.iter, m[1])
      }
    }
    if (spills.length === 0) continue
    const inspections = events.filter(
      (e): e is ToolCallEvent => (e.kind === "tool-call-start" || e.kind === "tool-call-end") && e.runId === runId && (e.toolName === "recall" || e.toolName === "file-read"),
    )
    for (const s of spills) {
      if (!inspections.some((c) => c.seq > s.seq && (s.ref === undefined || asText(c.args).includes(s.ref)))) {
        out.push(viol("uninspected-spill-verified", "warn", { runId, seq: s.seq, iter: s.iter }, modelOf, `Spilled tool output${s.ref ? ` (${s.ref})` : ""} was never inspected via recall/file-read before verified completion`))
      }
    }
  }
  return out
}

function lintFalseSuccessUninspectedSpill(events: readonly TraceEvent[], modelOf: ModelLookup): TraceLintViolation[] {
  const out: TraceLintViolation[] = []
  for (const rc of events) {
    if (rc.kind !== "run-completed" || rc.status !== "success") continue
    const outcomeFailed =
      (rc.outcome?.verifierVerdict?.failedChecks.some((c) => SPILLED_INSPECT_CHECK_NAMES.has(c.toLowerCase())) ?? false) ||
      (rc.outcome?.outstanding?.some((c) => SPILLED_INSPECT_CHECK_NAMES.has(c.toLowerCase())) ?? false)
    const verdicts = events
      .filter((e): e is VerifierVerdictEvent => e.kind === "verifier-verdict" && e.runId === rc.runId)
      .sort((a, b) => a.seq - b.seq || a.timestamp - b.timestamp)
    let latestCheckPassed: boolean | undefined
    let failedCheckName = "spilled-observation-inspected"
    for (const v of verdicts) {
      for (const c of v.checks) {
        if (SPILLED_INSPECT_CHECK_NAMES.has(c.name.toLowerCase())) {
          latestCheckPassed = c.passed
          if (!c.passed) failedCheckName = c.name
        }
      }
    }
    if (outcomeFailed || latestCheckPassed === false) {
      out.push(
        viol(
          "false-success-uninspected-spill",
          "error",
          rc,
          modelOf,
          `run-completed status:"success" despite failed ${failedCheckName} check`,
        ),
      )
    }
  }
  return out
}

function lintFalseSuccessMaskedOrExplicitFailure(events: readonly TraceEvent[], modelOf: ModelLookup): TraceLintViolation[] {
  const out: TraceLintViolation[] = []
  for (const rc of events) {
    if (rc.kind !== "run-completed" || rc.status !== "success") continue
    let finalText = typeof rc.output === "string" && rc.output.trim().length > 0 ? rc.output : ""
    if (finalText.length === 0) {
      const mainExs = events
        .filter((e): e is LLMExchangeEvent => e.kind === "llm-exchange" && e.runId === rc.runId && isMainEx(e) && e.seq <= rc.seq)
        .sort((a, b) => a.seq - b.seq || a.timestamp - b.timestamp)
      finalText = mainExs[mainExs.length - 1]?.response.content ?? ""
    }
    if (finalText.trim().length === 0) continue
    const hit = MASKED_OR_EXPLICIT_FAILURE_PATTERNS.find((p) => p.re.test(finalText))
    if (hit) {
      out.push(
        viol(
          "false-success-masked-or-explicit-failure",
          "error",
          rc,
          modelOf,
          `run-completed status:"success" with ${hit.label} in final output`,
        ),
      )
    }
  }
  return out
}

function hasRecordedCompactionBetween(
  events: readonly TraceEvent[],
  runId: string,
  prevSeq: number,
  last: LLMExchangeEvent,
): boolean {
  if (last.context?.changes?.some((ch) => ch.change === "compacted" || ch.change === "compressed" || ch.change === "dropped")) {
    return true
  }
  return events.some((e) => {
    if (e.runId !== runId || e.seq <= prevSeq || e.seq > last.seq) return false
    if (e.kind === "curator-decision") return e.action === "compressed" || e.action === "dropped"
    if (e.kind === "projection-rendered") return e.droppedRefs.length > 0 || (e.compressions !== undefined && e.compressions.length > 0)
    if (e.kind === "state-patch-applied") return /compact|compress|prune|trim/i.test(e.patchKind)
    if (e.kind === "intervention-dispatched") return /compact|compress/i.test(e.patchKind) || /compact|compress/i.test(e.decisionType)
    if (e.kind === "guard-fired") return /compact|compress/i.test(e.guard)
    if (e.kind === "llm-exchange") {
      const p: string | undefined = e.purpose
      return p !== undefined && /compact|compress|summar/i.test(p)
    }
    return false
  })
}

function lintPreSynthesisContextWipe(events: readonly TraceEvent[], modelOf: ModelLookup): TraceLintViolation[] {
  const out: TraceLintViolation[] = []
  const byRun = new Map<string, LLMExchangeEvent[]>()
  for (const e of events) {
    if (e.kind !== "llm-exchange" || !isMainEx(e)) continue
    const list = byRun.get(e.runId)
    if (list) list.push(e)
    else byRun.set(e.runId, [e])
  }
  for (const [runId, runExchanges] of byRun.entries()) {
    if (runExchanges.length < 2) continue
    const ordered = [...runExchanges].sort((a, b) => a.seq - b.seq || a.timestamp - b.timestamp)
    const prev = ordered[ordered.length - 2]!
    const last = ordered[ordered.length - 1]!
    if (last.response.stopReason === "error") continue
    if (last.response.toolCalls !== undefined && last.response.toolCalls.length > 0) continue
    const prevTokens = prev.response.tokensIn ?? prev.response.usage?.inputTokens
    const lastTokens = last.response.tokensIn ?? last.response.usage?.inputTokens
    if (prevTokens === undefined || prevTokens <= 0 || lastTokens === undefined) continue
    if (lastTokens >= prevTokens * 0.5) continue
    if (hasRecordedCompactionBetween(events, runId, prev.seq, last)) continue
    const dropPct = (((prevTokens - lastTokens) / prevTokens) * 100).toFixed(1)
    out.push(
      viol(
        "pre-synthesis-context-wipe",
        "error",
        last,
        modelOf,
        `Prompt tokens dropped ${prevTokens}->${lastTokens} (-${dropPct}%) immediately before final answer without recorded compaction`,
      ),
    )
  }
  return out
}

function readMaxTokens(e: LLMExchangeEvent): number | undefined {
  if (typeof e.maxTokens === "number" && e.maxTokens > 0) return e.maxTokens
  const rec: Record<string, unknown> = isRec(e) ? e : {}
  const alt = rec["maxOutputTokens"]
  return typeof alt === "number" && alt > 0 ? alt : undefined
}

function lintRunawayMaxTokensEscalation(events: readonly TraceEvent[], modelOf: ModelLookup): TraceLintViolation[] {
  const out: TraceLintViolation[] = []
  const byRun = new Map<string, LLMExchangeEvent[]>()
  for (const e of events) {
    if (e.kind !== "llm-exchange" || !isMainEx(e)) continue
    const list = byRun.get(e.runId)
    if (list) list.push(e)
    else byRun.set(e.runId, [e])
  }
  for (const runExchanges of byRun.values()) {
    const ordered = [...runExchanges].sort((a, b) => a.seq - b.seq || a.timestamp - b.timestamp)
    let priorZeroToolMaxStop: number | undefined
    for (const e of ordered) {
      const curMax = readMaxTokens(e)
      if (priorZeroToolMaxStop !== undefined && curMax !== undefined && curMax >= priorZeroToolMaxStop * 3) {
        const ratio = (curMax / priorZeroToolMaxStop).toFixed(1)
        out.push(
          viol(
            "runaway-max-tokens-escalation",
            "error",
            e,
            modelOf,
            `maxTokens escalated ${priorZeroToolMaxStop}->${curMax} (${ratio}x) after a 0-tool max_tokens stop`,
          ),
        )
      }
      const isMaxStop = e.response.stopReason?.toLowerCase() === "max_tokens"
      const zeroTools = e.response.toolCalls === undefined || e.response.toolCalls.length === 0
      if (isMaxStop && zeroTools && curMax !== undefined) {
        priorZeroToolMaxStop = priorZeroToolMaxStop === undefined ? curMax : Math.min(priorZeroToolMaxStop, curMax)
      } else if (!isMaxStop) {
        priorZeroToolMaxStop = undefined
      }
    }
  }
  return out
}

const isVolatileTailMessage = (m: ExchangeMessage): boolean => {
  if (m.role !== "user") return false
  const trimmed = m.content.trimStart()
  return VOLATILE_TAIL_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
}

function stripVolatileTail(messages: readonly ExchangeMessage[]): readonly ExchangeMessage[] {
  let end = messages.length
  while (end > 1 && isVolatileTailMessage(messages[end - 1]!)) {
    end--
  }
  return end === messages.length ? messages : messages.slice(0, end)
}

function lintHistoryPrefixChurn(
  events: readonly TraceEvent[],
  modelOf: ModelLookup,
  minMutationTurns: number,
): TraceLintViolation[] {
  const out: TraceLintViolation[] = []
  const byRun = new Map<string, LLMExchangeEvent[]>()
  for (const e of events) {
    if (e.kind !== "llm-exchange" || !isMainEx(e)) continue
    const list = byRun.get(e.runId)
    if (list) list.push(e)
    else byRun.set(e.runId, [e])
  }
  for (const runExchanges of byRun.values()) {
    if (runExchanges.length < 2) continue
    const ordered = [...runExchanges].sort((a, b) => a.seq - b.seq || a.timestamp - b.timestamp)
    let mutationTurns = 0
    let totalMutatedMessages = 0
    let firstChurnExchange: LLMExchangeEvent | undefined
    let remutatedStubCount = 0
    let firstRemutatedStubExchange: LLMExchangeEvent | undefined
    let firstRemutatedStubDetail: string | undefined

    let prevHist = stripVolatileTail(ordered[0]!.messages)
    for (let idx = 1; idx < ordered.length; idx++) {
      const curr = ordered[idx]!
      const currHist = stripVolatileTail(curr.messages)
      const sharedLen = Math.min(prevHist.length, currHist.length)
      let mutatedThisTurn = 0
      for (let i = 0; i < sharedLen; i++) {
        const prevM = prevHist[i]!
        const currM = currHist[i]!
        if (prevM.role === currM.role && prevM.content === currM.content) continue
        mutatedThisTurn++
        if (MASKED_OBSERVATION_STUB_RE.test(prevM.content)) {
          remutatedStubCount++
          if (firstRemutatedStubExchange === undefined) {
            firstRemutatedStubExchange = curr
            firstRemutatedStubDetail = `msg[${i}] (${prevM.content.length}->${currM.content.length} chars)`
          }
        }
      }
      if (mutatedThisTurn > 0) {
        mutationTurns++
        totalMutatedMessages += mutatedThisTurn
        if (mutationTurns === minMutationTurns && firstChurnExchange === undefined) {
          firstChurnExchange = curr
        }
      }
      prevHist = currHist
    }

    const hasRepeatedChurn = mutationTurns >= minMutationTurns
    const hasRemutatedStub = remutatedStubCount > 0
    if (!hasRepeatedChurn && !hasRemutatedStub) continue

    const anchor =
      firstRemutatedStubExchange !== undefined && firstChurnExchange !== undefined
        ? firstRemutatedStubExchange.seq <= firstChurnExchange.seq
          ? firstRemutatedStubExchange
          : firstChurnExchange
        : (firstRemutatedStubExchange ?? firstChurnExchange!)

    const reasons: string[] = []
    if (hasRepeatedChurn) {
      reasons.push(
        `${mutationTurns}/${ordered.length - 1} consecutive turns mutated mid-history prefix (${totalMutatedMessages} message slot(s))`,
      )
    }
    if (hasRemutatedStub) {
      reasons.push(
        `re-mutated already-masked [observation masked: ...] stub ${remutatedStubCount} time(s) (first at ${firstRemutatedStubDetail})`,
      )
    }
    out.push(viol("history-prefix-churn", "error", anchor, modelOf, `History prefix churn: ${reasons.join("; ")}`))
  }
  return out
}

/**
 * Lint a trace event stream against all 15 deterministic Path C invariant rules.
 * Pure and zero-token: never invokes an LLM or performs I/O.
 *
 * @param events Trace events for one run (or delegation tree).
 * @param options Optional metadata overrides and rule thresholds.
 */
export function lintTraceEvents(events: readonly TraceEvent[], options?: TraceLintOptions): TraceLintReport {
  const rootStart = events.find((e): e is RunStartedEvent => e.kind === "run-started" && isRoot(e))
    ?? events.find((e): e is RunStartedEvent => e.kind === "run-started")
  const firstEx = events.find((e): e is LLMExchangeEvent => e.kind === "llm-exchange")
  const runId = options?.runId ?? rootStart?.runId ?? events[0]?.runId ?? "unknown"
  const model = options?.model ?? rootStart?.model ?? firstEx?.model ?? "unknown"
  const modelOf = buildModelLookup(events, model)

  const violations: TraceLintViolation[] = [
    ...lintTurn0SurfaceBloat(events, runId, modelOf, options?.maxTurn0Tools ?? 11),
    ...lintPrefixHashDrift(events, modelOf),
    ...lintUtilityThinkingRunaway(events, modelOf, options?.maxUtilityTokensOut ?? 1500, options?.maxUtilityDurationMs ?? 15000),
    ...lintSilentToolExtractionStall(events, modelOf),
    ...lintShellErrorMarkedOk(events, modelOf),
    ...lintPrematureLowPressureMasking(events, modelOf, options?.modestResultMaxChars ?? 4000, options?.lowPressureMaxRatio ?? 0.55),
    ...lintFalseSuccess(events, modelOf),
    ...lintEmptyArgsRepeat(events, modelOf),
    ...lintShortHorizonTodoThrash(events, modelOf),
    ...lintUninspectedSpillVerified(events, modelOf),
    ...lintFalseSuccessUninspectedSpill(events, modelOf),
    ...lintFalseSuccessMaskedOrExplicitFailure(events, modelOf),
    ...lintPreSynthesisContextWipe(events, modelOf),
    ...lintRunawayMaxTokensEscalation(events, modelOf),
    ...lintHistoryPrefixChurn(events, modelOf, options?.minHistoryMutationTurns ?? 3),
  ]
  const errorCount = violations.filter((v) => v.severity === "error").length
  const warnCount = violations.length - errorCount
  return {
    runId, model, ...(options?.filePath !== undefined ? { filePath: options.filePath } : {}),
    eventCount: events.length, errorCount, warnCount, clean: errorCount === 0 && warnCount === 0, violations,
  }
}

/**
 * Load a JSONL trace file from disk via {@link loadTrace} and lint its events
 * against all 15 deterministic Path C invariant rules.
 *
 * @param filePath Path to a `.jsonl` trace file.
 * @param options Optional metadata overrides and rule thresholds.
 */
export async function lintTraceFile(filePath: string, options?: TraceLintOptions): Promise<TraceLintReport> {
  const trace = await loadTrace(filePath)
  return lintTraceEvents(trace.events, { ...options, filePath: options?.filePath ?? filePath })
}

/**
 * Cluster lint violations across a cohort of trace reports by `(ruleId, model)`
 * and rank clusters by `impact = affectedRuns * affectedModels * severityWeight`
 * (`error = 3`, `warn = 1`).
 *
 * @param reports Lint reports produced by {@link lintTraceEvents} or {@link lintTraceFile}.
 */
export function clusterTraceLintResults(reports: readonly TraceLintReport[]): TraceLintClusterSummary {
  let cleanRuns = 0
  let errorCount = 0
  let warnCount = 0
  const modelsByRule = new Map<TraceLintRuleId, Set<string>>()
  const buckets = new Map<string, { readonly ruleId: TraceLintRuleId; readonly model: string; severity: TraceLintSeverity; readonly runIds: Set<string> }>()

  for (const r of reports) {
    if (r.clean) cleanRuns++
    errorCount += r.errorCount
    warnCount += r.warnCount
    for (const v of r.violations) {
      let rm = modelsByRule.get(v.ruleId)
      if (!rm) { rm = new Set<string>(); modelsByRule.set(v.ruleId, rm) }
      rm.add(v.model)
      const key = `${v.ruleId}\0${v.model}`
      let b = buckets.get(key)
      if (!b) { b = { ruleId: v.ruleId, model: v.model, severity: v.severity, runIds: new Set<string>() }; buckets.set(key, b) }
      else if (v.severity === "error") b.severity = "error"
      b.runIds.add(v.runId)
    }
  }

  const topClusters: TraceLintCluster[] = [...buckets.values()].map((b) => ({
    ruleId: b.ruleId, model: b.model, severity: b.severity,
    affectedRuns: b.runIds.size, affectedModels: modelsByRule.get(b.ruleId)?.size ?? 1,
    impact: b.runIds.size * (modelsByRule.get(b.ruleId)?.size ?? 1) * (b.severity === "error" ? 3 : 1),
    sampleRunIds: [...b.runIds].slice(0, 5),
  }))
  topClusters.sort((a, b) => b.impact - a.impact || b.affectedRuns - a.affectedRuns || a.ruleId.localeCompare(b.ruleId) || a.model.localeCompare(b.model))
  return { totalRuns: reports.length, cleanRuns, errorCount, warnCount, topClusters }
}
