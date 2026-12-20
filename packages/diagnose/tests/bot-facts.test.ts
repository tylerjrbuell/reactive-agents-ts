import { afterEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { toTraceEvent, type BotFactsSummary, type TraceEvent } from "@reactive-agents/trace"
import { botFactsCommand } from "../src/commands/bot-facts.js"
import { replayCommand } from "../src/commands/replay.js"

const tempDirs: string[] = []

function makeTempTrace(): string {
  const dir = mkdtempSync(join(tmpdir(), "rax-diagnose-bot-facts-"))
  tempDirs.push(dir)
  const path = join(dir, "trace.jsonl")
  const base = 1_700_000_000_000

  const events = [
    toTraceEvent({ _tag: "BotHomeFact", runId: "r-bf", agentId: "bot-1", action: "rejected", reason: "bad manifest", timestamp: base }, 0),
    toTraceEvent({ _tag: "WorkItemFact", runId: "r-bf", agentId: "bot-1", workItemId: "wi-1", action: "created", toStatus: "waiting", version: 1, timestamp: base + 10 }, 1),
    toTraceEvent({ _tag: "WakeupBoundaryFact", runId: "r-bf", outcome: "rejected", origin: "webhook", senderId: "ext", field: "sig", reason: "invalid", timestamp: base + 20 }, 2),
    toTraceEvent({ _tag: "DecisionGateFact", runId: "r-bf", gateId: "g-1", workItemId: "wi-1", kind: "approval", action: "opened", timestamp: base + 30 }, 3),
    toTraceEvent({ _tag: "WaitServiceFact", runId: "r-bf", waitId: "w-1", eventName: "ci.done", workItemId: "wi-1", action: "registered", deadlineAt: base + 35, timestamp: base + 32 }, 4),
    toTraceEvent({ _tag: "WaitServiceFact", runId: "r-bf", waitId: "w-2", eventName: "build.ok", action: "expired", reason: "timeout", timestamp: base + 40 }, 5),
  ] as TraceEvent[]

  writeFileSync(path, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8")
  return path
}

async function captureConsoleLog(fn: () => Promise<void>): Promise<string> {
  const lines: string[] = []
  const orig = console.log
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "))
  }
  try {
    await fn()
  } finally {
    console.log = orig
  }
  return lines.join("\n")
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("rax-diagnose bot-facts & replay formatting", () => {
  it("outputs human-readable summary and structured --json", async () => {
    const tracePath = makeTempTrace()

    const textOut = await captureConsoleLog(() => botFactsCommand(tracePath))
    expect(textOut).toContain("Bot Facts Summary (6 events)")
    expect(textOut).toContain("REJECTED agent=bot-1 reason=bad manifest")
    expect(textOut).toContain("wi-1 v1: waiting [OPEN]")
    expect(textOut).toContain("REJECTED origin=webhook sender=ext field=sig reason=invalid")
    expect(textOut).toContain("OPEN gate=g-1")
    expect(textOut).toContain("PENDING wait=w-1 event=ci.done")
    expect(textOut).toContain("[OVERDUE]")
    expect(textOut).toContain("EXPIRED wait=w-2 event=build.ok reason=timeout")

    const jsonOut = await captureConsoleLog(() => botFactsCommand(tracePath, { json: true }))
    const parsed = JSON.parse(jsonOut) as BotFactsSummary
    expect(parsed.totalFactEvents).toBe(6)
    expect(parsed.botHomes.rejections).toHaveLength(1)
    expect(parsed.workItems.openItems).toHaveLength(1)
    expect(parsed.wakeupBoundaries.failures).toHaveLength(1)
    expect(parsed.decisionGates.openGates).toHaveLength(1)
    expect(parsed.waits.pendingWaits[0]?.overdue).toBe(true)
    expect(parsed.waits.expiredWaits).toHaveLength(1)
  })

  it("formats all 5 bot fact event kinds in replayCommand", async () => {
    const tracePath = makeTempTrace()
    const out = await captureConsoleLog(() => replayCommand(tracePath, { raw: true }))
    expect(out).toContain("bot-home")
    expect(out).toContain("work-item")
    expect(out).toContain("wakeup")
    expect(out).toContain("gate")
    expect(out).toContain("wait")
  })
})
