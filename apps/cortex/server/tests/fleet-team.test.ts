import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { Elysia } from "elysia";
import { openDatabase } from "../db/schema.js";
import { createAutonomic, type AutonomicsGateway } from "../services/autonomics.js";
import {
  getBotTeam,
  isPostureNarrowerOrEqual,
  listBotDelegationBatches,
  listRunDelegations,
  recordDelegationLeg,
  updateBotTeam,
} from "../services/fleet-team.js";
import { makeFleetTeamChatTools } from "../services/fleet-team-chat-tools.js";
import { autonomicsRouter } from "../api/autonomics.js";
import { runDelegationsRouter } from "../api/run-delegations-routes.js";

function makeFakeGateway(): AutonomicsGateway {
  return {
    listProcesses: () => [],
    startProcess: () => {},
    stopProcess: () => {},
    agentRemoved: () => {},
    triggerNow: async (agentId) => ({ runId: `run-${agentId}`, agentId }),
  };
}

async function seedFleetBots(db: ReturnType<typeof openDatabase>, gateway: AutonomicsGateway) {
  await createAutonomic(db, gateway, {
    id: "orch-lead",
    name: "Lead Orchestrator",
    provider: "ollama",
    model: "qwen3:14b",
    toolPosture: "auto",
  });
  await createAutonomic(db, gateway, {
    id: "readonly-lead",
    name: "Read-Only Analyst",
    provider: "ollama",
    model: "gemma4:e4b",
    toolPosture: "read-only",
  });
  await createAutonomic(db, gateway, {
    id: "spec-research",
    name: "Research Specialist",
    provider: "ollama",
    model: "gemma4:e4b",
    tierProfile: "local",
    toolPosture: "read-only",
  });
  await createAutonomic(db, gateway, {
    id: "spec-writer",
    name: "Writer Specialist",
    provider: "ollama",
    model: "qwen3:4b",
    tierProfile: "local",
    toolPosture: "auto",
  });
}

