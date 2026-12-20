// packages/trace/src/bot-facts.ts
//
// Pure summary and text report helpers for persistent bot fact trace events
// (Train 4.2C): bot-home-fact, work-item-fact, wakeup-boundary-fact,
// decision-gate-fact, and wait-service-fact.

import type {
  BotHomeFactEvent,
  DecisionGateFactEvent,
  TraceEvent,
  WaitServiceFactEvent,
  WakeupBoundaryFactEvent,
  WorkItemFactEvent,
} from "./events.js"

const TERMINAL_WORK_ITEM_STATUSES = new Set(["done", "cancelled"])

export interface BotHomeRejection {
  readonly agentId: string
  readonly reason?: string
  readonly timestamp: number
}

export interface BotHomeSummary {
  readonly countsByAction: {
    readonly compiled: number
    readonly resolved: number
    readonly loaded: number
    readonly written: number
    readonly rejected: number
  }
  readonly rejections: readonly BotHomeRejection[]
}

export interface WorkItemTransition {
  readonly action: WorkItemFactEvent["action"]
  readonly fromStatus?: string | null
  readonly toStatus: string
  readonly version?: number
  readonly actor?: string
  readonly reason?: string
  readonly timestamp: number
}

export interface WorkItemSummaryEntry {
  readonly workItemId: string
  readonly agentId: string
  readonly status: string
  readonly version?: number
  readonly open: boolean
  readonly transitions: readonly WorkItemTransition[]
}

export interface WorkItemsSummary {
  readonly countsByStatus: Readonly<Record<string, number>>
  readonly items: readonly WorkItemSummaryEntry[]
  readonly openItems: readonly WorkItemSummaryEntry[]
}

export interface WakeupBoundaryFailure {
  readonly outcome: "budgeted" | "rejected"
  readonly origin?: string
  readonly senderId?: string
  readonly messageId?: string
  readonly reason?: string
  readonly field?: string
  readonly timestamp: number
}

export interface WakeupBoundariesSummary {
  readonly countsByOutcome: {
    readonly started: number
    readonly completed: number
    readonly deduped: number
    readonly budgeted: number
    readonly rejected: number
  }
  readonly failures: readonly WakeupBoundaryFailure[]
}

export interface OpenDecisionGate {
  readonly gateId: string
  readonly workItemId: string
  readonly gateKind: DecisionGateFactEvent["gateKind"]
  readonly agentId?: string
  readonly openedAt: number
}

export interface DecisionGatesSummary {
  readonly countsByAction: {
    readonly opened: number
    readonly answered: number
    readonly cancelled: number
    readonly expired: number
  }
  readonly answeredCounts: {
    readonly approved: number
    readonly denied: number
    readonly other: number
  }
  readonly openGates: readonly OpenDecisionGate[]
}

export interface PendingWaitEntry {
  readonly waitId: string
  readonly eventName?: string
  readonly workItemId?: string
  readonly dedupKey?: string
  readonly deadlineAt?: number
  readonly overdue: boolean
  readonly registeredAt: number
}

export interface ExpiredWaitEntry {
  readonly waitId: string
  readonly eventName?: string
  readonly workItemId?: string
  readonly deadlineAt?: number
  readonly reason?: string
  readonly timestamp: number
}

export interface WaitsSummary {
  readonly countsByAction: {
    readonly registered: number
    readonly woken: number
    readonly deduped: number
    readonly expired: number
    readonly cancelled: number
  }
  readonly pendingWaits: readonly PendingWaitEntry[]
  readonly expiredWaits: readonly ExpiredWaitEntry[]
}

export interface BotFactsSummary {
  readonly totalFactEvents: number
  readonly referenceTime: number
  readonly botHomes: BotHomeSummary
  readonly workItems: WorkItemsSummary
  readonly wakeupBoundaries: WakeupBoundariesSummary
  readonly decisionGates: DecisionGatesSummary
  readonly waits: WaitsSummary
}

export interface AnalyzeBotFactsOpts {
  /** Reference unix timestamp (ms) used to flag overdue pending waits. Defaults to the max event timestamp in the trace. */
  readonly now?: number
}

