import { describe, expect, it } from "bun:test"
import type { AgentEvent } from "@reactive-agents/core"
import {
  analyzeBotFacts,
  checkTraceEvent,
  parseTrace,
  renderBotFactsReport,
  sumSkippedLines,
  toTraceEvent,
  type TraceEvent,
} from "../src/index.js"

const BASE_TS = 1_700_000_000_000

describe("bot fact trace events (Train 4.2C)", () => {
  it("normalizes all 5 AgentEvent variants and round-trips through parseTrace", () => {
    const rawEvents: AgentEvent[] = [
      {
        _tag: "BotHomeFact",
        runId: "run-1",
        agentId: "bot-alpha",
        action: "compiled",
        schemaVersion: 2,
        timestamp: BASE_TS + 10,
        metadata: { source: "manifest" },
      },
      {
        _tag: "WorkItemFact",
        runId: "run-1",
        agentId: "bot-alpha",
        workItemId: "wi-1",
        action: "created",
        fromStatus: null,
        toStatus: "planned",
        version: 1,
        actor: "bot-alpha",
        timestamp: BASE_TS + 20,
      },
      {
        _tag: "WakeupBoundaryFact",
        runId: "run-1",
        agentId: "bot-alpha",
        messageId: "msg-1",
        senderId: "user-1",
        kind: "direct",
        outcome: "started",
        hopCount: 1,
        trust: "trusted",
        origin: "gateway",
        timestamp: BASE_TS + 30,
      },
      {
        _tag: "DecisionGateFact",
        runId: "run-1",
        agentId: "bot-alpha",
        gateId: "gate-1",
        workItemId: "wi-1",
        kind: "approval",
        action: "opened",
        timestamp: BASE_TS + 40,
      },
      {
        _tag: "WaitServiceFact",
        runId: "run-1",
        agentId: "bot-alpha",
        waitId: "wait-1",
        dedupKey: "dk-1",
        eventName: "webhook.done",
        workItemId: "wi-1",
        action: "registered",
        deadlineAt: BASE_TS + 5000,
        timestamp: BASE_TS + 50,
      },
    ]

    const normalized = rawEvents.map((e, i) => toTraceEvent(e, i))
    expect(normalized.every((e) => e !== null)).toBe(true)

    const events = normalized as TraceEvent[]
    expect(events[0]?.kind).toBe("bot-home-fact")
    expect(events[1]?.kind).toBe("work-item-fact")
    expect(events[2]?.kind).toBe("wakeup-boundary-fact")
    expect(events[3]?.kind).toBe("decision-gate-fact")
    expect(events[4]?.kind).toBe("wait-service-fact")

    if (events[2]?.kind === "wakeup-boundary-fact") {
      expect(events[2].wakeupKind).toBe("direct")
    }
    if (events[3]?.kind === "decision-gate-fact") {
      expect(events[3].gateKind).toBe("approval")
    }

    for (const ev of events) {
      const check = checkTraceEvent(ev)
      expect(check.ok).toBe(true)
    }

    const jsonl = events.map((e) => JSON.stringify(e)).join("\n")
    const parsed = parseTrace(jsonl)
    expect(parsed.events.length).toBe(5)
    expect(sumSkippedLines([parsed.skipped]).total).toBe(0)
  })

  it("handles missing optional fields and defaults runId cleanly", () => {
    const raw: AgentEvent[] = [
      { _tag: "BotHomeFact", agentId: "bot-min", action: "loaded", timestamp: BASE_TS },
      {
        _tag: "WorkItemFact",
        agentId: "bot-min",
        workItemId: "wi-min",
        action: "created",
        toStatus: "planned",
        timestamp: BASE_TS + 1,
      },
      { _tag: "WakeupBoundaryFact", outcome: "completed", timestamp: BASE_TS + 2 },
      {
        _tag: "DecisionGateFact",
        gateId: "gate-min",
        workItemId: "wi-min",
        kind: "decision",
        action: "opened",
        timestamp: BASE_TS + 3,
      },
      { _tag: "WaitServiceFact", waitId: "wait-min", action: "registered", timestamp: BASE_TS + 4 },
    ]

    const events = raw.map((e, i) => toTraceEvent(e, i)) as TraceEvent[]
    expect(events[0]?.runId).toBe("bot-min")
    expect(events[2]?.runId).toBe("bot-facts")
    expect(events[3]?.runId).toBe("bot-facts")
    expect(events[4]?.runId).toBe("bot-facts")

    const parsed = parseTrace(events.map((e) => JSON.stringify(e)).join("\n"))
    expect(parsed.events.length).toBe(5)
    expect(sumSkippedLines([parsed.skipped]).total).toBe(0)
  })

  it("skips malformed or partial bot-fact JSONL lines and counts skips", () => {
    const valid = toTraceEvent(
      { _tag: "BotHomeFact", runId: "r", agentId: "a", action: "resolved", timestamp: BASE_TS },
      0,
    ) as TraceEvent

    const lines = [
      JSON.stringify(valid),
      JSON.stringify({ runId: "r", timestamp: BASE_TS, iter: -1, seq: 1, kind: "bot-home-fact", agentId: "a", action: "bogus" }),
      JSON.stringify({ runId: "r", timestamp: BASE_TS, iter: -1, seq: 2, kind: "work-item-fact", agentId: "a", workItemId: "w" }),
      JSON.stringify({ runId: "r", timestamp: BASE_TS, iter: -1, seq: 3, kind: "wakeup-boundary-fact", outcome: "invalid" }),
      JSON.stringify({ runId: "r", timestamp: BASE_TS, iter: -1, seq: 4, kind: "decision-gate-fact", gateId: "g", workItemId: "w", gateKind: "approval", action: "opened", decision: "maybe" }),
      JSON.stringify({ runId: "r", timestamp: BASE_TS, iter: -1, seq: 5, kind: "wait-service-fact", waitId: "wt", action: "registered", deadlineAt: "not-a-number" }),
    ]

    const parsed = parseTrace(lines.join("\n"))
    expect(parsed.events.length).toBe(1)
    expect(sumSkippedLines([parsed.skipped]).total).toBe(5)
    expect(parsed.skipped?.["schema:bot-home-fact"]).toBe(1)
    expect(parsed.skipped?.["schema:work-item-fact"]).toBe(1)
    expect(parsed.skipped?.["schema:wakeup-boundary-fact"]).toBe(1)
    expect(parsed.skipped?.["schema:decision-gate-fact"]).toBe(1)
    expect(parsed.skipped?.["schema:wait-service-fact"]).toBe(1)
  })

  it("stays backward-compatible with pre-4.2C traces", () => {
    const pre42c: TraceEvent[] = [
      {
        kind: "run-started",
        runId: "legacy-run",
        timestamp: BASE_TS,
        iter: -1,
        seq: 0,
        task: "hello",
        model: "m",
        provider: "p",
        config: {},
      },
      {
        kind: "run-completed",
        runId: "legacy-run",
        timestamp: BASE_TS + 100,
        iter: -1,
        seq: 1,
        status: "success",
        totalTokens: 10,
        totalCostUsd: 0,
        durationMs: 100,
      },
    ]

    const summary = analyzeBotFacts(pre42c)
    expect(summary.totalFactEvents).toBe(0)
    expect(summary.workItems.items).toEqual([])
    expect(summary.decisionGates.openGates).toEqual([])
    expect(summary.waits.pendingWaits).toEqual([])
    expect(renderBotFactsReport(summary)).toBe("No persistent bot fact events recorded in this trace.")
  })

  it("surfaces rejections, work-item progression, denied/open gates, and overdue/expired waits", () => {
    const raw: AgentEvent[] = [
      { _tag: "BotHomeFact", runId: "r", agentId: "bot-1", action: "compiled", schemaVersion: 1, timestamp: BASE_TS },
      { _tag: "BotHomeFact", runId: "r", agentId: "bot-2", action: "rejected", reason: "schema mismatch", timestamp: BASE_TS + 5 },
      { _tag: "WorkItemFact", runId: "r", agentId: "bot-1", workItemId: "wi-open", action: "created", fromStatus: null, toStatus: "planned", version: 1, timestamp: BASE_TS + 10 },
      { _tag: "WorkItemFact", runId: "r", agentId: "bot-1", workItemId: "wi-open", action: "transitioned", fromStatus: "planned", toStatus: "waiting", version: 2, reason: "awaiting approval", timestamp: BASE_TS + 20 },
      { _tag: "WorkItemFact", runId: "r", agentId: "bot-1", workItemId: "wi-done", action: "created", toStatus: "in_progress", version: 1, timestamp: BASE_TS + 15 },
      { _tag: "WorkItemFact", runId: "r", agentId: "bot-1", workItemId: "wi-done", action: "completed", fromStatus: "in_progress", toStatus: "done", version: 2, timestamp: BASE_TS + 60 },
      { _tag: "WakeupBoundaryFact", runId: "r", outcome: "started", origin: "cron", senderId: "scheduler", timestamp: BASE_TS + 25 },
      { _tag: "WakeupBoundaryFact", runId: "r", outcome: "rejected", origin: "webhook", senderId: "unknown", field: "signature", reason: "bad hmac", timestamp: BASE_TS + 30 },
      { _tag: "WakeupBoundaryFact", runId: "r", outcome: "budgeted", origin: "agent", senderId: "bot-3", reason: "hop limit", timestamp: BASE_TS + 35 },
      { _tag: "DecisionGateFact", runId: "r", gateId: "g-open", workItemId: "wi-open", kind: "approval", action: "opened", timestamp: BASE_TS + 40 },
      { _tag: "DecisionGateFact", runId: "r", gateId: "g-denied", workItemId: "wi-done", kind: "approval", action: "opened", timestamp: BASE_TS + 41 },
      { _tag: "DecisionGateFact", runId: "r", gateId: "g-denied", workItemId: "wi-done", kind: "approval", action: "answered", decision: "denied", decidedBy: "user", reason: "unsafe", timestamp: BASE_TS + 42 },
      { _tag: "WaitServiceFact", runId: "r", waitId: "w-overdue", eventName: "ci.green", workItemId: "wi-open", action: "registered", deadlineAt: BASE_TS + 50, timestamp: BASE_TS + 45 },
      { _tag: "WaitServiceFact", runId: "r", waitId: "w-expired", eventName: "deploy.ok", action: "registered", deadlineAt: BASE_TS + 55, timestamp: BASE_TS + 46 },
      { _tag: "WaitServiceFact", runId: "r", waitId: "w-expired", eventName: "deploy.ok", action: "expired", deadlineAt: BASE_TS + 55, reason: "timeout", timestamp: BASE_TS + 70 },
    ]

    const events = raw.map((e, i) => toTraceEvent(e, i)) as TraceEvent[]
    const summary = analyzeBotFacts(events, { now: BASE_TS + 100 })

    expect(summary.totalFactEvents).toBe(15)
    expect(summary.botHomes.countsByAction.compiled).toBe(1)
    expect(summary.botHomes.countsByAction.rejected).toBe(1)
    expect(summary.botHomes.rejections).toHaveLength(1)
    expect(summary.botHomes.rejections[0]?.reason).toBe("schema mismatch")

    expect(summary.workItems.items).toHaveLength(2)
    expect(summary.workItems.openItems).toHaveLength(1)
    expect(summary.workItems.openItems[0]?.workItemId).toBe("wi-open")
    expect(summary.workItems.openItems[0]?.status).toBe("waiting")
    expect(summary.workItems.openItems[0]?.version).toBe(2)
    expect(summary.workItems.openItems[0]?.transitions.map((t) => t.toStatus)).toEqual(["planned", "waiting"])
    expect(summary.workItems.countsByStatus).toEqual({ waiting: 1, done: 1 })

    expect(summary.wakeupBoundaries.countsByOutcome).toEqual({ started: 1, completed: 0, deduped: 0, budgeted: 1, rejected: 1 })
    expect(summary.wakeupBoundaries.failures).toHaveLength(2)

    expect(summary.decisionGates.openGates).toHaveLength(1)
    expect(summary.decisionGates.openGates[0]?.gateId).toBe("g-open")
    expect(summary.decisionGates.answeredCounts).toEqual({ approved: 0, denied: 1, other: 0 })

    expect(summary.waits.pendingWaits).toHaveLength(1)
    expect(summary.waits.pendingWaits[0]?.waitId).toBe("w-overdue")
    expect(summary.waits.pendingWaits[0]?.overdue).toBe(true)
    expect(summary.waits.expiredWaits).toHaveLength(1)
    expect(summary.waits.expiredWaits[0]?.waitId).toBe("w-expired")

    const report = renderBotFactsReport(summary)
    expect(report).toContain("Bot Facts Summary (15 events)")
    expect(report).toContain("REJECTED agent=bot-2 reason=schema mismatch")
    expect(report).toContain("wi-open v2: waiting [OPEN] (planned -> waiting)")
    expect(report).toContain("REJECTED origin=webhook sender=unknown field=signature reason=bad hmac")
    expect(report).toContain("denied=1")
    expect(report).toContain("OPEN gate=g-open")
    expect(report).toContain("PENDING wait=w-overdue event=ci.green")
    expect(report).toContain("[OVERDUE]")
    expect(report).toContain("EXPIRED wait=w-expired event=deploy.ok reason=timeout")
  })
})
