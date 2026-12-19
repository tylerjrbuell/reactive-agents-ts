import { describe, expect, test } from "bun:test";
import { buildContextBreakdown } from "./context-breakdown.js";
import type { ChatTurn } from "$lib/stores/chat-store.js";

function turn(partial: Partial<ChatTurn> & { id: number; role: "user" | "assistant"; content: string }): ChatTurn {
  return {
    tokensUsed: 0,
    ts: 1,
    ...partial,
  };
}

describe("buildContextBreakdown", () => {
  test("empty input reports no data and unavailable slices without fake numbers", () => {
    const bd = buildContextBreakdown({});
    expect(bd.hasData).toBe(false);
    expect(bd.source).toBe("unavailable");
    expect(bd.basisTokens).toBe(0);
    expect(bd.footnote).toBeUndefined();
    expect(bd.slices.map((s) => s.id)).toEqual(["system", "tools", "toolResults", "conversation"]);
    for (const slice of bd.slices) {
      expect(slice.tokens).toBeNull();
      expect(slice.pct).toBeNull();
      expect(slice.source).toBe("unavailable");
    }
  });

  test("honestly estimates available client text slices and marks tool schemas unavailable", () => {
    const bd = buildContextBreakdown({
      context: { tokensUsed: 1_000, windowTokens: 10_000, utilizationPct: 10, level: "low" },
      agentConfig: {
        systemPrompt: "You are a concise engineering assistant.",
        tools: ["file-read", "grep"],
        enableTools: true,
      },
      turns: [
        turn({ id: 1, role: "user", content: "Summarize the latest build output please." }),
        turn({
          id: 2,
          role: "assistant",
          content: "Build succeeded with zero warnings.",
          toolCalls: [
            { id: "c1", name: "file-read", status: "done", result: "x".repeat(400) },
          ],
        }),
      ],
    });

    expect(bd.hasData).toBe(true);
    expect(bd.source).toBe("estimated");
    expect(bd.hasEstimate).toBe(true);
    expect(bd.basisTokens).toBe(1_000);
    expect(bd.footnote).toContain("~");

    const byId = Object.fromEntries(bd.slices.map((s) => [s.id, s]));
    expect(byId.system.source).toBe("estimated");
    expect(byId.system.tokens).toBeGreaterThan(0);

    // Never invents fake per-tool schema token numbers.
    expect(byId.tools.source).toBe("unavailable");
    expect(byId.tools.tokens).toBeNull();
    expect(byId.tools.pct).toBeNull();
    expect(byId.tools.detail).toContain("2 active");

    expect(byId.toolResults.source).toBe("estimated");
    expect(byId.toolResults.tokens).toBe(100);
    expect(byId.toolResults.pct).toBe(10);
    expect(byId.toolResults.detail).toBe("1 result");

    expect(byId.conversation.source).toBe("estimated");
    expect(byId.conversation.tokens).toBeGreaterThan(0);
    expect(byId.conversation.detail).toBe("2 msgs");
  });

  test("uses exact measured slices without estimate markers when provided", () => {
    const bd = buildContextBreakdown({
      context: { tokensUsed: 2_000, windowTokens: 10_000, utilizationPct: 20, level: "low" },
      measured: {
        system: 400,
        tools: 600,
        toolResults: 500,
        conversation: 500,
      },
    });

    expect(bd.hasData).toBe(true);
    expect(bd.source).toBe("measured");
    expect(bd.hasEstimate).toBe(false);
    expect(bd.footnote).toBeUndefined();
    expect(bd.slices.map((s) => [s.id, s.tokens, s.pct, s.source])).toEqual([
      ["system", 400, 20, "measured"],
      ["tools", 600, 30, "measured"],
      ["toolResults", 500, 25, "measured"],
      ["conversation", 500, 25, "measured"],
    ]);
  });

  test("includes enabled persona instructions in system prompt estimate and ignores disabled persona", () => {
    const enabled = buildContextBreakdown({
      agentConfig: {
        persona: { enabled: true, role: "reviewer", instructions: "Check every edge case carefully." },
      },
    });
    const disabled = buildContextBreakdown({
      agentConfig: {
        persona: { enabled: false, role: "reviewer", instructions: "Check every edge case carefully." },
      },
    });

    expect(enabled.slices[0].source).toBe("estimated");
    expect(enabled.slices[0].tokens).toBeGreaterThan(0);
    expect(disabled.slices[0].source).toBe("unavailable");
    expect(disabled.slices[0].tokens).toBeNull();
  });

  test("falls back to sum of known slices when context reading is absent", () => {
    const bd = buildContextBreakdown({
      turns: [
        turn({ id: 1, role: "user", content: "a".repeat(80) }),
        turn({ id: 2, role: "assistant", content: "b".repeat(80) }),
      ],
    });
    expect(bd.basisTokens).toBe(40);
    expect(bd.slices.find((s) => s.id === "conversation")?.pct).toBe(100);
  });
});
