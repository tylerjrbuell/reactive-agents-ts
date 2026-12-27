// Run: bun run repo test packages/runtime/tests/wave1-allowlist-humangate-durable-fork.test.ts
import { describe, it, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber, Layer } from "effect";
import { EventBus, EventBusLive, type ApprovalRequestedEvent } from "@reactive-agents/core";
import { LLMService, TestLLMService, type TestTurn } from "@reactive-agents/llm-provider";
import { ToolService, type ToolDefinition } from "@reactive-agents/tools";
import { ReactiveAgents } from "../src/builder.js";
import { defaultReactiveAgentsConfig } from "../src/types.js";
import { mergeBehavioralContractIntoConfig } from "../src/engine/phases/agent-loop/behavioral-contract-bridge.js";
import { prepareReasoningToolSchemas } from "../src/engine/phases/agent-loop/setup/tool-schemas.js";
import { buildToolsLayer } from "../src/runtime-tools-layer.js";
import { HumanGate, HumanGateLive } from "../src/engine/human-gate.js";
import { makeInMemoryRunStore } from "../src/services/in-memory-run-store.js";

describe("Issue #621 — empty allow-list intersection fails closed in runtime", () => {
  it("disjoint config and contract allow-lists produce empty exposed and visible schemas", async () => {
    const merged = mergeBehavioralContractIntoConfig(
      { ...defaultReactiveAgentsConfig("a"), allowedTools: ["alpha"] },
      { allowedTools: ["beta"] },
    );
    expect(merged.allowedTools).toEqual([]);

    const schemas = [
      { name: "alpha", description: "alpha", parameters: [] },
      { name: "beta", description: "beta", parameters: [] },
      { name: "gamma", description: "gamma", parameters: [] },
    ];
    const prepared = await Effect.runPromise(
      prepareReasoningToolSchemas({
        config: merged,
        task: { input: "do work" } as never,
        availableToolSchemas: schemas,
        availableToolNames: schemas.map((s) => s.name),
        effectiveAllowedTools: merged.allowedTools ?? [],
        effectiveFocusedTools: [],
        effectiveRequiredTools: undefined,
        classifiedRelevantTools: undefined,
        resolvedCalibration: undefined,
        obs: null,
        isNormal: false,
      }),
    );
    expect(prepared.availableToolSchemas).toEqual([]);
    expect(prepared.exposedToolSchemas).toEqual([]);
  }, 15000);

  it("buildToolsLayer with explicit empty allowedTools blocks non-meta tools", async () => {
    const layer = buildToolsLayer(
      { enableTools: true, allowedTools: [] },
      EventBusLive,
    );
    expect(layer).not.toBeNull();
    const err = await Effect.gen(function* () {
      const ts = yield* ToolService;
      return yield* ts.execute({
        toolName: "file-read",
        arguments: { path: "README.md" },
        agentId: "a",
        sessionId: "s",
      });
    }).pipe(Effect.provide(layer!), Effect.flip, Effect.runPromise);
    expect(err._tag).toBe("ToolNotFoundError");
  }, 15000);

  it("full agent run with disjoint config + behavioral-contract allow-lists executes neither tool", async () => {
    const called: string[] = [];
    const mkTool = (name: string) => ({
      definition: {
        name,
        description: name,
        parameters: [],
        riskLevel: "low" as const,
        timeoutMs: 5_000,
        requiresApproval: false,
        source: "function" as const,
      } satisfies ToolDefinition,
      handler: () =>
        Effect.sync(() => {
          called.push(name);
          return `ran:${name}`;
        }),
    });

    const agent = await ReactiveAgents.create()
      .withName("disjoint-allowlist-621")
      .withProvider("test")
      .withTestScenario([
        { toolCall: { name: "alpha", args: {} } },
        { toolCall: { name: "beta", args: {} } },
        { text: "FINAL ANSWER: blocked" },
      ])
      .withTools({ tools: [mkTool("alpha"), mkTool("beta")], allowedTools: ["alpha"] })
      .withBehavioralContracts({ allowedTools: ["beta"] })
      .withReasoning({ maxIterations: 4 })
      .build();

    try {
      await agent.run("try calling alpha and beta");
      expect(called).toEqual([]);
    } finally {
      await agent.dispose();
    }
  }, 20000);
});

