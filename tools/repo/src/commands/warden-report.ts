import { readFileSync } from "node:fs"
import { parse } from "yaml"
import type { Command } from "../cli.ts"
import { flagValue, rejectUnknown, splitArgs } from "../lib/args.ts"
import { missingConstraints, STANDING_CONSTRAINTS, yamlBlock, type StandingConstraint } from "../lib/brief-constraints.ts"
import { validateProposals } from "../lib/warden-memory.ts"

const STANDING_CONSTRAINT_COUNT = STANDING_CONSTRAINTS.length

/** What the parent thread does with a warden's UpwardReport (AGENTS.md Dispatcher FSM). There is no `accept`: acceptance follows a passing verifier. */
export type NextAction = "verify" | "verify-with-ablation" | "redispatch" | "escalate" | "surface-blocker" | "reroute" | "gate"

/** Result of validating an UpwardReport. */
export interface ReportCheck {
  valid: boolean
  errors: readonly string[]
  next: NextAction
  /** Set on a `completed` report that also requires escalation: the reason to put to the user. */
  escalationReason?: string
  /** Count of real entries in `planned-actions` (or legacy `planned-actions-pending-approval`); absent when zero. */
  pendingActions?: number
  /** Count of valid entries in the optional `memory-proposals` list (repo-local extension); absent when zero. */
  memoryProposals?: number
}

/** Contract v2 (tylerjrbuell/wardens upward-report skill, vendored in .agents/skills/upward-report). */
const STATUSES = ["completed", "failed", "blocked", "denied-by-authority", "needs-approval"] as const
type Status = (typeof STATUSES)[number]
const CONFIDENCE_FLOOR = 0.7
/** v2 name first; the v1 name is still accepted so pre-v2 reports keep validating. */
const PLANNED_KEYS = ["planned-actions", "planned-actions-pending-approval"] as const

/** Exact human-readable follow-up per action. */
export const NEXT_GUIDANCE: Readonly<Record<NextAction, string>> = {
  verify: "verify — run bun run repo verify <pkg-dir> for the files in the report",
  "verify-with-ablation":
    "verify-with-ablation — run bun run repo verify <pkg-dir>, then ablation-warden if the change is a new mechanism; do not re-prompt the warden",
  redispatch: "redispatch — re-dispatch the warden with attempt + 1 and the report's blockers in MissionBrief.prior-blockers",
  escalate: "escalate — ask the user (AskUserQuestion); do not retry or widen authority",
  "surface-blocker": "surface-blocker — report the blocker to the user; do not re-dispatch",
  reroute:
    "reroute — run bun run repo scope <blocked path>; dispatch the owning warden with that part of the mission; no owner -> escalate (authority widening is the user's call)",
  gate: "gate — put planned-actions to the user; if approved, re-dispatch with them under MissionBrief.approved-actions",
}

/** The last `upward-report:` block (fenced or bare) as a YAML document, or null. */
function lastBlock(text: string): string | null {
  return yamlBlock(text, "upward-report")
}

/** Result of checking a MissionBrief for the standing constraints. Warnings only: a brief is never rejected here. */
export interface BriefCheck {
  found: boolean
  missing: readonly StandingConstraint[]
}

/** Find the last `mission-brief:` block in `text` and list the standing constraints it does not mention. */
export function checkBrief(text: string): BriefCheck {
  const block = yamlBlock(text, "mission-brief")
  return block === null ? { found: false, missing: [] } : { found: true, missing: missingConstraints(block) }
}

const BRIEF_SKILL = ".agents/skills/mission-brief/SKILL.md#standing-constraints"

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function stringList(v: unknown): readonly string[] | null {
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null
}

/** Entries that say something: a lone "none" (any case) is the template's way of writing an empty list. */
function realEntries(v: unknown): readonly string[] {
  return (stringList(v) ?? []).filter((x) => x.trim().length > 0 && x.trim().toLowerCase() !== "none")
}

/** Human-readable follow-up for a check, including the approval gate line when actions are pending. */
export function guidance(c: ReportCheck): string[] {
  const lines: string[] = []
  if (c.pendingActions !== undefined && c.pendingActions > 0)
    lines.push(`gate: ${c.pendingActions} pending action(s) need parent approval before execution`)
  if (c.memoryProposals !== undefined && c.memoryProposals > 0)
    lines.push(`memory: ${c.memoryProposals} proposal(s); after accepting the work, merge them with bun run warden memory promote <warden> <report-file> [--only 1,3]`)
  const text =
    c.escalationReason !== undefined
      ? `escalate — ask the user (AskUserQuestion) about: ${c.escalationReason}; verify only after the user answers`
      : NEXT_GUIDANCE[c.next]
  lines.push(`next: ${text}`)
  return lines
}

/**
 * Validate the last `upward-report:` block in `text` against `.agents/skills/upward-report/SKILL.md`
 * and route it per the Dispatcher FSM. Invalid or absent reports route to `escalate`.
 * `retriesRemaining` comes from the MissionBrief's `retries-allowed` minus attempts used.
 */
