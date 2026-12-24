// Run: bun run repo test apps/cortex/server/tests/fleet-peer-executor-ingest.test.ts
import { afterEach, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import type { DelegationBrief, FleetDelegationLegInput, FleetPeerContract } from "@reactive-agents/runtime";
import { Elysia } from "elysia";
import { autonomicsRouter } from "../api/autonomics.js";
import { updateBotTeam } from "../services/fleet-team.js";
import { openDatabase } from "../db/schema.js";
import { createAutonomic, type AutonomicsGateway } from "../services/autonomics.js";
import { createLivePeerBotExecutor } from "../services/fleet-peer-executor.js";
import type { buildCortexAgent } from "../services/build-cortex-agent.js";
import type { RunEventSink } from "../services/structured-output-event.js";
import type { CortexIngestMessage } from "../types.js";

const gateway: AutonomicsGateway = {
  listProcesses: () => [],
  startProcess: () => {},
  stopProcess: () => {},
  agentRemoved: () => {},
  triggerNow: async (agentId) => ({ runId: `run-${agentId}`, agentId }),
};

const brief: DelegationBrief = {
  schemaVersion: "c5-delegation-brief.v1",
  delegationId: "leg-1",
  parentTaskId: "parent-run",
  childName: "peer-a",
  objective: "do the thing",
  budget: { maxCostUsd: 0.1 },
  policy: { access: "read-only" },
  depth: 1,
  maxDepth: 2,
};
const leg: FleetDelegationLegInput = {
  delegationId: "leg-1",
  peerBotId: "peer-a",
  verb: "delegate_to_bot",
  objective: "do the thing",
};

const contract: FleetPeerContract = { peerBotId: "peer-a", allowedVerbs: ["delegate_to_bot"] };

type FakeAgent = Awaited<ReturnType<typeof buildCortexAgent>>;

/** A scripted agent: `subscribe` registers listeners, `run` publishes one event then settles. */
function makeFakeAgent(log: { subscribed: number; runOpts: unknown[]; disposed: number; unsubscribed: number }): FakeAgent {
  const listeners: Array<(event: unknown) => void> = [];
  const agent = {
    agentId: "peer-a",
    subscribe: async (cb: (event: unknown) => void) => {
      log.subscribed += 1;
      listeners.push(cb);
      return () => {
        log.unsubscribed += 1;
      };
    },
    run: async (_prompt: string, opts?: { taskId?: string }) => {
      log.runOpts.push(opts);
      for (const cb of listeners) cb({ _tag: "AgentStarted", taskId: opts?.taskId, agentId: "peer-a" });
      return { success: true, output: "done", metadata: { duration: 5, tokensUsed: 10, cost: 0.001, stepsCount: 1 } };
    },
    dispose: async () => {
      log.disposed += 1;
    },
  };
  return agent as unknown as FakeAgent;
}

describe("createLivePeerBotExecutor ingest wiring", () => {
  const dbs: Array<ReturnType<typeof openDatabase>> = [];
  afterEach(() => {
    for (const db of dbs.splice(0)) db.close();
  });

  async function seed() {
    const db = openDatabase(":memory:");
    dbs.push(db);
    await createAutonomic(db, gateway, { id: "peer-a", name: "Peer A", provider: "test", model: "test-model", toolPosture: "read-only" });
    return db;
  }

  it("forwards the child run's events to ingest under the leg's child run id", async () => {
    const db = await seed();
    const stored: Array<{ agentId: string; runId: string; msg: CortexIngestMessage }> = [];
    const ingest: RunEventSink = {
      handleEvent: (agentId, runId, msg) =>
        Effect.sync(() => {
          stored.push({ agentId, runId, msg });
        }),
    };
    const log = { subscribed: 0, runOpts: [] as unknown[], disposed: 0, unsubscribed: 0 };
    const exec = createLivePeerBotExecutor(db, ingest, undefined, { buildAgent: async () => makeFakeAgent(log) });

    const outcome = await Effect.runPromise(exec(brief, leg, contract));

    const childRunId = outcome.report.childRunId;
    expect(typeof childRunId).toBe("string");
    expect(log.subscribed).toBe(1);
    // The peer's resolved posture (seeded `read-only`) rides the run so `run-started` records it.
    expect(log.runOpts).toEqual([{ taskId: childRunId, toolPosture: "read-only" }]);
    // The event rides ingest under the child run id (the agent id is the live key, never a label).
    const events = stored.filter((s) => s.msg.event._tag === "AgentStarted");
    expect(events.length).toBe(1);
    expect(events[0]!.runId).toBe(childRunId);
    expect(events[0]!.agentId).toBe("peer-a");
    expect(log.unsubscribed).toBe(1);
    expect(log.disposed).toBe(1);
  });

  it("POST /api/autonomics/:id/delegate-plan hands its ingest sink to the live peer run, so child run events are recorded", async () => {
    const db = await seed();
    await createAutonomic(db, gateway, { id: "orch-1", name: "Orchestrator", provider: "test", model: "test-model", toolPosture: "explicit" });
    updateBotTeam(db, "orch-1", {
      role: "orchestrator",
      teamConfig: {
        pattern: "router",
        peers: [{ peerBotId: "peer-a", allowedVerbs: ["delegate_to_bot"], toolPosture: "read-only" }],
      },
    });
    const stored: Array<{ runId: string; tag: string }> = [];
    const ingest: RunEventSink = {
      handleEvent: (_agentId, runId, msg) =>
        Effect.sync(() => {
          stored.push({ runId, tag: msg.event._tag });
        }),
    };
    const app = new Elysia().use(autonomicsRouter(db, gateway, { db }, undefined, { ingest }));
    const res = await app.handle(
      new Request("http://localhost/api/autonomics/orch-1/delegate-plan", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ task: "say hi" }),
      }),
    );
    const body = (await res.json()) as { legs?: Array<{ childRunId?: string | null }> };
    const childRunId = body.legs?.[0]?.childRunId;
    expect(typeof childRunId).toBe("string");
    // Events are stored under the child run's id; without the router passing `ingest` there are none.
    await new Promise((r) => setTimeout(r, 50));
    expect(stored.some((s) => s.runId === childRunId)).toBe(true);
  });

  it("subscribes to nothing when no ingest sink is given", async () => {
    const db = await seed();
    const log = { subscribed: 0, runOpts: [] as unknown[], disposed: 0, unsubscribed: 0 };
    const exec = createLivePeerBotExecutor(db, undefined, undefined, { buildAgent: async () => makeFakeAgent(log) });
    await Effect.runPromise(exec(brief, leg, contract));
    expect(log.subscribed).toBe(0);
    expect(log.disposed).toBe(1);
  });
});
