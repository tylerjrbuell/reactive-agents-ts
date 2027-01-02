// Run: bun run repo test packages/runtime/tests/receipt-empty-tool-result.test.ts
//
// A tool call that succeeds and returns nothing is no evidence for the answer.
// The kernel marks such a call `empty` on its terminal outcome and the receipt
// grades it, but the runtime re-reads that outcome field by field in between
// (`readToolCalls`, engine/finalize/terminal-outcome-read.ts) and dropped the
// mark, so an invented order status was certified `tool-grounded` with no flag.
//
// RED-ON-CUT: drop the `empty` spread from `readToolCalls` and every
// "returned nothing" case below fails on its verdict; the controls stay green.
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { TrustReceipt } from "@reactive-agents/core";
import { answerFlagOf } from "@reactive-agents/ui-core";
import { ReactiveAgentBuilder } from "../src/builder.js";
import { deriveTaskOutcome } from "../src/engine/finalize/derive-outcome.js";
import { mergePriorPassOutcome, readTerminalOutcome } from "../src/engine/finalize/terminal-outcome-read.js";
import type { AgentStreamEvent } from "../src/stream-types.js";
import { makeTaskResult } from "../src/testing/index.js";

const INVENTED = "Order 1042 shipped on Tuesday and arrives on Friday.";
const TASK = "What is the status of order 1042?";
const FIXTURE = join(import.meta.dir, "fixtures", "empty-result-stdio-mcp-server.ts");

const dir = mkdtempSync(join(tmpdir(), "ra-empty-result-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const definition = (name: string) => ({
  name,
  description: `Look up ${name}.`,
  parameters: [],
  riskLevel: "low" as const,
  timeoutMs: 5_000,
  requiresApproval: false,
  source: "function" as const,
});

/** One agent, one scripted call per tool in order, then the invented answer. Only the replies differ between cases. */
function agentWith(replies: Readonly<Record<string, unknown>>) {
  const ran: string[] = [];
  const names = Object.keys(replies);
  const builder = new ReactiveAgentBuilder()
    .withName("empty-tool-result")
    .withProvider("test")
    .withTestScenario([...names.map((name) => ({ toolCall: { name, args: {} } })), { text: INVENTED }])
    .withReasoning({ defaultStrategy: "reactive", enableStrategySwitching: false })
    .withRequiredTools({ adaptive: false })
    .withMaxIterations(6)
    .withTools({
      tools: names.map((name) => ({
        definition: definition(name),
        handler: () => {
          ran.push(name);
          return Effect.succeed(replies[name]);
        },
      })),
    });
  return { builder, ran };
}

async function runWith(replies: Readonly<Record<string, unknown>>) {
  const { builder, ran } = agentWith(replies);
  const agent = await builder.build();
  try {
    const result = await agent.run(TASK);
    expect(ran).toEqual(Object.keys(replies));
    expect(result.output).toContain(INVENTED);
    return result;
  } finally {
    await agent.dispose();
  }
}

/** The kernel's own record of the calls, before the runtime reads it. */
const kernelToolCalls = (metadata: unknown): unknown =>
  (metadata as { extensions?: { terminalOutcome?: { toolCalls?: unknown } } }).extensions?.terminalOutcome?.toolCalls;

function expectNotEvidence(receipt: TrustReceipt | undefined, ok: number): void {
  expect(receipt?.verdict).toBe("partially-grounded");
  expect(receipt?.toolCallStats).toEqual({ ok, failed: 0 });
  expect(receipt?.evidenceGaps).toContain("no-tool-content");
  expect(answerFlagOf(receipt)?.kind).toBe("partially-grounded");
}