/**
 * Summarize all persistent bot fact events in a trace.
 * Pre-4.2C traces without bot fact events yield a zeroed summary.
 */
export function analyzeBotFacts(
  events: readonly TraceEvent[],
  opts: AnalyzeBotFactsOpts = {},
): BotFactsSummary {
  let totalFactEvents = 0
  let maxTimestamp = 0

  const botHomeCounts = { compiled: 0, resolved: 0, loaded: 0, written: 0, rejected: 0 }
  const botHomeRejections: BotHomeRejection[] = []

  const workItemMap = new Map<
    string,
    {
      agentId: string
      status: string
      version?: number
      transitions: WorkItemTransition[]
    }
  >()

  const wakeupCounts = { started: 0, completed: 0, deduped: 0, budgeted: 0, rejected: 0 }
  const wakeupFailures: WakeupBoundaryFailure[] = []

  const gateCounts = { opened: 0, answered: 0, cancelled: 0, expired: 0 }
  const gateAnswered = { approved: 0, denied: 0, other: 0 }
  const gateState = new Map<string, { open: boolean; info: OpenDecisionGate }>()

  const waitCounts = { registered: 0, woken: 0, deduped: 0, expired: 0, cancelled: 0 }
  const waitState = new Map<
    string,
    {
      closed: boolean
      waitId: string
      eventName?: string
      workItemId?: string
      dedupKey?: string
      deadlineAt?: number
      registeredAt: number
    }
  >()
  const expiredWaits: ExpiredWaitEntry[] = []

  for (const ev of events) {
    if (ev.timestamp > maxTimestamp) maxTimestamp = ev.timestamp

    switch (ev.kind) {
      case "bot-home-fact": {
        totalFactEvents++
        const f: BotHomeFactEvent = ev
        botHomeCounts[f.action]++
        if (f.action === "rejected") {
          botHomeRejections.push({
            agentId: f.agentId,
            ...(f.reason !== undefined ? { reason: f.reason } : {}),
            timestamp: f.timestamp,
          })
        }
        break
      }
      case "work-item-fact": {
        totalFactEvents++
        const f: WorkItemFactEvent = ev
        let entry = workItemMap.get(f.workItemId)
        if (!entry) {
          entry = {
            agentId: f.agentId,
            status: f.toStatus,
            ...(f.version !== undefined ? { version: f.version } : {}),
            transitions: [],
          }
          workItemMap.set(f.workItemId, entry)
        }
        entry.agentId = f.agentId
        entry.status = f.toStatus
        if (f.version !== undefined) entry.version = f.version
        entry.transitions.push({
          action: f.action,
          ...(f.fromStatus !== undefined ? { fromStatus: f.fromStatus } : {}),
          toStatus: f.toStatus,
          ...(f.version !== undefined ? { version: f.version } : {}),
          ...(f.actor !== undefined ? { actor: f.actor } : {}),
          ...(f.reason !== undefined ? { reason: f.reason } : {}),
          timestamp: f.timestamp,
        })
        break
      }
      case "wakeup-boundary-fact": {
        totalFactEvents++
        const f: WakeupBoundaryFactEvent = ev
        wakeupCounts[f.outcome]++
        if (f.outcome === "rejected" || f.outcome === "budgeted") {
          wakeupFailures.push({
            outcome: f.outcome,
            ...(f.origin !== undefined ? { origin: f.origin } : {}),
            ...(f.senderId !== undefined ? { senderId: f.senderId } : {}),
            ...(f.messageId !== undefined ? { messageId: f.messageId } : {}),
            ...(f.reason !== undefined ? { reason: f.reason } : {}),
            ...(f.field !== undefined ? { field: f.field } : {}),
            timestamp: f.timestamp,
          })
        }
        break
      }
      case "decision-gate-fact": {
        totalFactEvents++
        const f: DecisionGateFactEvent = ev
        gateCounts[f.action]++
        if (f.action === "opened") {
          gateState.set(f.gateId, {
            open: true,
            info: {
              gateId: f.gateId,
              workItemId: f.workItemId,
              gateKind: f.gateKind,
              ...(f.agentId !== undefined ? { agentId: f.agentId } : {}),
              openedAt: f.timestamp,
            },
          })
        } else {
          if (f.action === "answered") {
            if (f.decision === "approved") gateAnswered.approved++
            else if (f.decision === "denied") gateAnswered.denied++
            else gateAnswered.other++
          }
          const existing = gateState.get(f.gateId)
          if (existing) {
            existing.open = false
          } else {
            gateState.set(f.gateId, {
              open: false,
              info: {
                gateId: f.gateId,
                workItemId: f.workItemId,
                gateKind: f.gateKind,
                ...(f.agentId !== undefined ? { agentId: f.agentId } : {}),
                openedAt: f.timestamp,
              },
            })
          }
        }
        break
      }
      case "wait-service-fact": {
        totalFactEvents++
        const f: WaitServiceFactEvent = ev
        waitCounts[f.action]++
        if (f.action === "registered") {
          waitState.set(f.waitId, {
            closed: false,
            waitId: f.waitId,
            ...(f.eventName !== undefined ? { eventName: f.eventName } : {}),
            ...(f.workItemId !== undefined ? { workItemId: f.workItemId } : {}),
            ...(f.dedupKey !== undefined ? { dedupKey: f.dedupKey } : {}),
            ...(f.deadlineAt !== undefined ? { deadlineAt: f.deadlineAt } : {}),
            registeredAt: f.timestamp,
          })
        } else if (f.action === "woken" || f.action === "expired" || f.action === "cancelled") {
          const existing = waitState.get(f.waitId)
          if (existing) existing.closed = true
          if (f.action === "expired") {
            expiredWaits.push({
              waitId: f.waitId,
              ...(f.eventName !== undefined ? { eventName: f.eventName } : {}),
              ...(f.workItemId !== undefined ? { workItemId: f.workItemId } : {}),
              ...(f.deadlineAt !== undefined ? { deadlineAt: f.deadlineAt } : {}),
              ...(f.reason !== undefined ? { reason: f.reason } : {}),
              timestamp: f.timestamp,
            })
          }
        }
        break
      }
      default:
        break
    }
  }

  const referenceTime = opts.now ?? maxTimestamp

  const countsByStatus: Record<string, number> = {}
  const items: WorkItemSummaryEntry[] = []
  const openItems: WorkItemSummaryEntry[] = []
  for (const [workItemId, entry] of workItemMap) {
    countsByStatus[entry.status] = (countsByStatus[entry.status] ?? 0) + 1
    const open = !TERMINAL_WORK_ITEM_STATUSES.has(entry.status)
    const summary: WorkItemSummaryEntry = {
      workItemId,
      agentId: entry.agentId,
      status: entry.status,
      ...(entry.version !== undefined ? { version: entry.version } : {}),
      open,
      transitions: entry.transitions,
    }
    items.push(summary)
    if (open) openItems.push(summary)
  }

  const openGates: OpenDecisionGate[] = []
  for (const entry of gateState.values()) {
    if (entry.open) openGates.push(entry.info)
  }

  const pendingWaits: PendingWaitEntry[] = []
  for (const entry of waitState.values()) {
    if (!entry.closed) {
      pendingWaits.push({
        waitId: entry.waitId,
        ...(entry.eventName !== undefined ? { eventName: entry.eventName } : {}),
        ...(entry.workItemId !== undefined ? { workItemId: entry.workItemId } : {}),
        ...(entry.dedupKey !== undefined ? { dedupKey: entry.dedupKey } : {}),
        ...(entry.deadlineAt !== undefined ? { deadlineAt: entry.deadlineAt } : {}),
        overdue: entry.deadlineAt !== undefined && entry.deadlineAt <= referenceTime,
        registeredAt: entry.registeredAt,
      })
    }
  }

  return {
    totalFactEvents,
    referenceTime,
    botHomes: {
      countsByAction: botHomeCounts,
      rejections: botHomeRejections,
    },
    workItems: {
      countsByStatus,
      items,
      openItems,
    },
    wakeupBoundaries: {
      countsByOutcome: wakeupCounts,
      failures: wakeupFailures,
    },
    decisionGates: {
      countsByAction: gateCounts,
      answeredCounts: gateAnswered,
      openGates,
    },
    waits: {
      countsByAction: waitCounts,
      pendingWaits,
      expiredWaits,
    },
  }
}