describe("Issue #632 — HumanGate.ask publishes ApprovalRequested on EventBus", () => {
  it("emits ApprovalRequested on EventBus as soon as a live approval wait begins", async () => {
    const seen: ApprovalRequestedEvent[] = [];
    const layer = Layer.mergeAll(EventBusLive, HumanGateLive);

    await Effect.gen(function* () {
      const bus = yield* EventBus;
      const gate = yield* HumanGate;
      yield* bus.on("ApprovalRequested", (ev) =>
        Effect.sync(() => {
          seen.push(ev);
        }),
      );

      const waiter = yield* Effect.fork(
        gate.ask({
          kind: "approval",
          runId: "root-run-632",
          gateId: "gate-632",
          toolName: "file-write",
          args: { path: "out.txt" },
          subAgent: "kid-worker",
          reason: "Sub-agent write needs approval",
          requestedAt: 1_700_000_000_000,
        }),
      );

      // Give the fiber a tick to register the wait and publish on EventBus.
      yield* Effect.yieldNow();
      yield* Effect.sleep(20);

      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        _tag: "ApprovalRequested",
        runId: "root-run-632",
        taskId: "root-run-632",
        gateId: "gate-632",
        toolName: "file-write",
        subAgent: "kid-worker",
      });

      yield* gate.answer("root-run-632", { kind: "approval", approve: false, gateId: "gate-632", reason: "done" });
      yield* Fiber.join(waiter);
    }).pipe(Effect.provide(layer), Effect.runPromise);
  }, 15000);
});

