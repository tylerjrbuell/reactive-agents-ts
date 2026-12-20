import { describe, test, expect, spyOn } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toTraceEvent, type BotFactsSummary, type TraceEvent } from "@reactive-agents/trace";
import { DIAGNOSE_SUBCOMMANDS, runDiagnose } from "../src/commands/diagnose.js";

const capture = async (argv: string[]): Promise<string> => {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    lines.push(a.join(" "));
  });
  try {
    await runDiagnose(argv);
  } finally {
    spy.mockRestore();
  }
  return lines.join("\n");
};

function makeFixtureTrace(dir: string): string {
  const path = join(dir, "bot-facts.jsonl");
  const base = 1_700_000_000_000;
  const events = [
    toTraceEvent(
      { _tag: "BotHomeFact", runId: "r-cli-bf", agentId: "bot-1", action: "rejected", reason: "bad manifest", timestamp: base },
      0,
    ),
    toTraceEvent(
      { _tag: "WorkItemFact", runId: "r-cli-bf", agentId: "bot-1", workItemId: "wi-1", action: "created", toStatus: "waiting", version: 1, timestamp: base + 10 },
      1,
    ),
    toTraceEvent(
      { _tag: "WakeupBoundaryFact", runId: "r-cli-bf", outcome: "rejected", origin: "webhook", senderId: "ext", field: "sig", reason: "invalid", timestamp: base + 20 },
      2,
    ),
    toTraceEvent(
      { _tag: "DecisionGateFact", runId: "r-cli-bf", gateId: "g-1", workItemId: "wi-1", kind: "approval", action: "opened", timestamp: base + 30 },
      3,
    ),
    toTraceEvent(
      { _tag: "WaitServiceFact", runId: "r-cli-bf", waitId: "w-1", eventName: "ci.done", workItemId: "wi-1", action: "registered", deadlineAt: base + 35, timestamp: base + 32 },
      4,
    ),
  ] as TraceEvent[];
  writeFileSync(path, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  return path;
}

describe("rax diagnose bot-facts", () => {
  test("DIAGNOSE_SUBCOMMANDS and help include bot-facts", async () => {
    expect(DIAGNOSE_SUBCOMMANDS).toContain("bot-facts");
    const help = await capture(["--help"]);
    expect(help).toContain("bot-facts <runId|path> [--json]");
    expect(help).toContain("rax diagnose bot-facts");
  });

  test("bot-facts prints text report for a fixture JSONL trace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rax-bot-facts-"));
    try {
      const tracePath = makeFixtureTrace(dir);
      const out = await capture(["bot-facts", tracePath]);
      expect(out).toContain("Bot Facts Summary (5 events)");
      expect(out).toContain("REJECTED agent=bot-1 reason=bad manifest");
      expect(out).toContain("wi-1 v1: waiting [OPEN]");
      expect(out).toContain("OPEN gate=g-1");
      expect(out).toContain("PENDING wait=w-1 event=ci.done");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bot-facts --json prints structured summary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rax-bot-facts-"));
    try {
      const tracePath = makeFixtureTrace(dir);
      const out = JSON.parse(await capture(["bot-facts", tracePath, "--json"])) as BotFactsSummary;
      expect(out.totalFactEvents).toBe(5);
      expect(out.botHomes.rejections).toHaveLength(1);
      expect(out.workItems.openItems).toHaveLength(1);
      expect(out.wakeupBoundaries.failures).toHaveLength(1);
      expect(out.decisionGates.openGates).toHaveLength(1);
      expect(out.waits.pendingWaits).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bot-facts without a target throws a usage error", async () => {
    await expect(runDiagnose(["bot-facts"])).rejects.toThrow(/bot-facts requires a runId or path/);
  });
});
