import { describe, expect, it } from "bun:test";
import {
  DEFAULT_AUTONOMIC_MAX_ITERATIONS,
  formatAgentModelSummary,
  formatApprovalSummary,
  formatBudgetSummary,
  formatNotificationsSummary,
  formatSoulPreview,
  summarizeBotConnectors,
  summarizeBotMemory,
  summarizeBotSkills,
  summarizeBotTools,
  validateMaxIterationsInput,
} from "./bot-settings.js";

describe("bot-settings pure helpers", () => {
  it("validates maxIterations within 1..200 and defaults to 25", () => {
    expect(DEFAULT_AUTONOMIC_MAX_ITERATIONS).toBe(25);
    expect(validateMaxIterationsInput("25")).toEqual({ ok: true, value: 25 });
    expect(validateMaxIterationsInput("1")).toEqual({ ok: true, value: 1 });
    expect(validateMaxIterationsInput("200")).toEqual({ ok: true, value: 200 });
    expect(validateMaxIterationsInput("0").ok).toBe(false);
    expect(validateMaxIterationsInput("-3").ok).toBe(false);
    expect(validateMaxIterationsInput("201").ok).toBe(false);
    expect(validateMaxIterationsInput("12.5").ok).toBe(false);
    expect(validateMaxIterationsInput("abc").ok).toBe(false);
  });

  it("formats agent model, soul preview, approval, budget, and notifications summaries", () => {
    expect(formatAgentModelSummary({ provider: "ollama", model: "qwen3:8b" })).toBe("ollama / qwen3:8b");
    expect(formatAgentModelSummary({ provider: "anthropic", model: null })).toBe("anthropic · default model");
    expect(formatAgentModelSummary({ provider: null, model: null })).toBe("Default provider");

    expect(formatSoulPreview(null)).toBe("No instructions configured");
    expect(formatSoulPreview("   ")).toBe("No instructions configured");
    expect(formatSoulPreview("Track BTC and ETH prices using live web search.")).toBe(
      "Track BTC and ETH prices using live web search.",
    );
    expect(formatSoulPreview("A".repeat(120)).endsWith("…")).toBe(true);

    expect(
      formatApprovalSummary({ toolPosture: "read-only", policySummary: null, askBeforeRiskyTools: true }),
    ).toBe("Mutating tools blocked");
    expect(
      formatApprovalSummary({ toolPosture: "auto", policySummary: null, askBeforeRiskyTools: true }),
    ).toBe("Gate risky tools (headless block)");
    expect(
      formatApprovalSummary({ toolPosture: "auto", policySummary: null, askBeforeRiskyTools: false }),
    ).toBe("Approvals off");

    expect(formatBudgetSummary({ id: "crypto-bot", budget: null }, [])).toBe("No spend cap");
    expect(
      formatBudgetSummary({ id: "crypto-bot", budget: { costLimit: 1.5, tokenLimit: 64000 } }, []),
    ).toBe("$1.50/run · 64,000 tok");
    expect(
      formatBudgetSummary(
        { id: "crypto-bot", budget: null },
        [
          {
            id: "bud-1",
            scope: "agent",
            scopeId: "crypto-bot",
            period: "day",
            limitUsd: 5,
            enabled: true,
            label: "Crypto Bot daily",
            status: { spentUsd: 1.25, pct: 25, state: "ok" },
          },
        ],
      ),
    ).toBe("$1.25 / $5.00 day");

    expect(formatNotificationsSummary(undefined)).toBe("Active");
    expect(formatNotificationsSummary({ muted: false })).toBe("Active");
    expect(formatNotificationsSummary({ muted: true })).toBe("Muted");
  });

  it("summarizes memory, connectors, tools, and skills counts truthfully", () => {
    expect(summarizeBotMemory(null)).toEqual({
      total: 0,
      semanticCount: 0,
      proceduralCount: 0,
      episodicCount: 0,
      label: "No memory yet",
    });
    expect(
      summarizeBotMemory({
        agentId: "crypto-bot",
        available: true,
        dbPath: "/tmp/memory.db",
        semantic: [
          {
            id: "sem-1",
            content: "Cannot fetch live market prices",
            summary: "Stale capability limitation",
            importance: 0.9,
            verified: false,
            tags: ["market-data", "capability-limitation"],
            createdAt: "2026-12-20T00:00:00.000Z",
            updatedAt: "2026-12-20T00:00:00.000Z",
            accessCount: 3,
            lastAccessedAt: "2026-12-20T01:00:00.000Z",
          },
        ],
        procedural: [],
        episodic: [],
      }),
    ).toEqual({
      total: 1,
      semanticCount: 1,
      proceduralCount: 0,
      episodicCount: 0,
      label: "1 fact",
    });

    expect(
      summarizeBotConnectors([
        { serverId: "s1", name: "filesystem", enabled: true, lastStatus: "ok", tools: [{ toolName: "read" }] },
        { serverId: "s2", name: "github", enabled: true, lastStatus: null, tools: [{ toolName: "issues" }, { toolName: "prs" }] },
        { serverId: "s3", name: "disabled-one", enabled: false, lastStatus: "error", tools: [] },
      ]),
    ).toEqual({
      enabledCount: 2,
      connectedCount: 1,
      totalCount: 3,
      toolCount: 3,
      label: "1 connected · 2 enabled",
    });

    expect(
      summarizeBotTools({
        toolPosture: "explicit",
        policySummary: {
          defaultAction: "deny",
          toolRuleCount: 3,
          allowedTools: ["web-search", "http-get"],
          deniedTools: ["shell-execute"],
          requireApprovalTools: ["file-write"],
        },
      }),
    ).toEqual({
      allowCount: 2,
      denyCount: 1,
      approvalCount: 1,
      label: "2 allow · 1 deny · 1 approval",
    });

    expect(
      summarizeBotSkills({
        agentId: "crypto-bot",
        available: true,
        refineWith: null,
        skills: [
          {
            id: "sk-1",
            name: "price-check",
            description: "Check live spot prices",
            source: "learned",
            confidence: "expert",
            evolutionMode: "locked",
            version: 2,
            instructions: "Use web-search.",
            useCount: 5,
            successRate: 0.9,
            refinementCount: 1,
            taskCategories: [],
            lastActivatedAt: null,
            lastRefinedAt: null,
            createdAt: "2026-12-20T00:00:00.000Z",
            updatedAt: "2026-12-20T00:00:00.000Z",
            versions: [],
          },
        ],
      }),
    ).toEqual({
      total: 1,
      lockedCount: 1,
      autoCount: 0,
      suggestCount: 0,
      label: "1 skill · 1 locked",
    });
  });
});
