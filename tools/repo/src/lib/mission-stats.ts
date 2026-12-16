/**
 * Per-mission numbers for one subagent type (`repo session-stats --agent-type <warden>`). A mission is one
 * subagent transcript `<session>/subagents/agent-<id>.jsonl` whose sibling `agent-<id>.meta.json` names the
 * agent type; its warden denies and UpwardReport outcome come from the wardens ledger joined on
 * `agent_id = <id>`. Pure: the command reads the files and passes text in.
 */
import { basename, dirname, join, resolve } from "node:path"
import { addUsage, blocks, hookDenyRule, isRec, type MessageUsage, recordUsage, resultText, str, type TokenTotals, zeroTokens } from "./transcript.ts"

/** What one subagent transcript says about its mission. */
export interface MissionTranscript {
  /** First `timestamp` in the transcript (epoch ms); undefined when no line carries one. */
  startMs: number | undefined
  /** Model-call tokens, one count per assistant message id. */
  tokens: TokenTotals
  /** tool_results carrying the repo hook deny marker. */
  hookDenies: number
  /** Read calls whose `file_path` was already read earlier in the mission (the extras only). */
  repeatedReads: number
}

/** Measure one subagent transcript. Malformed lines are skipped. */
export function measureMission(text: string): MissionTranscript {
  let startMs: number | undefined
  let hookDenies = 0
  let repeatedReads = 0
  const usage = new Map<string, MessageUsage>()
  const readPaths = new Set<string>()
  const readIds = new Set<string>()
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue
    let doc: unknown
    try {
      doc = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRec(doc)) continue
    if (startMs === undefined) {
      const t = Date.parse(str(doc.timestamp) ?? "")
      if (!Number.isNaN(t)) startMs = t
    }
    if (!isRec(doc.message)) continue
    const content = doc.message.content
    if (doc.type === "assistant") {
      recordUsage(doc.message, true, usage)
      for (const b of blocks(content)) {
        if (b.type !== "tool_use" || b.name !== "Read") continue
        const id = str(b.id)
        if (id !== undefined && readIds.has(id)) continue
        if (id !== undefined) readIds.add(id)
        const path = isRec(b.input) ? str(b.input.file_path) : undefined
        if (path === undefined) continue
        if (readPaths.has(path)) repeatedReads++
        else readPaths.add(path)
      }
    } else if (doc.type === "user") {
      for (const b of blocks(content)) if (b.type === "tool_result" && hookDenyRule(resultText(b.content)) !== undefined) hookDenies++
    }
  }
  const tokens = zeroTokens()
  for (const m of usage.values()) addUsage(tokens, m)
  return { startMs, tokens, hookDenies, repeatedReads }
}

/** An agent's last UpwardReport check in the ledger. */
export interface LedgerReport {
  valid: boolean
  status: string | null
}

/** Ledger records for one `agent_id`. */
export interface LedgerAgent {
  /** `event: deny` records (warn mode included: they log what enforce mode would block). */
  denies: number
  /** The LAST `event: report` record; undefined when the agent has none. */
  report?: LedgerReport
}

/** Parse `.wardens/ledger.jsonl` text into records per `agent_id`. Torn lines are skipped; file order decides "last". */
export function parseLedger(text: string): Map<string, LedgerAgent> {
  const out = new Map<string, LedgerAgent>()
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue
    let doc: unknown
    try {
      doc = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRec(doc)) continue
    const id = str(doc.agent_id)
    if (id === undefined || (doc.event !== "deny" && doc.event !== "report")) continue
    const agent = out.get(id) ?? { denies: 0 }
    if (doc.event === "deny") agent.denies++
    else agent.report = { valid: doc.valid === true, status: str(doc.status) ?? null }
    out.set(id, agent)
  }
  return out
}

/** Where the ledger was found and why. */
export interface LedgerLocation {
  path: string
  source: "--ledger" | "WARDEN_LEDGER_PATH" | "WARDEN_LEDGER_DIR" | "main checkout" | "local"
}

/** Inputs to {@link resolveLedgerPath}; `git` holds absolute, real paths from `git rev-parse` (null outside git). */
export interface LedgerInputs {
  flag?: string
  env: Readonly<Record<string, string | undefined>>
  git: { gitDir: string; commonDir: string } | null
}

const LEDGER_REL = join(".wardens", "ledger.jsonl")

/**
 * Resolve the wardens ledger the way the wardens CLI does: `--ledger`, then `WARDEN_LEDGER_PATH`, then
 * `WARDEN_LEDGER_DIR/ledger.jsonl`, then the main checkout's `.wardens/ledger.jsonl` when `root` is a
 * linked worktree of a non-bare repo (common dir named `.git`), then `<root>/.wardens/ledger.jsonl`.
 * Relative env values resolve against `root`.
 */
export function resolveLedgerPath(root: string, inputs: LedgerInputs): LedgerLocation {
  if (inputs.flag !== undefined) return { path: resolve(root, inputs.flag), source: "--ledger" }
  const envPath = inputs.env.WARDEN_LEDGER_PATH?.trim() ?? ""
  if (envPath.length > 0) return { path: resolve(root, envPath), source: "WARDEN_LEDGER_PATH" }
  const envDir = inputs.env.WARDEN_LEDGER_DIR?.trim() ?? ""
  if (envDir.length > 0) return { path: join(resolve(root, envDir), "ledger.jsonl"), source: "WARDEN_LEDGER_DIR" }
  const g = inputs.git
  if (g !== null && g.gitDir !== g.commonDir && basename(g.commonDir) === ".git") return { path: join(dirname(g.commonDir), LEDGER_REL), source: "main checkout" }
  return { path: join(root, LEDGER_REL), source: "local" }
}

