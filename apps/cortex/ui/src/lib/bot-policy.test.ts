import { describe, expect, it } from "bun:test";
import {
  BOT_STRATEGY_OPTIONS,
  BOT_TIER_PROFILE_OPTIONS,
  addEgressHostChip,
  auditDecisionLabel,
  auditDecisionTone,
  fetchBotAuditLog,
  formatEgressSummary,
  formatStrategyLabel,
  formatStrategyTierSummary,
  formatTierProfileLabel,
  normalizeEgressHost,
} from "./bot-policy.js";

describe("bot-policy helpers", () => {
  it("exposes supported strategy and tier profile options", () => {
    const strategyVals = BOT_STRATEGY_OPTIONS.map((o) => o.value);
    expect(strategyVals).toContain("adaptive");
    expect(strategyVals).toContain("reactive");
    expect(strategyVals).toContain("plan-execute-reflect");
    expect(strategyVals).toContain("tree-of-thought");
    expect(strategyVals).toContain("reflexion");

    const tierVals = BOT_TIER_PROFILE_OPTIONS.map((o) => o.value);
    expect(tierVals).toEqual(["", "local", "mid", "large", "frontier"]);
  });

  it("formats strategy and tier profile summaries cleanly", () => {
    expect(formatStrategyLabel("plan-execute-reflect")).toBe("Plan · Execute · Reflect");
    expect(formatStrategyLabel(null)).toBe("Auto");
    expect(formatTierProfileLabel("local")).toBe("Local");
    expect(formatTierProfileLabel(null)).toBe("Auto");
    expect(formatStrategyTierSummary({ strategy: "reflexion", tierProfile: "large" })).toBe(
      "Reflexion · Large tier",
    );
    expect(formatStrategyTierSummary({ strategy: null, tierProfile: null })).toBe("Auto · auto tier");
  });

  it("normalizes and validates egress domain patterns", () => {
    expect(normalizeEgressHost("https://API.GitHub.com/repos/foo")).toBe("api.github.com");
    expect(normalizeEgressHost(" *.Example.com ")).toBe("*.example.com");
    expect(normalizeEgressHost("invalid host")).toBeNull();
    expect(normalizeEgressHost("*.localhost")).toBeNull();

    const added = addEgressHostChip(["api.github.com"], "https://api.openai.com/v1");
    expect(added).toEqual({ ok: true, hosts: ["api.github.com", "api.openai.com"] });

    const deduped = addEgressHostChip(["api.github.com"], "API.GITHUB.COM");
    expect(deduped).toEqual({ ok: true, hosts: ["api.github.com"] });

    const bad = addEgressHostChip([], "not a host");
    expect(bad.ok).toBe(false);
  });

  it("formats egress summary truthfully for fail-closed and allow/deny modes", () => {
    expect(formatEgressSummary(null)).toBe("Default SSRF guard");
    expect(formatEgressSummary({ allowOutbound: false })).toBe("Outbound blocked (fail-closed)");
    expect(
      formatEgressSummary({
        allowOutbound: true,
        allowedHosts: ["api.github.com", "*.openai.com"],
        deniedHosts: ["evil.test"],
      }),
    ).toBe("2 allowed · 1 denied");
  });

  it("maps audit decision tones/labels and fetches audit entries safely", async () => {
    expect(auditDecisionTone("deny")).toBe("bad");
    expect(auditDecisionTone("approval")).toBe("warn");
    expect(auditDecisionTone("allow")).toBe("ok");
    expect(auditDecisionLabel("deny")).toBe("Denied");

    const fetcher = (async () =>
      new Response(
        JSON.stringify({
          entries: [
            {
              id: 1,
              ts: 1000,
              agentId: "bot-1",
              runId: "run-1",
              action: "network.egress",
              resource: "http-get",
              decision: "deny",
              reason: "Host denied",
              source: "ToolCallCompleted",
            },
          ],
          total: 1,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const entries = await fetchBotAuditLog("bot-1", 10, "http://localhost:4399", fetcher);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.decision).toBe("deny");
  });
});
