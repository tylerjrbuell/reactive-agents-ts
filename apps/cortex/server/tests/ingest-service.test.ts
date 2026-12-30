import { describe, it, expect } from "bun:test";
import { Effect, Layer } from "effect";
import { CortexIngestService, CortexIngestServiceLive } from "../services/ingest-service.js";
import { CortexEventBridge, CortexEventBridgeLive } from "../services/event-bridge.js";
import type { CortexLiveMessage } from "../types.js";
import { installResourceEventEmitter } from "../services/resource-events.js";
import { Database } from "bun:sqlite";
import { applySchema } from "../db/schema.js";

const makeTestDb = () => {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
};

const makeTestLayer = (db: Database) =>
  CortexIngestServiceLive(db).pipe(Layer.provide(CortexEventBridgeLive));

describe("CortexIngestService", () => {
  it("should persist an event to SQLite", async () => {
    const db = makeTestDb();

    const program = Effect.gen(function* () {
      const svc = yield* CortexIngestService;
      yield* svc.handleEvent("agent-1", "run-1", {
        v: 1,
        agentId: "agent-1",
        runId: "run-1",
        event: { _tag: "TaskCreated", taskId: "t1" },
      });
    });

    await Effect.runPromise(program.pipe(Effect.provide(makeTestLayer(db))));

    const rows = db.prepare("SELECT * FROM cortex_events WHERE run_id = 'run-1'").all();
    expect(rows).toHaveLength(1);
  });

  it("should report 0 subscribers for unknown agent", async () => {
    const db = makeTestDb();

    const program = Effect.gen(function* () {
      const svc = yield* CortexIngestService;
      const count = yield* svc.getSubscriberCount("unknown-agent");
      expect(count).toBe(0);
    });

    await Effect.runPromise(program.pipe(Effect.provide(makeTestLayer(db))));
  });

  it("updates run stats from LLMRequestCompleted", async () => {
    const db = makeTestDb();
    const program = Effect.gen(function* () {
      const svc = yield* CortexIngestService;
      yield* svc.handleEvent("a", "r-llm", {
        v: 1,
        agentId: "a",
        runId: "r-llm",
        event: {
          _tag: "LLMRequestCompleted",
          taskId: "t",
          requestId: "req",
          model: "m",
          provider: "anthropic",
          durationMs: 10,
          tokensUsed: 250,
          estimatedCost: 0.005,
        },
      });
    });
    await Effect.runPromise(program.pipe(Effect.provide(makeTestLayer(db))));
    const row = db
      .prepare("SELECT tokens_used, cost_usd FROM cortex_runs WHERE run_id = 'r-llm'")
      .get() as { tokens_used: number; cost_usd: number };
    expect(row.tokens_used).toBe(250);
    expect(row.cost_usd).toBeCloseTo(0.005);
  });

  it("updates iteration from ReasoningStepCompleted", async () => {
    const db = makeTestDb();
    const program = Effect.gen(function* () {
      const svc = yield* CortexIngestService;
      yield* svc.handleEvent("a", "r-rs", {
        v: 1,
        agentId: "a",
        runId: "r-rs",
        event: {
          _tag: "ReasoningStepCompleted",
          taskId: "t",
          strategy: "reactive",
          step: 1,
          totalSteps: 7,
        },
      });
    });
    await Effect.runPromise(program.pipe(Effect.provide(makeTestLayer(db))));
    const row = db.prepare("SELECT iteration_count FROM cortex_runs WHERE run_id = 'r-rs'").get() as {
      iteration_count: number;
    };
    expect(row.iteration_count).toBe(7);
  });

  it("marks run completed from AgentCompleted success", async () => {
    const db = makeTestDb();
    const program = Effect.gen(function* () {
      const svc = yield* CortexIngestService;
      yield* svc.handleEvent("a", "r-ac", {
        v: 1,
        agentId: "a",
        runId: "r-ac",
        event: {
          _tag: "AgentCompleted",
          taskId: "t",
          agentId: "a",
          success: true,
          totalIterations: 2,
          totalTokens: 10,
          durationMs: 100,
        },
      });
    });
    await Effect.runPromise(program.pipe(Effect.provide(makeTestLayer(db))));
    const row = db.prepare("SELECT status FROM cortex_runs WHERE run_id = 'r-ac'").get() as { status: string };
    expect(row.status).toBe("completed");
  });

  it("marks run completed when AgentCompleted omits success (only explicit false is failure)", async () => {
    const db = makeTestDb();
    const program = Effect.gen(function* () {
      const svc = yield* CortexIngestService;
      yield* svc.handleEvent("a", "r-ac-no-success", {
        v: 1,
        agentId: "a",
        runId: "r-ac-no-success",
        event: {
          _tag: "AgentCompleted",
          taskId: "t",
          agentId: "a",
          success: true,
          totalIterations: 1,
          totalTokens: 8,
          durationMs: 40,
        } as { _tag: "AgentCompleted"; taskId: string; agentId: string; success: boolean; totalIterations: number; totalTokens: number; durationMs: number },
      });
    });
    await Effect.runPromise(program.pipe(Effect.provide(makeTestLayer(db))));
    const row = db
      .prepare("SELECT status FROM cortex_runs WHERE run_id = 'r-ac-no-success'")
      .get() as { status: string };
    expect(row.status).toBe("completed");
  });

  it("marks run failed from AgentCompleted with success false", async () => {
    const db = makeTestDb();
    const program = Effect.gen(function* () {
      const svc = yield* CortexIngestService;
      yield* svc.handleEvent("a", "r-ac-fail", {
        v: 1,
        agentId: "a",
        runId: "r-ac-fail",
        event: {
          _tag: "AgentCompleted",
          taskId: "t",
          agentId: "a",
          success: false,
          totalIterations: 1,
          totalTokens: 0,
          durationMs: 10,
        },
      });
    });
    await Effect.runPromise(program.pipe(Effect.provide(makeTestLayer(db))));
    const row = db.prepare("SELECT status FROM cortex_runs WHERE run_id = 'r-ac-fail'").get() as { status: string };
    expect(row.status).toBe("failed");
  });

  it("marks run failed from TaskFailed", async () => {
    const db = makeTestDb();
    const program = Effect.gen(function* () {
      const svc = yield* CortexIngestService;
      yield* svc.handleEvent("a", "r-tf", {
        v: 1,
        agentId: "a",
        runId: "r-tf",
        event: {
          _tag: "TaskFailed",
          taskId: "t",
          error: "boom",
        },
      });
    });
    await Effect.runPromise(program.pipe(Effect.provide(makeTestLayer(db))));
    const row = db.prepare("SELECT status FROM cortex_runs WHERE run_id = 'r-tf'").get() as { status: string };
    expect(row.status).toBe("failed");
  });

  it("the desk Stop (AgentStopped, then a failed AgentCompleted) and Terminate leave the run stopped, not failed (B3)", async () => {
    const db = makeTestDb();
    const send = (runId: string, event: Record<string, unknown>) =>
      Effect.gen(function* () {
        const svc = yield* CortexIngestService;
        yield* svc.handleEvent("a", runId, { v: 1, agentId: "a", runId, event: event as never });
      });
    const program = Effect.gen(function* () {
      yield* send("r-stop", { _tag: "AgentStopped", agentId: "a", taskId: "t", reason: "stop() requested" });
      yield* send("r-stop", { _tag: "AgentCompleted", taskId: "t", agentId: "a", success: false, error: "Agent halted by kill switch" });
      yield* send("r-term", { _tag: "AgentTerminated", agentId: "a", taskId: "t", reason: "terminate() requested" });
      yield* send("r-term", { _tag: "TaskFailed", taskId: "t", error: "aborted" });
    });
    await Effect.runPromise(program.pipe(Effect.provide(makeTestLayer(db))));
    const status = (id: string) => (db.prepare("SELECT status FROM cortex_runs WHERE run_id = ?").get(id) as { status: string }).status;
    expect(status("r-stop")).toBe("stopped");
    expect(status("r-term")).toBe("stopped");
  });

  it("stores debrief JSON from DebriefCompleted", async () => {
    const db = makeTestDb();
    const debriefPayload = {
      outcome: "success" as const,
      summary: "done",
      keyFindings: [] as const,
      errorsEncountered: [] as const,
      lessonsLearned: [] as const,
      confidence: "high" as const,
      toolsUsed: [] as const,
      metrics: { tokens: 0, duration: 0, iterations: 0, cost: 0 },
      markdown: "# Done",
    };
    const program = Effect.gen(function* () {
      const svc = yield* CortexIngestService;
      yield* svc.handleEvent("a", "r-db", {
        v: 1,
        agentId: "a",
        runId: "r-db",
        event: {
          _tag: "DebriefCompleted",
          taskId: "t",
          agentId: "a",
          debrief: debriefPayload,
        },
      });
    });
    await Effect.runPromise(program.pipe(Effect.provide(makeTestLayer(db))));
    const row = db.prepare("SELECT debrief FROM cortex_runs WHERE run_id = 'r-db'").get() as { debrief: string };
    expect(JSON.parse(row.debrief)).toEqual(debriefPayload);
  });

  it("normalizes inconsistent agentId for same run to canonical run agent", async () => {
    const db = makeTestDb();
    const program = Effect.gen(function* () {
      const svc = yield* CortexIngestService;
      // First event establishes canonical run agent id.
      yield* svc.handleEvent("cli-agent-1", "r-norm", {
        v: 1,
        agentId: "cli-agent-1",
        runId: "r-norm",
        event: {
          _tag: "AgentStarted",
          taskId: "r-norm",
          agentId: "cli-agent-1",
          provider: "test",
          model: "m",
          timestamp: Date.now(),
        },
      });
      // Follow-up event arrives with degraded agent id (= run id).
      yield* svc.handleEvent("r-norm", "r-norm", {
        v: 1,
        agentId: "r-norm",
        runId: "r-norm",
        event: {
          _tag: "ExecutionPhaseEntered",
          taskId: "r-norm",
          phase: "think",
          iteration: 1,
          timestamp: Date.now(),
        } as any,
      });
    });

    await Effect.runPromise(program.pipe(Effect.provide(makeTestLayer(db))));
    const rows = db
      .prepare("SELECT DISTINCT agent_id FROM cortex_events WHERE run_id = 'r-norm'")
      .all() as Array<{ agent_id: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.agent_id).toBe("cli-agent-1");
  });

  it("an ApprovalRequested on the bus tells the open UI to refresh its approvals", async () => {
    const changes: string[] = [];
    installResourceEventEmitter((resource, action, id) => void changes.push(`${resource}:${action}:${id}`));
    try {
      const program = Effect.flatMap(CortexIngestService, (svc) =>
        svc.handleEvent("a", "r-ask", {
          v: 1,
          agentId: "a",
          runId: "r-ask",
          event: { _tag: "ApprovalRequested", taskId: "r-ask", runId: "r-ask", gateId: "g", toolName: "file-write", args: {}, subAgent: "kid" } as never,
        }),
      );
      await Effect.runPromise(program.pipe(Effect.provide(makeTestLayer(makeTestDb()))));
    } finally {
      installResourceEventEmitter(null);
    }
    expect(changes).toContain("approvals:ApprovalRequested:r-ask");
  });

  it("ignores known internal pseudo-runs", async () => {
    const db = makeTestDb();
    const program = Effect.gen(function* () {
      const svc = yield* CortexIngestService;
      yield* svc.handleEvent("structured-output", "structured-output", {
        v: 1,
        agentId: "structured-output",
        runId: "structured-output",
        event: {
          _tag: "ReasoningStepCompleted",
          taskId: "structured-output",
          strategy: "reactive",
          step: 1,
          totalSteps: 1,
        },
      });
    });
    await Effect.runPromise(program.pipe(Effect.provide(makeTestLayer(db))));
    const rows = db.prepare("SELECT * FROM cortex_runs WHERE run_id = 'structured-output'").all();
    expect(rows).toHaveLength(0);
  });

  it("propagates structured policy-refusal metadata onto WS AgentCompleted and TaskFailed from prior run events", async () => {
    const db = makeTestDb();
    const received: CortexLiveMessage[] = [];
    const bridgeLayer = CortexEventBridgeLive;
    const ingestLayer = CortexIngestServiceLive(db).pipe(Layer.provide(bridgeLayer));
    const fullLayer = Layer.merge(bridgeLayer, ingestLayer);

    const program = Effect.gen(function* () {
      const bridge = yield* CortexEventBridge;
      const svc = yield* CortexIngestService;
      const fakeWs = {
        send: (data: string) => {
          received.push(JSON.parse(data) as CortexLiveMessage);
        },
      } as unknown as import("bun").ServerWebSocket<unknown>;
      yield* bridge.subscribe("a", fakeWs);
      try {
        // Case 1: Prior ToolCallCompleted with read-only tool posture denial enriches failed AgentCompleted
        yield* svc.handleEvent("a", "r-posture", {
          v: 1,
          agentId: "a",
          runId: "r-posture",
          event: {
            _tag: "ToolCallCompleted",
            taskId: "r-posture",
            toolName: "shell-execute",
            callId: "c1",
            durationMs: 2,
            success: false,
            error: "Denied by read-only tool posture: shell-execute is blocked",
          } as never,
        });
        yield* svc.handleEvent("a", "r-posture", {
          v: 1,
          agentId: "a",
          runId: "r-posture",
          event: {
            _tag: "AgentCompleted",
            taskId: "r-posture",
            agentId: "a",
            success: false,
            totalIterations: 1,
            totalTokens: 10,
            durationMs: 20,
          },
        });

        // Case 2: Prior RunReceiptRecorded with policyRefused enriches TaskFailed
        yield* svc.handleEvent("a", "r-receipt-refused", {
          v: 1,
          agentId: "a",
          runId: "r-receipt-refused",
          event: {
            _tag: "RunReceiptRecorded",
            taskId: "r-receipt-refused",
            receipt: {
              verdict: "failed",
              confidence: "high",
              computedAt: Date.now(),
              modelId: "m",
              policyRefused: true,
              policyRefusalReason: "read-only tool posture",
            },
          } as never,
        });
        yield* svc.handleEvent("a", "r-receipt-refused", {
          v: 1,
          agentId: "a",
          runId: "r-receipt-refused",
          event: {
            _tag: "TaskFailed",
            taskId: "r-receipt-refused",
            error: "Run aborted",
          },
        });

        // Case 3: Ordinary crash does NOT receive policyRefused metadata
        yield* svc.handleEvent("a", "r-crash", {
          v: 1,
          agentId: "a",
          runId: "r-crash",
          event: {
            _tag: "AgentCompleted",
            taskId: "r-crash",
            agentId: "a",
            success: false,
            error: "400 Your credit balance is too low",
            totalIterations: 1,
            totalTokens: 0,
            durationMs: 5,
          },
        });

        // Case 4: Successful AgentCompleted after a refused tool call is NOT marked policyRefused
        yield* svc.handleEvent("a", "r-recovered", {
          v: 1,
          agentId: "a",
          runId: "r-recovered",
          event: {
            _tag: "ToolCallCompleted",
            taskId: "r-recovered",
            toolName: "shell-execute",
            callId: "c2",
            durationMs: 2,
            success: false,
            failureKind: "refused",
            error: "Denied by read-only tool posture",
          } as never,
        });
        yield* svc.handleEvent("a", "r-recovered", {
          v: 1,
          agentId: "a",
          runId: "r-recovered",
          event: {
            _tag: "AgentCompleted",
            taskId: "r-recovered",
            agentId: "a",
            success: true,
            totalIterations: 2,
            totalTokens: 20,
            durationMs: 30,
          },
        });
      } finally {
        yield* bridge.unsubscribe("a", fakeWs);
      }
    });

    await Effect.runPromise(program.pipe(Effect.provide(fullLayer)));

    const postureDone = received.find((m) => m.runId === "r-posture" && m.type === "AgentCompleted");
    expect(postureDone?.payload["policyRefused"]).toBe(true);
    expect(postureDone?.payload["failureKind"]).toBe("refused");
    expect(postureDone?.payload["terminatedBy"]).toBe("policy-refused");

    const receiptFailed = received.find((m) => m.runId === "r-receipt-refused" && m.type === "TaskFailed");
    expect(receiptFailed?.payload["policyRefused"]).toBe(true);
    expect(receiptFailed?.payload["failureKind"]).toBe("refused");
    expect(receiptFailed?.payload["terminatedBy"]).toBe("policy-refused");

    const crashDone = received.find((m) => m.runId === "r-crash" && m.type === "AgentCompleted");
    expect(crashDone?.payload["policyRefused"]).toBeUndefined();
    expect(crashDone?.payload["failureKind"]).toBeUndefined();

    const recoveredDone = received.find((m) => m.runId === "r-recovered" && m.type === "AgentCompleted");
    expect(recoveredDone?.payload["policyRefused"]).toBeUndefined();
    expect(recoveredDone?.payload["failureKind"]).toBeUndefined();
  });
});
