import { describe, expect, test } from "bun:test";
import { buildPolicyBudgetSummary } from "./policy-budget-summary.js";
import type { ChatSession, ChatTurn } from "$lib/stores/chat-store.js";

function session(agentConfig: Record<string, unknown> = {}, overrides: Partial<ChatSession> = {}): ChatSession {
  return {
    sessionId: "s1",
    name: "Test session",
    agentConfig,
    createdAt: 1,
    lastUsedAt: 2,
    ...overrides,
  };
}

function turn(partial: Partial<ChatTurn> & { id: number; role: "user" | "assistant" }): ChatTurn {
  return {
    content: "",
    tokensUsed: 0,
    ts: 1,
    ...partial,
  };
}

describe("buildPolicyBudgetSummary", () => {
  test("hides card completely when no session, activity, or policy exists", () => {
    const summary = buildPolicyBudgetSummary({});
    expect(summary.show).toBe(false);
    expect(summary.policy.show).toBe(false);
    expect(summary.callsLabel).toBe("0 calls");
    expect(summary.tokensLabel).toBe("0 tok");
    expect(summary.costLabel).toBe("—");
  });

  test("omits policy status hint when no explicit gate or pending approval exists", () => {
    const summary = buildPolicyBudgetSummary({
      session: session({ provider: "anthropic" }),
      totals: { tokens: 2_500, costUsd: 0.012, costKnown: true },
      turns: [
        turn({
          id: 1,
          role: "assistant",
          toolCalls: [
            { id: "t1", name: "file-read", status: "done" },
            { id: "t2", name: "grep", status: "done" },
          ],
          usage: {
            tokensTotal: 2_500,
            tokensIn: 2_000,
            tokensOut: 500,
            estimated: false,
            costUsd: 0.012,
            cacheReadTokensIn: 0,
            cacheCreationTokensIn: 0,
            billedTokens: 0,
            reasoningTokens: 0,
            calls: [
              { callId: "l1", tokensTotal: 1_500, estimated: false, model: "claude", provider: "anthropic", durationMs: 420 },
              { callId: "l2", tokensTotal: 1_000, estimated: false, model: "claude", provider: "anthropic", durationMs: 310 },
            ],
          },
        }),
      ],
    });

    expect(summary.show).toBe(true);
    expect(summary.activeRun).toBe(false);
    expect(summary.llmCalls).toBe(2);
    expect(summary.toolCalls).toBe(2);
    expect(summary.callsLabel).toBe("2 LLM · 2 tool");
    expect(summary.tokensLabel).toBe("2.5k tok");
    expect(summary.costLabel).toBe("$0.012");
    expect(summary.policy.show).toBe(false);
  });

  test("shows ToolPolicyGate hint when explicit approvalPolicy is configured", () => {
    const summary = buildPolicyBudgetSummary({
      session: session({
        provider: "openai",
        approvalPolicy: { mode: "detach", tools: ["shell-execute", "file-write"], commands: ["git push"] },
      }),
      totals: { tokens: 1_000, costUsd: 0.005, costKnown: true },
    });

    expect(summary.policy.show).toBe(true);
    expect(summary.policy.tone).toBe("neutral");
    expect(summary.policy.label).toBe("ToolPolicyGate");
    expect(summary.policy.detail).toBe("2 tools · 1 command · pause");
  });

  test("elevates pending approvals and durable gates with warn tone", () => {
    const summary = buildPolicyBudgetSummary({
      session: session(
        {
          provider: "ollama",
          approvalPolicy: { mode: "detach", tools: ["shell-execute"], commands: [] },
        },
        {
          pendingApprovals: [
            {
              runId: "r1",
              sessionId: "s1",
              userMessage: "Run shell command",
              gateId: "g1",
              toolName: "shell-execute",
              args: {},
              createdAt: 100,
            },
          ],
        },
      ),
      turns: [
        turn({
          id: 2,
          role: "assistant",
          streaming: true,
          liveTokens: 400,
        }),
      ],
      pendingGatesCount: 1,
    });

    expect(summary.show).toBe(true);
    expect(summary.activeRun).toBe(true);
    expect(summary.local).toBe(true);
    expect(summary.costLabel).toBe("free (local)");
    expect(summary.policy.show).toBe(true);
    expect(summary.policy.tone).toBe("warn");
    expect(summary.policy.label).toBe("2 approvals pending");
    expect(summary.policy.detail).toBe("1 tool · pause");
  });
});
