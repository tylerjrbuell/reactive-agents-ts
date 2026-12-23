// Run: bun run repo test apps/cortex/ui/src/lib/components/autonomics/BotHomeDelegations.test.ts
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderComponent } from "../kit/test-render.js";
import { delegationDockLabel, recentDelegationBatches } from "../../home-delegations.js";
import type { DelegationLegRecord, FleetDelegationBatch } from "../../fleet-team.js";

const dock = resolve(import.meta.dir, "BotHomeDelegations.svelte");

function leg(batchId: string, n: number, over: Partial<DelegationLegRecord> = {}): DelegationLegRecord {
  return {
    legId: `${batchId}-leg${n}`,
    parentRunId: "run-1",
    parentBotId: "lead",
    childBotId: `child-${n}`,
    childBotName: `Child ${n}`,
    childRunId: null,
    batchId,
    pattern: "fanout-synthesis",
    verb: "delegate_to_bot",
    model: null,
    tierProfile: null,
    status: "completed",
    costUsd: 0.02,
    budgetCapUsd: 0.1,
    tokensUsed: 100,
    toolCount: 1,
    parentPosture: "auto",
    childPosture: "auto",
    receiptVerified: true,
    receiptStatus: "verified",
    brief: null,
    summary: null,
    startedAt: 1,
    completedAt: 2,
    ...over,
  };
}

function batch(id: string, startedAt: number, legs = 2): FleetDelegationBatch {
  return {
    batchId: id,
    parentRunId: "run-1",
    parentBotId: "lead",
    pattern: "fanout-synthesis",
    startedAt,
    totalCostUsd: 0.04,
    totalBudgetCapUsd: 0.2,
    totalTokens: 200,
    verifiedCount: legs,
    legs: Array.from({ length: legs }, (_, i) => leg(id, i + 1)),
  };
}

describe("home delegation helpers", () => {
  it("sorts newest first, caps the list and tolerates missing input", () => {
    const all = [batch("a", 1), batch("b", 4), batch("c", 3), batch("d", 2)];
    expect(recentDelegationBatches(all).map((b) => b.batchId)).toEqual(["b", "c", "d"]);
    expect(recentDelegationBatches(undefined)).toEqual([]);
    expect(recentDelegationBatches([])).toEqual([]);
  });

  it("labels the dock", () => {
    expect(delegationDockLabel(1, 1)).toBe("1 delegation");
    expect(delegationDockLabel(2, 2)).toBe("2 delegations");
    expect(delegationDockLabel(3, 7)).toBe("Delegations (latest 3 of 7)");
  });
});

describe("BotHomeDelegations", () => {
  it("renders nothing when there are no batches", async () => {
    const html = await renderComponent(dock, { batches: [], onInspectLeg: () => {} });
    expect(html).not.toContain("bot-home-delegations");
  });

  it("renders recent batch cards, capped to the newest three", async () => {
    const batches = [batch("b1", 1), batch("b2", 2), batch("b3", 3), batch("b4", 4)];
    const html = await renderComponent(dock, { batches, onInspectLeg: () => {} });
    expect(html).toContain("bot-home-delegations");
    expect(html).toContain("Delegations (latest 3 of 4)");
    expect(html).toContain("fleet-delegation-card-b4");
    expect(html).toContain("fleet-delegation-card-b2");
    expect(html).not.toContain("fleet-delegation-card-b1");
    expect(html).toContain("delegation-leg-b4-leg1");
  });

  it("collapses every card except the newest once the browser runs the card effect", () => {
    const src = readFileSync(dock, "utf8");
    expect(src).toContain("defaultExpanded={i === 0}");
  });

  it("survives a batch with no legs and a long leg summary", async () => {
    const long = leg("big", 1, { summary: "x".repeat(2000), status: "budget-stopped", receiptVerified: false, budgetCapUsd: null });
    const html = await renderComponent(dock, {
      batches: [{ ...batch("empty", 1, 0) }, { ...batch("big", 2, 0), legs: [long] }],
      onInspectLeg: () => {},
    });
    expect(html).toContain("fleet-delegation-card-empty");
    expect(html).toContain("x".repeat(2000));
  });

  it("is wired into BotHomeChatTab and opens the Inspector", () => {
    const src = readFileSync(resolve(import.meta.dir, "BotHomeChatTab.svelte"), "utf8");
    expect(src).toContain("BotHomeDelegations");
    expect(src).toContain("inspectedDelegation.set");
    expect(src).toContain('requestedBotRightTab.set("inspector")');
  });
});