export function checkUpwardReport(text: string, retriesRemaining: number): ReportCheck {
  const bad = (errors: readonly string[]): ReportCheck => ({ valid: false, errors, next: "escalate" })
  const block = lastBlock(text)
  if (block === null) return bad(["no `upward-report:` block found"])
  let doc: unknown
  try {
    doc = parse(block)
  } catch (e) {
    return bad([`upward-report block is not valid YAML: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`])
  }
  const r = isObject(doc) ? doc["upward-report"] : undefined
  if (!isObject(r)) return bad(["`upward-report:` must be a mapping"])

  const errors: string[] = []
  const status = r.status
  if (typeof status !== "string" || !STATUSES.includes(status as Status))
    errors.push(`status must be one of ${STATUSES.join(" | ")} (got ${JSON.stringify(status)})`)
  const confidence = r.confidence
  if (typeof confidence !== "number" || Number.isNaN(confidence) || confidence < 0 || confidence > 1)
    errors.push(`confidence must be a number in 0..1 (got ${JSON.stringify(confidence)})`)
  if (typeof r["escalation-required"] !== "boolean") errors.push("escalation-required must be true or false")
  else if (r["escalation-required"] && !(typeof r["escalation-reason"] === "string" && r["escalation-reason"].trim().length > 0))
    errors.push("escalation-reason is required when escalation-required is true")
  for (const key of ["blockers", "evidence-anchors", "verification", "files-changed", ...PLANNED_KEYS])
    if (r[key] !== undefined && r[key] !== null && stringList(r[key]) === null) errors.push(`${key} must be a list of strings`)
  const pending = PLANNED_KEYS.reduce((n, k) => n + realEntries(r[k]).length, 0)
  const memory = validateProposals(r["memory-proposals"])
  if (!memory.ok) errors.push(...memory.errors)
  if (errors.length === 0) {
    if (status === "completed" && (confidence as number) >= CONFIDENCE_FLOOR && realEntries(r.verification).length === 0)
      errors.push(`confidence >= ${CONFIDENCE_FLOOR} requires verification (commands you ran + result); unverified work caps confidence below the floor`)
    if (status === "needs-approval" && pending === 0) errors.push("needs-approval requires planned-actions")
  }
  if (errors.length > 0) return bad(errors)

  const s = status as Status
  const blockers = realEntries(r.blockers)
  const escalate = r["escalation-required"] === true
  const next = ((): NextAction => {
    switch (s) {
      case "completed":
        if (escalate) return "escalate"
        return (confidence as number) >= CONFIDENCE_FLOOR ? "verify" : "verify-with-ablation"
      case "failed":
        return blockers.length > 0 && retriesRemaining > 0 && r["escalation-required"] !== true ? "redispatch" : "escalate"
      case "denied-by-authority":
        return escalate ? "escalate" : "reroute"
      case "blocked":
        return "surface-blocker"
      case "needs-approval":
        return "gate"
    }
  })()
  return {
    valid: true,
    errors: [],
    next,
    ...(s === "completed" && escalate ? { escalationReason: String(r["escalation-reason"]).trim() } : {}),
    ...(pending > 0 ? { pendingActions: pending } : {}),
    ...(memory.ok && memory.proposals.length > 0 ? { memoryProposals: memory.proposals.length } : {}),
  }
}

function readInput(source: string): string {
  return readFileSync(source === "-" ? 0 : source, "utf8")
}

/** `repo warden-report <file|->`: validate a warden's UpwardReport and name the dispatcher's next move. */
export const wardenReportCommand: Command = {
  name: "warden-report",
  summary: "Validate an UpwardReport (or --brief a MissionBrief); name the next action",
  example: "bun run repo warden-report report.md --retries 1",
  detail: [
    "--brief: read a MissionBrief instead; warn (exit 0) for each standing constraint it does not mention",
    `standing constraints: ${BRIEF_SKILL}`,
  ],
  async run(args, io) {
    const { positionals, flagTokens } = splitArgs(args, ["--retries"])
    const bad = rejectUnknown(io, "warden-report", flagTokens, { values: ["--retries"], flags: ["--brief"] })
    if (bad !== undefined) return bad
    if (positionals.length !== 1) return io.usage("expected exactly one file (or - for stdin)", "bun run repo warden-report --help")
    const retriesRaw = flagValue(flagTokens, "--retries") ?? "0"
    const retries = Number(retriesRaw)
    if (!Number.isInteger(retries) || retries < 0) return io.usage(`--retries must be a non-negative integer (got ${retriesRaw})`, "bun run repo warden-report --help")
    let text: string
    try {
      text = readInput(positionals[0] as string)
    } catch (e) {
      return io.usage(`cannot read ${positionals[0]}: ${e instanceof Error ? e.message : String(e)}`, "bun run repo warden-report --help")
    }
    if (flagTokens.includes("--brief")) {
      const b = checkBrief(text)
      io.data({ found: b.found, missing: b.missing.map((c) => c.id) })
      if (!b.found) return io.fail("no `mission-brief:` block found", "bun run repo warden-report --help")
      if (b.missing.length === 0) {
        io.result(`brief carries all ${STANDING_CONSTRAINT_COUNT} standing constraints`)
        return 0
      }
      for (const c of b.missing) io.out(`warn: brief lacks standing constraint ${c.id}: ${c.text}`)
      io.result(`next: add the ${b.missing.length} missing line(s) under constraints (copy from ${BRIEF_SKILL})`)
      return 0
    }
    const r = checkUpwardReport(text, retries)
    io.data({ ...r, retriesRemaining: retries })
    if (!r.valid)
      return io.fail(`valid: false\n${r.errors.map((e) => `error: ${e}`).join("\n")}`, NEXT_GUIDANCE[r.next])
    io.out("valid: true")
    const g = guidance(r)
    for (const l of g.slice(0, -1)) io.out(l)
    io.result(g[g.length - 1] as string)
    return 0
  },
}