describe("fleet-team service & monotonic narrowing", () => {
  it("enforces monotonic posture narrowing (child <= parent)", () => {
    expect(isPostureNarrowerOrEqual("auto", "auto")).toBe(true);
    expect(isPostureNarrowerOrEqual("auto", "explicit")).toBe(true);
    expect(isPostureNarrowerOrEqual("auto", "read-only")).toBe(true);

    expect(isPostureNarrowerOrEqual("explicit", "read-only")).toBe(true);
    expect(isPostureNarrowerOrEqual("explicit", "explicit")).toBe(true);
    expect(isPostureNarrowerOrEqual("explicit", "auto")).toBe(false);

    expect(isPostureNarrowerOrEqual("read-only", "read-only")).toBe(true);
    expect(isPostureNarrowerOrEqual("read-only", "explicit")).toBe(false);
    expect(isPostureNarrowerOrEqual("read-only", "auto")).toBe(false);
  });

  it("rejects read-only parent granting auto or explicit posture to a peer", async () => {
    const db = openDatabase(":memory:");
    const gw = makeFakeGateway();
    await seedFleetBots(db, gw);

    const resAuto = updateBotTeam(db, "readonly-lead", {
      role: "orchestrator",
      teamConfig: {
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
      },
    });
    expect(resAuto.ok).toBe(false);
    if (!resAuto.ok) {
      expect(resAuto.status).toBe(400);
      expect(resAuto.code).toBe("posture-escalation-rejected");
    }

    const resExplicit = updateBotTeam(db, "readonly-lead", {
      role: "orchestrator",
      teamConfig: {
        pattern: "router",
        peers: [
          {
            peerBotId: "spec-writer",
            allowedVerbs: ["ask_bot"],
            toolPosture: "explicit",
          },
        ],
      },
    });
    expect(resExplicit.ok).toBe(false);
    if (!resExplicit.ok) {
      expect(resExplicit.code).toBe("posture-escalation-rejected");
    }

    const resOk = updateBotTeam(db, "readonly-lead", {
      role: "orchestrator",
      teamConfig: {
        pattern: "router",
        peers: [
          {
            peerBotId: "spec-research",
            allowedVerbs: ["ask_bot"],
            maxCostUsd: 0.05,
            toolPosture: "read-only",
          },
        ],
      },
    });
    expect(resOk.ok).toBe(true);
    if (resOk.ok) {
      expect(resOk.role).toBe("orchestrator");
      expect(resOk.teamConfig?.peers).toHaveLength(1);
      expect(resOk.teamConfig?.peers[0]?.toolPosture).toBe("read-only");
    }
    db.close();
  });

  it("rejects invalid pattern, self-delegation, duplicate peers, and invalid budget bounds", async () => {
    const db = openDatabase(":memory:");
    const gw = makeFakeGateway();
    await seedFleetBots(db, gw);

    const selfRes = updateBotTeam(db, "orch-lead", {
      role: "orchestrator",
      teamConfig: {
        pattern: "router",
        peers: [{ peerBotId: "orch-lead", allowedVerbs: ["ask_bot"] }],
      },
    });
    expect(selfRes.ok).toBe(false);

    const dupRes = updateBotTeam(db, "orch-lead", {
      role: "orchestrator",
      teamConfig: {
        pattern: "fanout-synthesis",
        peers: [
          { peerBotId: "spec-research", allowedVerbs: ["ask_bot"] },
          { peerBotId: "spec-research", allowedVerbs: ["delegate_to_bot"] },
        ],
      },
    });
    expect(dupRes.ok).toBe(false);

    const badCost = updateBotTeam(db, "orch-lead", {
      role: "orchestrator",
      teamConfig: {
        pattern: "maker-checker",
        peers: [{ peerBotId: "spec-research", allowedVerbs: ["ask_bot"], maxCostUsd: -1 }],
      },
    });
    expect(badCost.ok).toBe(false);

    const badPattern = updateBotTeam(db, "orch-lead", {
      role: "orchestrator",
      teamConfig: {
        pattern: "invalid-pattern",
        peers: [],
      },
    });
    expect(badPattern.ok).toBe(false);
    db.close();
  });

  it("persists team config and serves GET/PATCH /api/autonomics/:id/team", async () => {
    const db = openDatabase(":memory:");
    const gw = makeFakeGateway();
    await seedFleetBots(db, gw);

    const app = new Elysia().use(autonomicsRouter(db, gw));

    const getBefore = await app.handle(new Request("http://localhost/api/autonomics/orch-lead/team"));
    expect(getBefore.status).toBe(200);
    const beforeJson = (await getBefore.json()) as { role: string; parentPosture: string; teamConfig: unknown };
    expect(beforeJson.role).toBe("specialist");
    expect(beforeJson.parentPosture).toBe("auto");

    const patchRes = await app.handle(
      new Request("http://localhost/api/autonomics/orch-lead/team", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          role: "orchestrator",
          teamConfig: {
            pattern: "fanout-synthesis",
            maxParallelLegs: 3,
            peers: [
              {
                peerBotId: "spec-research",
                allowedVerbs: ["ask_bot", "run_team_fanout"],
                maxCostUsd: 0.1,
                toolPosture: "read-only",
                requireApproval: false,
              },
              {
                peerBotId: "spec-writer",
                allowedVerbs: ["delegate_to_bot"],
                maxCostUsd: 0.25,
                toolPosture: "auto",
                requireApproval: true,
              },
            ],
          },
        }),
      }),
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      role: string;
      teamConfig: { pattern: string; maxParallelLegs: number; peers: Array<{ peerBotId: string }> };
    };
    expect(patched.role).toBe("orchestrator");
    expect(patched.teamConfig.pattern).toBe("fanout-synthesis");
    expect(patched.teamConfig.maxParallelLegs).toBe(3);
    expect(patched.teamConfig.peers.map((p) => p.peerBotId)).toEqual(["spec-research", "spec-writer"]);

    const loaded = getBotTeam(db, "orch-lead");
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.role).toBe("orchestrator");
      expect(loaded.teamConfig?.pattern).toBe("fanout-synthesis");
    }
    db.close();
  });

  it("records and projects delegation legs via GET /api/runs/:runId/delegations and home-chat", async () => {
    const db = openDatabase(":memory:");
    const gw = makeFakeGateway();
    await seedFleetBots(db, gw);

    const now = Date.now();
    recordDelegationLeg(db, {
      legId: "leg-1",
      parentRunId: "run-orch-1",
      parentBotId: "orch-lead",
      childBotId: "spec-research",
      childBotName: "Research Specialist",
      childRunId: "run-child-1",
      batchId: "batch-1",
      pattern: "fanout-synthesis",
      verb: "run_team_fanout",
      model: "gemma4:e4b",
      tierProfile: "local",
      status: "completed",
      costUsd: 0.02,
      budgetCapUsd: 0.1,
      tokensUsed: 1240,
      toolCount: 3,
      parentPosture: "auto",
      childPosture: "read-only",
      receiptVerified: true,
      receiptStatus: "verified",
      brief: "Gather primary sources",
      summary: "Collected 4 citations with verified receipt.",
      startedAt: now - 4000,
      completedAt: now - 1200,
    });
    recordDelegationLeg(db, {
      legId: "leg-2",
      parentRunId: "run-orch-1",
      parentBotId: "orch-lead",
      childBotId: "spec-writer",
      childBotName: "Writer Specialist",
      childRunId: "run-child-2",
      batchId: "batch-1",
      pattern: "fanout-synthesis",
      verb: "delegate_to_bot",
      model: "qwen3:4b",
      tierProfile: "local",
      status: "budget-stopped",
      costUsd: 0.1,
      budgetCapUsd: 0.1,
      tokensUsed: 4100,
      toolCount: 5,
      parentPosture: "auto",
      childPosture: "explicit",
      receiptVerified: false,
      receiptStatus: "unsigned",
      brief: "Draft executive brief",
      summary: "Stopped cleanly when carved-out $0.10 budget was exhausted.",
      startedAt: now - 3900,
      completedAt: now - 500,
    });

    const runDelegations = listRunDelegations(db, "run-orch-1");
    expect(runDelegations.legs).toHaveLength(2);
    expect(runDelegations.totalCostUsd).toBeCloseTo(0.12, 4);
    expect(runDelegations.verifiedCount).toBe(1);

    const batches = listBotDelegationBatches(db, "orch-lead", 5);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.legs).toHaveLength(2);

    const app = new Elysia()
      .use(autonomicsRouter(db, gw))
      .use(runDelegationsRouter(db));

    const delRes = await app.handle(new Request("http://localhost/api/runs/run-orch-1/delegations"));
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as { parentRunId: string; legs: unknown[]; verifiedCount: number };
    expect(delJson.parentRunId).toBe("run-orch-1");
    expect(delJson.legs).toHaveLength(2);
    expect(delJson.verifiedCount).toBe(1);

    const homeRes = await app.handle(new Request("http://localhost/api/autonomics/orch-lead/home-chat"));
    expect(homeRes.status).toBe(200);
    const homeJson = (await homeRes.json()) as { delegationBatches: Array<{ batchId: string; legs: unknown[] }> };
    expect(homeJson.delegationBatches).toHaveLength(1);
    expect(homeJson.delegationBatches[0]?.legs).toHaveLength(2);
    db.close();
  });

  it("exposes chat parity tools (list_fleet_bots, get_bot_team, update_bot_team) with approval gating", async () => {
    const db = openDatabase(":memory:");
    const gw = makeFakeGateway();
    await seedFleetBots(db, gw);

    const mutated: string[] = [];
    const tools = makeFleetTeamChatTools({
      db,
      onMutated: (ev) => mutated.push(`${ev.action}:${ev.id}`),
    });

    const listTool = tools.find((t) => t.definition.name === "list_fleet_bots");
    const getTool = tools.find((t) => t.definition.name === "get_bot_team");
    const updateTool = tools.find((t) => t.definition.name === "update_bot_team");

    expect(listTool).toBeDefined();
    expect(getTool).toBeDefined();
    expect(updateTool).toBeDefined();
    expect(updateTool?.definition.requiresApproval).toBe(true);
    expect(updateTool?.definition.riskLevel).toBe("high");

    const listOut = JSON.parse(String(await Effect.runPromise(listTool!.handler({})))) as { bots: Array<{ id: string }> };
    expect(listOut.bots.length).toBeGreaterThanOrEqual(4);

    const badOut = String(
      await Effect.runPromise(
        updateTool!.handler({
          botId: "readonly-lead",
          role: "orchestrator",
          pattern: "router",
          peersJson: JSON.stringify([
            { peerBotId: "spec-writer", allowedVerbs: ["delegate_to_bot"], toolPosture: "auto" },
          ]),
        }),
      ),
    );
    expect(badOut).toContain("posture-escalation-rejected");
    expect(mutated).toHaveLength(0);

    const okOut = JSON.parse(
      String(
        await Effect.runPromise(
          updateTool!.handler({
            botId: "orch-lead",
            role: "orchestrator",
            pattern: "maker-checker",
            maxParallelLegs: 2,
            peersJson: JSON.stringify([
              { peerBotId: "spec-research", allowedVerbs: ["ask_bot"], maxCostUsd: 0.1, toolPosture: "read-only" },
            ]),
          }),
        ),
      ),
    ) as { ok: boolean; role: string; teamConfig: { pattern: string } };
    expect(okOut.ok).toBe(true);
    expect(okOut.role).toBe("orchestrator");
    expect(okOut.teamConfig.pattern).toBe("maker-checker");
    expect(mutated).toEqual(["update:orch-lead"]);

    const getOut = JSON.parse(
      String(await Effect.runPromise(getTool!.handler({ botId: "orch-lead" }))),
    ) as {
      role: string;
      teamConfig: { pattern: string };
    };
    expect(getOut.role).toBe("orchestrator");
    expect(getOut.teamConfig.pattern).toBe("maker-checker");
    db.close();
  });
});