describe("a run whose only tool call returned nothing", () => {
  it("run(): the receipt is partially-grounded and the answer carries a flag", async () => {
    const result = await runWith({ "order-status": "" });
    // Precondition: the kernel recorded it, so a red verdict below is the runtime's read.
    expect(kernelToolCalls(result.metadata)).toEqual([{ name: "order-status", ok: true, empty: true }]);
    expectNotEvidence(result.receipt, 1);
    expect(result.receipt?.toolsUsed).toEqual(["order-status"]);
  }, 30_000);

  it("runStream(): StreamCompleted carries the same grade", async () => {
    const { builder, ran } = agentWith({ "order-status": "" });
    const agent = await builder.build();
    try {
      let done: Extract<AgentStreamEvent, { _tag: "StreamCompleted" }> | undefined;
      for await (const event of agent.runStream(TASK)) {
        if (event._tag === "StreamCompleted") done = event;
      }
      expect(ran).toEqual(["order-status"]);
      expect(done?.output).toContain(INVENTED);
      expectNotEvidence(done?.receipt, 1);
    } finally {
      await agent.dispose();
    }
  }, 30_000);

  it("a real MCP server that replies with content []", async () => {
    const agent = await new ReactiveAgentBuilder()
      .withName("empty-mcp-result")
      .withProvider("test")
      .withTestScenario([{ toolCall: { name: "orders/order_status", args: {} } }, { text: INVENTED }])
      .withReasoning({ defaultStrategy: "reactive", enableStrategySwitching: false })
      .withRequiredTools({ adaptive: false })
      .withMaxIterations(4)
      .withMCP({ name: "orders", transport: "stdio", command: "bun", args: [FIXTURE] })
      .build();
    try {
      const result = await agent.run(TASK);
      expect(result.output).toContain(INVENTED);
      expect(result.receipt?.toolsUsed).toEqual(["orders/order_status"]);
      expectNotEvidence(result.receipt, 1);
    } finally {
      await agent.dispose();
    }
  }, 30_000);

  it("a resumed run: an empty result from before the pause and one from the approved call are both no evidence", async () => {
    const { builder, ran } = agentWith({ "order-status": "", "refund-status": "" });
    const agent = await builder
      .withDurableRuns({ dir, checkpointEvery: 1 })
      .withApprovalPolicy({ tools: ["refund-status"], mode: "detach" })
      .build();
    try {
      const paused = await agent.run(TASK);
      expect(paused.status).toBe("awaiting-approval");
      expect(paused.receipt).toBeUndefined();
      expect(ran).toEqual(["order-status"]);

      const pending = await agent.listPendingApprovals();
      const resumed = await agent.approveRun(pending[0]!.runId);
      expect(ran).toEqual(["order-status", "refund-status"]);
      expect(resumed.output).toContain(INVENTED);
      expectNotEvidence(resumed.receipt, 2);
    } finally {
      await agent.dispose();
    }
  }, 45_000);
});

// With no verified Check on the run, tool content alone does not reach
// "tool-grounded" (3-state receipt): the verdict stays partially-grounded. A
// clean tool-backed run has no evidence gap, so the answer carries no flag. The
// empty-result mark is pinned above and in the unit block below.
describe("a run with at least one tool result that says something is partially-grounded but not flagged", () => {
  const cases: ReadonlyArray<readonly [string, Readonly<Record<string, unknown>>]> = [
    ["text", { "order-status": "Order 1042: shipped" }],
    ["one empty result and one with text", { "order-status": "", "order-history": "shipped 2026-12-22" }],
    ["null", { "order-status": null }],
    ["an empty list", { "order-status": [] }],
    ["an empty object", { "order-status": {} }],
  ];
  for (const [label, replies] of cases) {
    it(label, async () => {
      const { receipt } = await runWith(replies);
      expect(receipt?.verdict).toBe("partially-grounded");
      expect(receipt?.toolCallStats).toEqual({ ok: Object.keys(replies).length, failed: 0 });
      expect(receipt?.evidenceGaps).toBeUndefined();
      expect(answerFlagOf(receipt)).toBeUndefined();
    }, 30_000);
  }
});

describe("reading a recorded outcome", () => {
  const recorded = (toolCalls: readonly unknown[]) => ({
    extensions: {
      terminalOutcome: {
        status: "completed",
        terminatedBy: "final_answer",
        provenance: "model-final",
        verdict: null,
        answerSatisfied: true,
        success: true,
        toolCalls,
      },
    },
  });
  const outcomeOf = (toolCalls: readonly unknown[]) =>
    deriveTaskOutcome(
      makeTaskResult({ terminatedBy: "final_answer", success: true, output: INVENTED, metadata: recorded(toolCalls) }),
      { task: TASK, now: 1_000 },
    );

  it("an outcome recorded without the field grades as before", () => {
    const { toolCalls, receipt } = outcomeOf([{ name: "order-status", ok: true }]);
    expect(toolCalls).toEqual([{ name: "order-status", ok: true }]);
    expect(receipt.verdict).toBe("partially-grounded");
  });

  it("a value other than true is dropped; the call and its grade stay", () => {
    for (const empty of [false, null, "yes", 1]) {
      const { toolCalls, receipt } = outcomeOf([{ name: "order-status", ok: true, empty }]);
      expect(toolCalls).toEqual([{ name: "order-status", ok: true }]);
      expect(receipt.verdict).toBe("partially-grounded");
    }
  });

  it("a later pass with no tool calls keeps the mark of the earlier pass", () => {
    const merged = mergePriorPassOutcome(
      { metadata: recorded([{ name: "order-status", ok: true, empty: true }]) },
      { metadata: recorded([]) },
    );
    expect(readTerminalOutcome(merged.metadata)?.toolCalls).toEqual([{ name: "order-status", ok: true, empty: true }]);
  });
});