/** One measured mission (a `--json` row). */
export interface MissionRow {
  agentId: string
  sessionId: string
  /** ISO start time (first transcript timestamp), null when unknown. */
  start: string | null
  /** input + cacheCreate + output. */
  billed: number
  cacheRead: number
  modelCalls: number
  /** The ledger holds at least one deny or report record for this agent id. */
  inLedger: boolean
  /** Ledger `event: deny` records; 0 when `inLedger` is false. */
  wardenDenies: number
  hookDenies: number
  repeatedReads: number
  /** Last ledger report, or `unknown` when the ledger has none for this agent (not counted as invalid). */
  report: LedgerReport | "unknown"
}

/** Build a row from a measured transcript and the ledger records for its agent id. */
export function missionRow(agentId: string, sessionId: string, t: MissionTranscript, ledger: LedgerAgent | undefined): MissionRow {
  return {
    agentId,
    sessionId,
    start: t.startMs === undefined ? null : new Date(t.startMs).toISOString(),
    billed: t.tokens.input + t.tokens.cacheCreate + t.tokens.output,
    cacheRead: t.tokens.cacheRead,
    modelCalls: t.tokens.modelCalls,
    inLedger: ledger !== undefined,
    wardenDenies: ledger?.denies ?? 0,
    hookDenies: t.hookDenies,
    repeatedReads: t.repeatedReads,
    report: ledger?.report ?? "unknown",
  }
}

/** True when `startMs` lies in [sinceMs, untilMs); with a bound set, an unknown start is out. */
export function inWindow(startMs: number | undefined, sinceMs: number | undefined, untilMs: number | undefined): boolean {
  if (sinceMs === undefined && untilMs === undefined) return true
  if (startMs === undefined) return false
  return (sinceMs === undefined || startMs >= sinceMs) && (untilMs === undefined || startMs < untilMs)
}

/**
 * Quantile `q` (0..1) of ascending `sorted` by linear interpolation between closest ranks (numpy's
 * default, Hyndman-Fan type 7). `sorted` must be non-empty.
 */
export function quantile(sorted: readonly number[], q: number): number {
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  const a = sorted[lo] as number
  return a + ((sorted[hi] as number) - a) * (pos - lo)
}

/** Median and interquartile bounds. */
export interface Spread {
  median: number
  p25: number
  p75: number
}

/** {@link Spread} of `values` (any order); null when empty. */
export function spread(values: readonly number[]): Spread | null {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  return { median: quantile(s, 0.5), p25: quantile(s, 0.25), p75: quantile(s, 0.75) }
}

/** A per-mission metric: spread across missions plus the total. */
export interface Metric {
  spread: Spread | null
  total: number
}

/** Aggregate over the missions of one agent type. */
export interface MissionSummary {
  n: number
  /** Subagent transcripts in the scanned dirs with no `.meta.json` (agent type unknown, skipped). */
  noMeta: number
  billed: Metric
  cacheRead: Metric
  wardenDenies: Metric
  hookDenies: Metric
  repeatedReads: Metric
  /** Missions with any ledger record; warden denies are observed only for these (the rest count 0). */
  inLedger: number
  /** Missions with a ledger report; `valid`/`completed` count among them. */
  reported: number
  valid: number
  completed: number
  unknown: number
}

const metric = (rows: readonly MissionRow[], pick: (r: MissionRow) => number): Metric => {
  const v = rows.map(pick)
  return { spread: spread(v), total: v.reduce((a, b) => a + b, 0) }
}

/** Summarize rows; report rates count only missions whose report is known. */
export function summarizeMissions(rows: readonly MissionRow[], noMeta: number): MissionSummary {
  const known = rows.flatMap((r) => (r.report === "unknown" ? [] : [r.report]))
  return {
    n: rows.length,
    noMeta,
    billed: metric(rows, (r) => r.billed),
    cacheRead: metric(rows, (r) => r.cacheRead),
    wardenDenies: metric(rows, (r) => r.wardenDenies),
    hookDenies: metric(rows, (r) => r.hookDenies),
    repeatedReads: metric(rows, (r) => r.repeatedReads),
    inLedger: rows.filter((r) => r.inLedger).length,
    reported: known.length,
    valid: known.filter((r) => r.valid).length,
    completed: known.filter((r) => r.status === "completed").length,
    unknown: rows.length - known.length,
  }
}

const fmt = (x: number): string => (Number.isInteger(x) ? String(x) : x.toFixed(1))
const ratio = (k: number, n: number): string => `${k}/${n} reported${n === 0 ? "" : ` (${((k / n) * 100).toFixed(1)}%)`}`

/** Summary lines (no `next:`): one per metric, medians with p25..p75 and totals. */
export function formatSummary(s: MissionSummary): string[] {
  const line = (label: string, m: Metric): string =>
    m.spread === null ? `  ${label}: n/a` : `  ${label}: median ${fmt(m.spread.median)} (p25..p75 ${fmt(m.spread.p25)}..${fmt(m.spread.p75)}), total ${m.total}`
  return [
    line("billed tokens/mission (input+cacheCreate+output)", s.billed),
    line("cache-read tokens/mission", s.cacheRead),
    line("warden denies/mission", s.wardenDenies),
    line("hook denies/mission", s.hookDenies),
    line("repeated reads/mission", s.repeatedReads),
    `  report: valid ${ratio(s.valid, s.reported)}, completed ${ratio(s.completed, s.reported)}, unknown ${s.unknown}`,
  ]
}
