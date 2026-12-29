// Run: bun run repo test packages/runtime/tests/subagent-continuation-trace.test.ts
import { describe, expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import {
  AgentId,
  EventBus,
  EventBusLive,
  rootContext,
  type AgentEvent,
  type Task,
} from "@reactive-agents/core";
import { bindRun, withRunScope } from "@reactive-agents/core/internal/run-scope";
import * as toolsMod from "@reactive-agents/tools";
import type { SubAgentResult } from "@reactive-agents/tools";
import type { TestTurn } from "@reactive-agents/llm-provider";
import { toTraceEvent, type RunStartedEvent } from "@reactive-agents/trace";
import { childAgentsSlot, makeChildAgents } from "../src/child-agents.js";
import {
  buildSubAgentTask,
  type SubAgentExecutorDeps,
} from "../src/builder/build-effect/sub-agent-executor.js";
import { startBackgroundSubAgent } from "../src/builder/build-effect/background-spawn.js";
import { makeSpawnHandlers } from "../src/builder/build-effect/spawn-handlers.js";
import { publishAgentStarted } from "../src/engine/execute-agent-started.js";
import type { EbLike } from "../src/engine/runtime-context.js";
import { defaultReactiveAgentsConfig, type ExecutionContext } from "../src/types.js";

const makeDeps = (over: Partial<SubAgentExecutorDeps> = {}): SubAgentExecutorDeps => ({
  parentProvider: "test",
  parentModel: "test-model",
  defaultMaxIter: 8,
  getParentToolService: () => null,
  mcpServers: [],
  parentReasoningOptions: undefined,
  parentEnableGuardrails: undefined,
  parentEnableObservability: undefined,
  parentObservabilityOptions: undefined,
  parentContextProfile: undefined,
  parentEnableCostTracking: undefined,
  parentTestScenario: undefined,
  parentAgentId: "parent-agent",
  getParentContext: () => undefined,
  toolsMod,
  ...over,
});

describe("P-5: explicit continuation identity on AgentStarted / run-started", () => {
  it("publishAgentStarted forwards continuedFrom and isContinuation: true on AgentStarted and config.continuedFrom", async () => {
    const published: AgentEvent[] = [];
    const eb: EbLike = {
      publish: (ev) => Effect.sync(() => { published.push(ev); }),
      on: () => Effect.succeed(() => undefined),
    };
    const baseCtx: ExecutionContext = {
      taskId: "task-cont-2",
      agentId: "sub-worker-2",
      sessionId: "sess-1",
      provider: "test",
      selectedModel: "test-model",
    } as ExecutionContext;
    const baseConfig = defaultReactiveAgentsConfig("sub-worker-2", {
      agentDisplayName: "worker",
      provider: "test",
    });

    const continuationTask: Task = {
      id: "task-cont-2" as Task["id"],
      agentId: Schema.decodeSync(AgentId)("sub-worker-2"),
      type: "query",
      input: { question: "Follow-up task" },
      priority: "medium",
      status: "pending",
      metadata: {
        tags: [],
        context: {
          parentAgentId: "parent-agent",
          continuedFrom: "parent-1.worker-aaaa1111",
          isContinuation: true,
        },
      },
      createdAt: new Date(),
    };

    await Effect.runPromise(
      publishAgentStarted({
        eb,
        ctx: baseCtx,
        task: continuationTask,
        config: baseConfig,
        executionStartMs: 1_700_000_000_000,
      }),
    );

    expect(published).toHaveLength(1);
    const raw = published[0] as Extract<AgentEvent, { _tag: "AgentStarted" }> & {
      isContinuation?: boolean;
      continuedFrom?: string;
    };
    expect(raw._tag).toBe("AgentStarted");
    expect(raw.isContinuation).toBe(true);
    expect(raw.continuedFrom).toBe("parent-1.worker-aaaa1111");
    expect(raw.config?.["continuedFrom"]).toBe("parent-1.worker-aaaa1111");

    const trace = toTraceEvent(raw, 1) as RunStartedEvent;
    expect(trace.kind).toBe("run-started");
    expect(trace.isContinuation).toBe(true);
    expect(trace.continuedFrom).toBe("parent-1.worker-aaaa1111");
  });

  it("stamps continuedFrom and isContinuation: true on subagent continuations (foreground and background) and omits them on initial spawns", async () => {
    const startedEvents: Array<
      Extract<AgentEvent, { _tag: "AgentStarted" }> & {
        isContinuation?: boolean;
        continuedFrom?: string;
      }
    > = [];

    const scenario: TestTurn[] = [
      { match: "INIT_TRACE_TASK", text: "FINAL ANSWER: first pass" },
      { match: "FG_CONT_TASK", text: "FINAL ANSWER: second pass" },
      { match: "BG_CONT_TASK", text: "FINAL ANSWER: third pass", delayMs: 30 },
    ];
    const deps = makeDeps({ parentTestScenario: scenario });

    await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.on("AgentStarted", (ev) =>
          Effect.sync(() => {
            startedEvents.push(
              ev as Extract<AgentEvent, { _tag: "AgentStarted" }> & {
                isContinuation?: boolean;
                continuedFrom?: string;
              },
            );
          }),
        );

        const registry = makeChildAgents();
        const ctx = rootContext("parent-trace-p5", "parent");
        const shared = { sharedEventBus: bus };
        const handlers = makeSpawnHandlers({
          buildSubAgentTask: (t) => buildSubAgentTask(t, deps, shared),
          startBackgroundSubAgent: (t) => startBackgroundSubAgent(t, deps, shared),
        });
        const inScope = <A, E>(eff: Effect.Effect<A, E>) =>
          eff.pipe(withRunScope(ctx, bindRun(childAgentsSlot, registry)));

        const first = (yield* inScope(
          handlers.spawnHandler({ task: "INIT_TRACE_TASK gather facts", name: "researcher" }),
        )) as SubAgentResult;
        const originalId = first.childId!;
        expect(originalId).toBeTruthy();

        const fgCont = (yield* inScope(
          handlers.manageAgentsHandler({
            action: "continue",
            id: originalId,
            message: "FG_CONT_TASK refine facts",
          }),
        )) as { ok: true; id: string; continuedFrom: string };
        expect(fgCont.ok).toBe(true);

        const bgCont = (yield* inScope(
          handlers.manageAgentsHandler({
            action: "continue",
            id: originalId,
            message: "BG_CONT_TASK finalize facts",
            background: true,
          }),
        )) as { ok: true; id: string; status: string };
        expect(bgCont.ok).toBe(true);
        yield* inScope(
          handlers.manageAgentsHandler({ action: "await", id: originalId, timeoutMs: 10_000 }),
        );
        yield* registry.close();

        expect(startedEvents).toHaveLength(3);

        const [initialEv, fgEv, bgEv] = startedEvents;
        expect(initialEv!.isContinuation).toBeUndefined();
        expect(initialEv!.continuedFrom).toBeUndefined();
        expect(initialEv!.config?.["continuedFrom"]).toBeUndefined();

        const initialTrace = toTraceEvent(initialEv!, 0) as RunStartedEvent;
        expect(initialTrace.isContinuation).toBeUndefined();
        expect(initialTrace.continuedFrom).toBeUndefined();

        for (const contEv of [fgEv!, bgEv!]) {
          expect(contEv.isContinuation).toBe(true);
          expect(contEv.continuedFrom).toBe(originalId);
          expect(contEv.config?.["continuedFrom"]).toBe(originalId);

          const trace = toTraceEvent(contEv, 1) as RunStartedEvent;
          expect(trace.kind).toBe("run-started");
          expect(trace.isContinuation).toBe(true);
          expect(trace.continuedFrom).toBe(originalId);
        }
      }).pipe(Effect.provide(EventBusLive)),
    );
  }, 30_000);
});
