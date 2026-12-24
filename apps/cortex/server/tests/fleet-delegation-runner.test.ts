// Run: bun run repo test apps/cortex/server/tests/fleet-delegation-runner.test.ts
import { afterEach, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { Elysia } from "elysia";
import { deriveRunAssessment } from "@reactive-agents/core";
import type { FleetLegExecutor } from "@reactive-agents/runtime";
import { openDatabase } from "../db/schema.js";
import { createAutonomic, type AutonomicsGateway } from "../services/autonomics.js";
import { updateBotTeam } from "../services/fleet-team.js";
import {
  normalizeDelegationPattern,
  runGovernedDelegationPlan,
  toolPostureToDelegationPolicy,
} from "../services/fleet-delegation-runner.js";
import { makeCortexChatTool } from "../ops/cortex-chat-tool.js";
import { makeTestCortexOpDeps } from "./helpers/cortex-op-deps.js";
import { autonomicsRouter } from "../api/autonomics.js";
import { runDelegationsRouter } from "../api/run-delegations-routes.js";
import { installResourceEventEmitter } from "../services/resource-events.js";

function makeFakeGateway(): AutonomicsGateway {
  return {
    listProcesses: () => [],
    startProcess: () => {},
    stopProcess: () => {},
    agentRemoved: () => {},
    triggerNow: async (agentId) => ({ runId: `run-${agentId}`, agentId }),
  };
}

async function seedOrchestratorFleet(db: ReturnType<typeof openDatabase>, gateway: AutonomicsGateway) {
  await createAutonomic(db, gateway, {
    id: "orch-main",
    name: "Main Orchestrator",
    provider: "ollama",
    model: "mimo-v2.6:latest",
    toolPosture: "explicit",
  });
  await createAutonomic(db, gateway, {
    id: "orch-readonly",
    name: "Read-Only Orchestrator",
    provider: "ollama",
    model: "mimo-v2.6:latest",
    toolPosture: "read-only",
  });
  await createAutonomic(db, gateway, {
    id: "peer-research",
    name: "Research Peer",
    provider: "ollama",
    model: "mimo-v2.6:latest",
    tierProfile: "local",
    toolPosture: "read-only",
  });
  await createAutonomic(db, gateway, {
    id: "peer-writer",
    name: "Writer Peer",
    provider: "ollama",
    model: "mimo-v2.6:latest",
    tierProfile: "local",
    toolPosture: "explicit",
  });

  updateBotTeam(db, "orch-main", {
    role: "orchestrator",
    teamConfig: {
      pattern: "fanout-synthesis",
      maxParallelLegs: 2,
      peers: [
        {
          peerBotId: "peer-research",
          allowedVerbs: ["ask_bot", "delegate_to_bot", "run_team_fanout"],
          maxCostUsd: 0.15,
          maxTokens: 12_000,
          toolPosture: "read-only",
        },
        {
          peerBotId: "peer-writer",
          allowedVerbs: ["ask_bot", "delegate_to_bot", "run_team_fanout"],
          maxCostUsd: 0.2,
          maxTokens: 15_000,
          toolPosture: "explicit",
        },
      ],
    },
  });

  updateBotTeam(db, "orch-readonly", {
    role: "orchestrator",
    teamConfig: {
      pattern: "router",
      peers: [
        {
          peerBotId: "peer-research",
          allowedVerbs: ["ask_bot"],
          maxCostUsd: 0.1,
          toolPosture: "read-only",
        },
      ],
    },
  });
}

function makeVerifiedExecutor(
  seenBriefs: Array<{ peerBotId: string; access: string | undefined; maxCostUsd: number | undefined }>,
): FleetLegExecutor {
  let seq = 0;
  return (brief, leg) =>
    Effect.sync(() => {
      seq += 1;
      seenBriefs.push({
        peerBotId: leg.peerBotId,
        access: brief.policy.access,
        maxCostUsd: brief.budget.maxCostUsd,
      });
      const childRunId = `child-run-${seq}-${leg.peerBotId}`;
      const tokensUsed = 420 * seq;
      const costUsd = 0.01 * seq;
      const assessment = deriveRunAssessment({
        runId: childRunId,
        assessedAt: new Date().toISOString(),
        trace: { outcome: "completed", durationMs: 120, iterations: 2 },
        receipt: {
          verdict: "tool-grounded",
          confidence: 0.92,
          toolsUsedCount: 1,
          toolCallsOk: 1,
          toolCallsFailed: 0,
          deliverablesProduced: 1,
          deliverablesMissing: 0,
        },
        btps: {
          totalBilledTokens: tokensUsed,
          solvedTasks: 1,
          estimatedCostUsd: costUsd,
        },
      });
      return {
        report: {
          schemaVersion: "c5-delegation-report.v1",
          delegationId: brief.delegationId,
          childRunId,
          reportedStatus: "completed",
          summary: `${leg.peerBotId} completed: ${brief.objective}`,
          claimedTokensUsed: tokensUsed,
          claimedCostUsd: costUsd,
          completedAt: new Date().toISOString(),
        },
        assessment,
      };
    });
}

describe("fleet-delegation-runner (Item 185)", () => {
  afterEach(() => {
    installResourceEventEmitter(null);
  });

  it("executes POST /api/autonomics/:id/delegate-plan via executeGovernedDelegationPlan, persists verified legs, and emits resource events", async () => {
    const db = openDatabase(":memory:");
    const gw = makeFakeGateway();
    await seedOrchestratorFleet(db, gw);

    const emitted: Array<{ resource: string; action: string | undefined; id: string | undefined }> = [];
    installResourceEventEmitter((resource, action, id) => {
      emitted.push({ resource, action, id });
    });

    const seenBriefs: Array<{ peerBotId: string; access: string | undefined; maxCostUsd: number | undefined }> = [];
    const app = new Elysia()
      .use(
        autonomicsRouter(db, gw, { db }, undefined, {
          executeDelegationLeg: makeVerifiedExecutor(seenBriefs),
        }),
      )
      .use(runDelegationsRouter(db));

    const res = await app.handle(
      new Request("http://localhost/api/autonomics/orch-main/delegate-plan", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          task: "Audit release readiness",
          pattern: "parallel",
          parentRunId: "run-parent-185",
        }),
      }),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      batchId: string;
      parentRunId: string;
      pattern: string;
      status: string;
      synthesizedSummary: string;
      totals: { totalTokensUsed: number; totalCostUsd: number };
      legs: Array<{
        childBotId: string;
        status: string;
        receiptVerified: boolean;
        receiptStatus: string;
        childPosture: string;
        parentPosture: string;
      }>;
    };

    expect(body.parentRunId).toBe("run-parent-185");
    expect(body.pattern).toBe("fanout-synthesis");
    expect(body.status).toBe("completed");
    expect(body.legs.length).toBe(2);
    expect(body.legs.every((l) => l.status === "completed" && l.receiptVerified)).toBe(true);
    expect(body.legs.every((l) => l.receiptStatus === "tool-grounded")).toBe(true);
    expect(body.totals.totalTokensUsed).toBe(420 + 840);
    expect(body.synthesizedSummary).toContain("peer-research");
    expect(body.synthesizedSummary).toContain("peer-writer");

    // Verify carved budgets and narrowed policies reached the runtime executor
    expect(seenBriefs).toEqual([
      { peerBotId: "peer-research", access: "read-only", maxCostUsd: 0.15 },
      { peerBotId: "peer-writer", access: "inherit", maxCostUsd: 0.2 },
    ]);

    // Verify GET /api/runs/:runId/delegations projects the persisted Delegation Tree
    const treeRes = await app.handle(
      new Request("http://localhost/api/runs/run-parent-185/delegations"),
    );
    expect(treeRes.status).toBe(200);
    const tree = (await treeRes.json()) as { verifiedCount: number; legs: unknown[] };
    expect(tree.verifiedCount).toBe(2);
    expect(tree.legs.length).toBe(2);

    // Verify live cortex.resource.changed emissions for autonomics + runs
    expect(emitted.some((e) => e.resource === "autonomics" && e.id === "orch-main")).toBe(true);
    expect(emitted.some((e) => e.resource === "runs" && e.id === "run-parent-185")).toBe(true);
  });

  it("enforces monotonic child <= parent posture narrowing and rejects privilege escalation", async () => {
    const db = openDatabase(":memory:");
    const gw = makeFakeGateway();
    await seedOrchestratorFleet(db, gw);

    const seenBriefs: Array<{ peerBotId: string; access: string | undefined; maxCostUsd: number | undefined }> = [];
    const app = new Elysia().use(
      autonomicsRouter(db, gw, { db }, undefined, {
        executeDelegationLeg: makeVerifiedExecutor(seenBriefs),
      }),
    );

    const res = await app.handle(
      new Request("http://localhost/api/autonomics/orch-readonly/delegate-plan", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          task: "Attempt escalation",
          pattern: "sequential",
          peerAssignments: [
            {
              peerBotId: "peer-research",
              objective: "Write files despite read-only parent",
              toolPosture: "auto",
            },
          ],
        }),
      }),
    );

    expect(res.status).toBe(400);
    const err = (await res.json()) as { code: string; error: string };
    expect(err.code).toBe("posture-escalation-rejected");
    expect(seenBriefs.length).toBe(0);

    // Also verify policy mapping preserves strict monotonicity
    expect(toolPostureToDelegationPolicy("read-only").access).toBe("read-only");
    expect(toolPostureToDelegationPolicy("read-only").egress?.allowShell).toBe(false);
    expect(toolPostureToDelegationPolicy("explicit").egress?.allowFileWrite).toBe(false);
    expect(toolPostureToDelegationPolicy("auto").egress?.allowShell).toBe(true);
  });

  it("fails closed when a child receipt fails C5 verification", async () => {
    const db = openDatabase(":memory:");
    const gw = makeFakeGateway();
    await seedOrchestratorFleet(db, gw);

    const unverifiedExecutor: FleetLegExecutor = (brief) =>
      Effect.succeed({
        report: {
          schemaVersion: "c5-delegation-report.v1",
          delegationId: brief.delegationId,
          childRunId: "child-ungrounded",
          reportedStatus: "completed",
          summary: "Claimed done without grounding",
        },
        assessment: deriveRunAssessment({
          runId: "child-ungrounded",
          trace: { outcome: "completed" },
          receipt: { verdict: "ungrounded", confidence: 0.2 },
        }),
      });

    const res = await runGovernedDelegationPlan(db, "orch-main", {
      task: "Check grounding",
      pattern: "sequential",
      parentRunId: "run-ungrounded",
      executeLeg: unverifiedExecutor,
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("receipt-verification-failed");
      expect(res.status).toBe(409);
    }
  });

  it("exposes team.list and team.get via the unified cortex tool", async () => {
    const db = openDatabase(":memory:");
    const gw = makeFakeGateway();
    await seedOrchestratorFleet(db, gw);

    const opFixture = makeTestCortexOpDeps({ db, gateway: gw });
    try {
      const cortex = makeCortexChatTool(opFixture.deps, { posture: "auto" });
      const teamOut = (await Effect.runPromise(
        cortex.handler({ op: "team.get", input: { botId: "peer-research" } }),
      )) as { role?: string };
      expect(teamOut.role).toBe("specialist");
    } finally {
      opFixture.close();
      db.close();
    }
  });
});

describe("normalizeDelegationPattern", () => {
  it("maps the request shorthands to runtime patterns: sequential -> router, parallel -> fanout-synthesis", () => {
    expect(normalizeDelegationPattern("sequential", "maker-checker")).toBe("router");
    expect(normalizeDelegationPattern("parallel", "router")).toBe("fanout-synthesis");
    expect(normalizeDelegationPattern("router", "maker-checker")).toBe("router");
    expect(normalizeDelegationPattern(undefined, "maker-checker")).toBe("maker-checker");
    expect(normalizeDelegationPattern("bogus", "router")).toBeNull();
  });
});
