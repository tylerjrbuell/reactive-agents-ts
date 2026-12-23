import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "bun:test";
import {
  allowedChildPostures,
  budgetUsagePct,
  delegationPlanResponseToBatch,
  fetchBotTeam,
  fetchRunDelegations,
  formatBudgetMeter,
  isPostureNarrowerOrEqual,
  legStatusLabel,
  legStatusTone,
  narrowingBadgeLabel,
  runDelegationPlanApi,
  TEAMWORK_PATTERNS,
  updateBotTeamApi,
  validateTeamDraft,
} from "./fleet-team.js";

describe("fleet-team UI pure helpers", () => {
  it("enforces monotonic posture narrowing (child <= parent)", () => {
    expect(isPostureNarrowerOrEqual("read-only", "read-only")).toBe(true);
    expect(isPostureNarrowerOrEqual("read-only", "explicit")).toBe(false);
    expect(isPostureNarrowerOrEqual("read-only", "auto")).toBe(false);

    expect(isPostureNarrowerOrEqual("explicit", "read-only")).toBe(true);
    expect(isPostureNarrowerOrEqual("explicit", "explicit")).toBe(true);
    expect(isPostureNarrowerOrEqual("explicit", "auto")).toBe(false);

    expect(isPostureNarrowerOrEqual("auto", "read-only")).toBe(true);
    expect(isPostureNarrowerOrEqual("auto", "explicit")).toBe(true);
    expect(isPostureNarrowerOrEqual("auto", "auto")).toBe(true);
    expect(isPostureNarrowerOrEqual("auto", "answer-for-me")).toBe(false);
    expect(isPostureNarrowerOrEqual("answer-for-me", "auto")).toBe(true);

    expect(allowedChildPostures("read-only")).toEqual(["read-only"]);
    expect(allowedChildPostures("require-approval")).toEqual(["read-only", "require-approval"]);
    expect(allowedChildPostures("edits-only")).toEqual(["read-only", "require-approval", "edits-only", "explicit"]);
    expect(allowedChildPostures("explicit")).toEqual(["read-only", "require-approval", "edits-only", "explicit"]);
    expect(allowedChildPostures("auto")).toEqual(["read-only", "require-approval", "edits-only", "explicit", "auto"]);
    expect(allowedChildPostures("answer-for-me")).toEqual([
      "read-only",
      "require-approval",
      "edits-only",
      "explicit",
      "auto",
      "answer-for-me",
    ]);
  });

  it("formats narrowing guard badges and validates drafts", () => {
    expect(narrowingBadgeLabel("auto", "read-only")).toContain("⊆");
    expect(narrowingBadgeLabel("read-only", "auto")).toContain("Blocked");

    const err = validateTeamDraft({
      role: "orchestrator",
      parentPosture: "read-only",
      pattern: "fanout-synthesis",
      maxParallelLegs: 2,
      peers: [
        {
          peerBotId: "spec-writer",
          allowedVerbs: ["delegate_to_bot"],
          maxCostUsd: 0.1,
          toolPosture: "auto",
        },
      ],
    });
    expect(err).not.toBeNull();
    expect(err).toContain("read-only");

    const ok = validateTeamDraft({
      role: "orchestrator",
      parentPosture: "read-only",
      pattern: "fanout-synthesis",
      maxParallelLegs: 2,
      peers: [
        {
          peerBotId: "spec-research",
          allowedVerbs: ["ask_bot"],
          maxCostUsd: 0.1,
          toolPosture: "read-only",
        },
      ],
    });
    expect(ok).toBeNull();
  });

  it("formats budget meters and status pills cleanly", () => {
    expect(TEAMWORK_PATTERNS.map((p) => p.id)).toEqual(["router", "fanout-synthesis", "maker-checker"]);
    expect(formatBudgetMeter(0.02, 0.1)).toBe("$0.02 / $0.10");
    expect(formatBudgetMeter(0.0025, 0.1)).toBe("$0.0025 / $0.10");
    expect(formatBudgetMeter(0.05, null)).toBe("$0.05");
    expect(budgetUsagePct(0.02, 0.1)).toBe(20);
    expect(budgetUsagePct(0.15, 0.1)).toBe(100);
    expect(budgetUsagePct(0.02, null)).toBe(0);

    expect(legStatusLabel("completed")).toBe("Completed");
    expect(legStatusTone("completed")).toBe("ok");
    expect(legStatusLabel("budget-stopped")).toBe("Budget stopped");
    expect(legStatusTone("budget-stopped")).toBe("warn");
    expect(legStatusLabel("running")).toBe("Running");
    expect(legStatusTone("running")).toBe("accent");
  });

  it("fetches and updates team config and run delegations via injected fetch", async () => {
    const calls: string[] = [];
    const fakeFetch = async (input: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${input}`);
      if (input.endsWith("/team") && init?.method === "PATCH") {
        return new Response(
          JSON.stringify({
            botId: "orch-1",
            role: "orchestrator",
            parentPosture: "auto",
            teamConfig: { pattern: "router", peers: [] },
          }),
          { status: 200 },
        );
      }
      if (input.endsWith("/team")) {
        return new Response(
          JSON.stringify({
            botId: "orch-1",
            role: "specialist",
            parentPosture: "auto",
            teamConfig: null,
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          parentRunId: "run-1",
          parentBotId: "orch-1",
          pattern: "fanout-synthesis",
          totalCostUsd: 0.04,
          totalTokens: 900,
          verifiedCount: 1,
          legs: [],
        }),
        { status: 200 },
      );
    };

    const team = await fetchBotTeam("orch-1", "http://localhost:4321", fakeFetch);
    expect(team.ok).toBe(true);
    const updated = await updateBotTeamApi(
      "orch-1",
      { role: "orchestrator", teamConfig: { pattern: "router", peers: [] } },
      "http://localhost:4321",
      fakeFetch,
    );
    expect(updated.ok).toBe(true);
    const delegations = await fetchRunDelegations("run-1", "http://localhost:4321", fakeFetch);
    expect(delegations.ok).toBe(true);
    expect(calls).toEqual([
      "GET http://localhost:4321/api/autonomics/orch-1/team",
      "PATCH http://localhost:4321/api/autonomics/orch-1/team",
      "GET http://localhost:4321/api/runs/run-1/delegations",
    ]);
  });

  it("executes POST /api/autonomics/:id/delegate-plan and projects a FleetDelegationBatch", async () => {
    const calls: string[] = [];
    const fakeFetch = async (input: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${input}`);
      return new Response(
        JSON.stringify({
          batchId: "batch-1",
          parentRunId: "run-del-1",
          parentBotId: "orch-1",
          pattern: "fanout-synthesis",
          status: "completed",
          synthesizedSummary: "[peer-a] done",
          totals: {
            parentTokensUsed: 0,
            childrenTokensUsed: 300,
            totalTokensUsed: 300,
            parentCostUsd: 0,
            childrenCostUsd: 0.02,
            totalCostUsd: 0.02,
          },
          legs: [
            {
              legId: "leg-1",
              parentRunId: "run-del-1",
              parentBotId: "orch-1",
              childBotId: "peer-a",
              childBotName: "Peer A",
              childRunId: "child-1",
              batchId: "batch-1",
              pattern: "fanout-synthesis",
              verb: "delegate_to_bot",
              model: "mimo-v2.6:latest",
              tierProfile: "local",
              status: "completed",
              costUsd: 0.02,
              budgetCapUsd: 0.1,
              tokensUsed: 300,
              toolCount: 1,
              parentPosture: "explicit",
              childPosture: "read-only",
              receiptVerified: true,
              receiptStatus: "tool-grounded",
              brief: "Summarize",
              summary: "Done",
              startedAt: 1000,
              completedAt: 2000,
            },
          ],
        }),
        { status: 200 },
      );
    };

    const res = await runDelegationPlanApi(
      "orch-1",
      { task: "Summarize release", pattern: "parallel" },
      "http://localhost:4321",
      fakeFetch,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const batch = delegationPlanResponseToBatch(res.data);
    expect(batch.verifiedCount).toBe(1);
    expect(batch.totalBudgetCapUsd).toBe(0.1);
    expect(batch.totalCostUsd).toBe(0.02);
    expect(calls).toEqual(["POST http://localhost:4321/api/autonomics/orch-1/delegate-plan"]);

    const runnerSrc = readFileSync(
      resolve(import.meta.dir, "components/autonomics/FleetDelegationRunner.svelte"),
      "utf8",
    );
    expect(runnerSrc).toContain("run-delegation-plan-btn");
    expect(runnerSrc).toContain("FleetDelegationCard");
    expect(runnerSrc).not.toMatch(/<select[\s>]/);
    expect(runnerSrc).not.toMatch(/<[a-z][a-z0-9-]*\b[^>]*\btitle=/);
  });
});