/**
 * Render a human-readable diagnostic report for a {@link BotFactsSummary}.
 */
export function renderBotFactsReport(summary: BotFactsSummary): string {
  if (summary.totalFactEvents === 0) {
    return "No persistent bot fact events recorded in this trace."
  }

  const lines: string[] = []
  lines.push(`Bot Facts Summary (${summary.totalFactEvents} events)`)

  const bh = summary.botHomes.countsByAction
  lines.push(
    `  Bot Homes: compiled=${bh.compiled} resolved=${bh.resolved} loaded=${bh.loaded} written=${bh.written} rejected=${bh.rejected}`,
  )
  for (const rej of summary.botHomes.rejections) {
    lines.push(`    REJECTED agent=${rej.agentId}${rej.reason ? ` reason=${rej.reason}` : ""} at=${rej.timestamp}`)
  }

  const statusParts = Object.entries(summary.workItems.countsByStatus).map(([s, n]) => `${s}=${n}`)
  lines.push(
    `  Work Items: total=${summary.workItems.items.length} open=${summary.workItems.openItems.length}${statusParts.length ? ` (${statusParts.join(" ")})` : ""}`,
  )
  for (const item of summary.workItems.items) {
    const ver = item.version !== undefined ? ` v${item.version}` : ""
    const flag = item.open ? " [OPEN]" : ""
    const path = item.transitions.map((t) => t.toStatus).join(" -> ")
    lines.push(`    ${item.workItemId}${ver}: ${item.status}${flag} (${path})`)
  }

  const wb = summary.wakeupBoundaries.countsByOutcome
  lines.push(
    `  Wakeup Boundaries: started=${wb.started} completed=${wb.completed} deduped=${wb.deduped} budgeted=${wb.budgeted} rejected=${wb.rejected}`,
  )
  for (const fail of summary.wakeupBoundaries.failures) {
    const parts = [
      fail.outcome.toUpperCase(),
      fail.origin ? `origin=${fail.origin}` : undefined,
      fail.senderId ? `sender=${fail.senderId}` : undefined,
      fail.field ? `field=${fail.field}` : undefined,
      fail.reason ? `reason=${fail.reason}` : undefined,
    ].filter(Boolean)
    lines.push(`    ${parts.join(" ")} at=${fail.timestamp}`)
  }

  const dg = summary.decisionGates
  lines.push(
    `  Decision Gates: opened=${dg.countsByAction.opened} answered=${dg.countsByAction.answered} (approved=${dg.answeredCounts.approved} denied=${dg.answeredCounts.denied} other=${dg.answeredCounts.other}) cancelled=${dg.countsByAction.cancelled} expired=${dg.countsByAction.expired} open=${dg.openGates.length}`,
  )
  for (const gate of dg.openGates) {
    lines.push(`    OPEN gate=${gate.gateId} kind=${gate.gateKind} workItem=${gate.workItemId} openedAt=${gate.openedAt}`)
  }

  const ws = summary.waits
  lines.push(
    `  Waits: registered=${ws.countsByAction.registered} woken=${ws.countsByAction.woken} deduped=${ws.countsByAction.deduped} expired=${ws.countsByAction.expired} cancelled=${ws.countsByAction.cancelled} pending=${ws.pendingWaits.length}`,
  )
  for (const wait of ws.pendingWaits) {
    const overdue = wait.overdue ? " [OVERDUE]" : ""
    const target = wait.eventName ? ` event=${wait.eventName}` : ""
    const deadline = wait.deadlineAt !== undefined ? ` deadline=${wait.deadlineAt}` : ""
    lines.push(`    PENDING wait=${wait.waitId}${target}${deadline}${overdue}`)
  }
  for (const wait of ws.expiredWaits) {
    lines.push(
      `    EXPIRED wait=${wait.waitId}${wait.eventName ? ` event=${wait.eventName}` : ""}${wait.reason ? ` reason=${wait.reason}` : ""} at=${wait.timestamp}`,
    )
  }

  return lines.join("\n")
}