describe("Issue #646 — durable fork/resume preserves userId, orgId, modelOverride, extraIterations", () => {
  const mkRiskyTool = (ran: string[]) => ({
    definition: {
      name: "risky-tool",
      description: "Mutates state, requires approval.",
      parameters: [{ name: "input", type: "string" as const, description: "Input", required: true }],
      riskLevel: "low" as const,
      timeoutMs: 5_000,
      requiresApproval: false,
      source: "function" as const,
    },
    handler: (args: Record<string, unknown>) =>
      Effect.sync(() => {
        ran.push(String(args["input"]));
        return `ran:${String(args["input"])}`;
      }),
  });

  const mkStepTool = (ran: string[]) => ({
    definition: {
      name: "step-tool",
      description: "Performs one step.",
      parameters: [{ name: "step", type: "string" as const, description: "Step", required: true }],
      riskLevel: "low" as const,
      timeoutMs: 5_000,
      requiresApproval: false,
      source: "function" as const,
    },
    handler: (args: Record<string, unknown>) =>
      Effect.sync(() => {
        ran.push(String(args["step"]));
        return `step:${String(args["step"])}`;
      }),
  });

  it("fork() inherits userId and orgId from the origin run (SQLite and in-memory)", async () => {
    for (const useMemory of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), "ra-fork-owner-646-"));
      try {
        const store = useMemory ? makeInMemoryRunStore() : undefined;
        const ran: string[] = [];
        const agent = await ReactiveAgents.create()
          .withName("fork-owner-646")
          .withProvider("test")
          .withTestScenario([
            { toolCall: { name: "step-tool", args: { step: "1" } } },
            { text: "FINAL ANSWER: done" },
          ])
          .withTools({ tools: [mkStepTool(ran)] })
          .withReasoning({ maxIterations: 4 })
          .withDurableRuns({ dir, ...(store ? { store } : {}) })
          .build();

        try {
          let originRunId: string | undefined;
          for await (const ev of agent.runStream("origin task", {
            identity: { userId: "alice", orgId: "acme" },
            onRunId: (id) => {
              originRunId = id;
            },
          })) {
            void ev;
          }
          expect(originRunId).toBeTruthy();

          const forked = await agent.fork(originRunId!, { at: 1 });
          expect(forked.runId).toBeTruthy();

          const rows = await agent.listRuns();
          const originRow = rows.find((r) => r.runId === originRunId);
          expect(originRow?.userId).toBe("alice");
          expect(originRow?.orgId).toBe("acme");
          const forkRow = rows.find((r) => r.runId === forked.runId);
          expect(forkRow?.userId).toBe("alice");
          expect(forkRow?.orgId).toBe("acme");
          expect(forkRow?.forkedFrom).toBe(originRunId);

          const aliceRuns = await agent.listRuns({ userId: "alice" });
          expect(aliceRuns.map((r) => r.runId)).toContain(forked.runId!);
        } finally {
          await agent.dispose();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 25000);

  it("fork() persists model override across a pause and subsequent approveRun()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ra-fork-model-646-"));
    try {
      const ran: string[] = [];
      const seenModels: Array<string | undefined> = [];
      const script: TestTurn[] = [
        { toolCall: { name: "risky-tool", args: { input: "go" } } },
        { text: "FINAL ANSWER: finished" },
      ];
      const base = TestLLMService(script);
      const recordingLlm = Layer.succeed(
        LLMService,
        LLMService.of({
          ...base,
          complete: (req) => {
            seenModels.push(typeof req.model === "string" ? req.model : req.model?.model);
            return base.complete(req);
          },
          stream: (req) => {
            seenModels.push(typeof req.model === "string" ? req.model : req.model?.model);
            return base.stream(req);
          },
        }),
      );

      const agent = await ReactiveAgents.create()
        .withName("fork-model-646")
        .withProvider("test")
        .withModel("default-model")
        .withReplayLLM(recordingLlm)
        .withTools({ tools: [mkRiskyTool(ran)] })
        .withReasoning({ maxIterations: 6 })
        .withDurableRuns({ dir })
        .withApprovalPolicy({ tools: ["risky-tool"], mode: "detach" })
        .build();

      try {
        // Origin pauses at risky-tool (checkpoint has pending risky-tool)
        const origin = await agent.run("do risky work");
        expect(origin.status).toBe("awaiting-approval");

        seenModels.length = 0;
        // Fork at the open gate with a model override -> fork pauses at the gate
        const forked = await agent.fork(origin.runId!, { model: "fork-override-model" });
        expect(forked.status).toBe("awaiting-approval");
        expect(forked.runId).toBeTruthy();

        const forkRow = (await agent.listRuns()).find((r) => r.runId === forked.runId);
        expect(forkRow?.modelOverride).toBe("fork-override-model");

        // Approve the forked run -> the resumed pass after the gate must STILL use fork-override-model
        const finished = await agent.approveRun(forked.runId!);
        expect(finished.success).toBe(true);
        expect(ran).toEqual(["go"]);
        expect(seenModels.length).toBeGreaterThanOrEqual(1);
        expect(seenModels).toContain("fork-override-model");
        expect(seenModels.every((m) => m === "fork-override-model")).toBe(true);
      } finally {
        await agent.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25000);

  it("resumeRun(id, { extraIterations }) under its own id preserves extraIterations across a pause and answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ra-resume-extra-646-"));
    try {
      const ran: string[] = [];
      // Phase 1 (maxIterations = 2): runs 2 step-tool calls and stops at maxIterations (not completed).
      const agent1 = await ReactiveAgents.create()
        .withName("resume-extra-646")
        .withProvider("test")
        .withSystemPrompt("Be concise.")
        .withTestScenario([
          { toolCall: { name: "step-tool", args: { step: "1" } } },
          { toolCall: { name: "step-tool", args: { step: "2" } } },
          { toolCall: { name: "step-tool", args: { step: "3" } } },
        ])
        .withTools({ tools: [mkStepTool(ran), mkRiskyTool(ran)] })
        .withReasoning({ maxIterations: 2 })
        .withDurableRuns({ dir })
        .withApprovalPolicy({ tools: ["risky-tool"], mode: "detach" })
        .build();

      let runId: string;
      try {
        const stopped = await agent1.run("do multi-step work");
        expect(stopped.runId).toBeTruthy();
        expect(stopped.resumable).toBe(true);
        runId = stopped.runId!;
      } finally {
        await agent1.dispose();
      }

      // Phase 2: resume under its OWN id with extraIterations: 4.
      // First resumed pass triggers gated risky-tool -> pauses awaiting approval.
      // After approveRun(runId), it needs another step + final answer (iterations 3, 4, 5 — past the original cap of 2!).
      const agent2 = await ReactiveAgents.create()
        .withName("resume-extra-646")
        .withProvider("test")
        .withSystemPrompt("Be concise.")
        .withTestScenario([
          { toolCall: { name: "risky-tool", args: { input: "approved-step" } } },
          { toolCall: { name: "step-tool", args: { step: "post-approval" } } },
          { text: "FINAL ANSWER: completed with extra iterations" },
        ])
        .withTools({ tools: [mkStepTool(ran), mkRiskyTool(ran)] })
        .withReasoning({ maxIterations: 2 })
        .withDurableRuns({ dir })
        .withApprovalPolicy({ tools: ["risky-tool"], mode: "detach" })
        .build();

      try {
        const paused = await agent2.resumeRun(runId, { extraIterations: 4 });
        expect(paused.status).toBe("awaiting-approval");
        expect(paused.runId).toBe(runId);

        const completed = await agent2.approveRun(runId);
        expect(completed.success).toBe(true);
        expect(completed.output).toContain("completed with extra iterations");
        expect(ran).toContain("approved-step");
        expect(ran).toContain("post-approval");
      } finally {
        await agent2.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25000);
});
