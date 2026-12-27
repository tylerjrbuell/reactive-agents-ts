// Run: bun run repo test packages/runtime/tests/durable-approve-session-id.test.ts
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { makeTrustGrantStore } from "@reactive-agents/core";
import type { TestTurn } from "@reactive-agents/llm-provider";
import { ReactiveAgentBuilder } from "../src/builder.js";
import { makeInMemoryRunStore } from "../src/services/in-memory-run-store.js";

describe("Item 354 — approveRun forwards sessionId across durable resume", () => {
  it("preserves chat sessionId on approveRun resume so session-scoped TrustGrant matches on resumed iteration + Turn 2 and increments callsUsed > 0", async () => {
    const runStore = makeInMemoryRunStore();
    const grantStore = await Effect.runPromise(makeTrustGrantStore());
    const chatSessionId = "chat-session-item-354";
    let callCount = 0;

    const script: TestTurn[] = [
      // Turn 1, iter 0: calls srv/list_docs -> pauses for approval
      { toolCall: { name: "srv/list_docs", args: { section: "intro" } } },
      // Turn 1, resumed iter: calls srv/list_docs a second time -> must match session grant (NO re-pause!)
      { toolCall: { name: "srv/list_docs", args: { section: "api" } } },
      // Turn 1 final answer
      { text: "FINAL ANSWER: listed intro and api docs." },
      // Turn 2: calls srv/list_docs again with same sessionId -> must match session grant (NO pause!)
      { toolCall: { name: "srv/list_docs", args: { section: "guides" } } },
      { text: "FINAL ANSWER: listed guides docs." },
    ];

    const agent = await new ReactiveAgentBuilder()
      .withName("item-354-approve-session-id")
      .withProvider("test")
      .withSystemPrompt("You are precise.")
      .withTestScenario(script)
      .withTools({
        tools: [
          {
            definition: {
              name: "srv/list_docs",
              description: "List docs from srv",
              parameters: [
                { name: "section", type: "string", description: "Section", required: true },
              ],
              riskLevel: "medium",
              timeoutMs: 5_000,
              requiresApproval: false,
              source: "mcp",
              mcpServer: "srv",
            },
            handler: (args) =>
              Effect.sync(() => {
                callCount += 1;
                return `docs:${String((args as { section?: string }).section ?? "")}`;
              }),
          },
        ],
      })
      .withPolicy({
        tools: {
          posture: "auto",
          trustGrantStore: grantStore,
        },
      })
      .withApprovalPolicy({ mode: "detach" })
      .withDurableRuns({ store: runStore })
      .withReasoning()
      .withRequiredTools({ adaptive: false })
      .withMaxIterations(8)
      .build();

    try {
      // Turn 1: initial run pauses on unannotated MCP tool
      const paused = await agent.run("List intro and api docs", { sessionId: chatSessionId });
      expect(paused.status).toBe("awaiting-approval");
      expect(paused.pendingApproval?.toolName).toBe("srv/list_docs");
      expect(callCount).toBe(0);

      // Approve with a session-scoped grant and forward chatSessionId
      const resumed = await agent.approveRun(paused.pendingApproval!.runId, {
        sessionId: chatSessionId,
        grant: {
          scope: "session",
          scopeOwnerId: chatSessionId,
          target: "mcp:srv:list_docs",
          effectCeiling: "write",
        },
      });

      // Must complete Turn 1 without re-pausing on the second srv/list_docs call
      expect(resumed.status).toBeUndefined();
      expect(resumed.pendingApproval).toBeUndefined();
      expect(resumed.success).toBe(true);
      expect(callCount).toBe(2);

      const grantsAfterTurn1 = await Effect.runPromise(
        grantStore.list({ scope: "session", scopeOwnerId: chatSessionId }),
      );
      expect(grantsAfterTurn1.length).toBe(1);
      expect(grantsAfterTurn1[0]!.scopeOwnerId).toBe(chatSessionId);
      expect(grantsAfterTurn1[0]!.callsUsed).toBeGreaterThan(0);
      const callsAfterTurn1 = grantsAfterTurn1[0]!.callsUsed;

      // Turn 2 with the same chatSessionId: must match immediately without pausing
      const turn2 = await agent.run("List guides docs", { sessionId: chatSessionId });
      expect(turn2.status).toBeUndefined();
      expect(turn2.pendingApproval).toBeUndefined();
      expect(turn2.success).toBe(true);
      expect(callCount).toBe(3);

      const grantsAfterTurn2 = await Effect.runPromise(
        grantStore.list({ scope: "session", scopeOwnerId: chatSessionId }),
      );
      expect(grantsAfterTurn2[0]!.callsUsed).toBeGreaterThan(callsAfterTurn1);
    } finally {
      await agent.dispose();
    }
  }, 20000);
});
