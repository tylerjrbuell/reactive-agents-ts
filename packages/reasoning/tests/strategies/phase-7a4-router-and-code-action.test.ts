// Run: bun test packages/reasoning/tests/strategies/phase-7a4-router-and-code-action.test.ts --timeout 20000
//
// Phase 7A.4 regression pins:
// 1. Strategy-router parity: nominateAdaptiveStrategy (in kernel/policy/
//    strategy-nomination.ts) backs adaptive.ts's heuristicClassify with
//    compileHarnessPlan as the single policy compiler home.
// 2. code-action Worker tool calls flow through executeToolAndObserve, so
//    ToolPolicyGate deny blocks execution and allowed calls emit audited
//    ToolCallStarted / ToolCallCompleted events with decoded results.
import { describe, it, expect } from "bun:test";
import { Effect, Layer } from "effect";
import { EventBus, EventBusLive } from "@reactive-agents/core";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import {
  ToolService,
  ToolServiceLive,
  makeToolPolicyGateLayer,
  type ToolDefinition,
} from "@reactive-agents/tools";
import { classifyTask } from "../../src/kernel/capabilities/comprehend/task-classification.js";
import { compileHarnessPlan } from "../../src/kernel/policy/harness-plan.js";
import {
  nominateAdaptiveStrategy,
  nominatePlanStrategy,
} from "../../src/kernel/policy/strategy-nomination.js";
import {
  PLAN_TO_REGISTRY,
  selectStrategyName,
} from "../../src/services/strategy-selection.js";
import { heuristicClassify } from "../../src/strategies/adaptive.js";
import { executeCodeAction } from "../../src/strategies/code-action.js";
import { defaultReasoningConfig } from "../../src/types/config.js";
import {
  provideTestEnvelope,
  buildRunEnvelope,
} from "../../src/kernel/envelope/run-envelope.js";

const oneIterationConfig = {
  ...defaultReasoningConfig,
  strategies: {
    ...defaultReasoningConfig.strategies,
    reactive: {
      ...defaultReasoningConfig.strategies.reactive,
      maxIterations: 1,
    },
  },
};

const ECHO_SCHEMA = {
  name: "echo",
  description: "Echo a message",
  parameters: [{ name: "text", type: "string", description: "text", required: true }],
};

interface RecordedToolEvent {
  readonly _tag: string;
  readonly toolName?: string;
  readonly callId?: string;
  readonly success?: boolean;
}

describe("Phase 7A.4 — single HarnessPlan strategy router parity", () => {
  it("local tier nominates reactive (honest default) while exposing compiled HarnessPlan", () => {
    const task = "Compare three architectures for a distributed cache and explain trade-offs";
    const classification = classifyTask(task);
    const nominated = nominateAdaptiveStrategy({
      taskDescription: task,
      taskClassification: classification,
      availableTools: ["search"],
      contextProfile: { tier: "local" },
    });
    const compiled = compileHarnessPlan({
      capability: { tier: "local" },
      horizon: classification.horizon.horizon,
      classification,
    });
    expect(nominated.strategy).toBe("reactive");
    expect(nominated.source).toBe("local-tier");
    expect(nominated.plan.strategy).toBe(compiled.strategy);
  });

  it("trivial high-confidence task agrees with compileHarnessPlan direct → reactive", () => {
    const task = "What is 2 + 2?";
    const classification = classifyTask(task);
    const nominated = nominateAdaptiveStrategy({
      taskDescription: task,
      taskClassification: classification,
      availableTools: [],
      contextProfile: { tier: "mid" },
    });
    const planStrategy = nominatePlanStrategy({
      taskDescription: task,
      taskClassification: classification,
      contextProfile: { tier: "mid" },
    });
    expect(nominated.plan.strategy).toBe(planStrategy);
    expect(nominated.strategy).toBe("reactive");
    expect(
      selectStrategyName(
        {
          adaptiveHarness: true,
          taskDescription: task,
          taskClassification: classification,
          contextProfile: { tier: "mid" },
        },
        { adaptive: { enabled: false }, defaultStrategy: "reactive" },
      ),
    ).toBe(PLAN_TO_REGISTRY[planStrategy]);
  });

  it("moderate short task with tools agrees with compileHarnessPlan reactive", () => {
    const task = "Check the status of the API endpoint";
    const classification = classifyTask(task);
    const nominated = nominateAdaptiveStrategy({
      taskDescription: task,
      taskClassification: classification,
      availableTools: ["http-get"],
      contextProfile: { tier: "frontier" },
    });
    expect(nominated.strategy).toBe("reactive");
    expect(nominated.plan.strategy).toBe(
      compileHarnessPlan({
        capability: { tier: "frontier" },
        horizon: classification.horizon.horizon,
        classification,
      }).strategy,
    );
  });

  it("plan/numbered multi-step task agrees with heuristicClassify → plan-execute-reflect", () => {
    const task = "Run this checklist:\n1. Check worker logs\n2. Restart failed job\n3. Confirm queue health";
    const classification = classifyTask(task);
    const nominated = nominateAdaptiveStrategy({
      taskDescription: task,
      taskClassification: classification,
      availableTools: ["shell-execute"],
      contextProfile: { tier: "mid" },
    });
    expect(nominated.strategy).toBe("plan-execute");
    const legacy = heuristicClassify(
      {
        taskDescription: task,
        taskType: "complex",
        memoryContext: "",
        availableTools: ["shell-execute"],
        config: defaultReasoningConfig,
        contextProfile: { tier: "mid" },
      },
      classification,
    );
    expect(legacy).toBe("plan-execute-reflect");
  });

  it("heuristicClassify preserves blueprint, tree-of-thought, and reflexion parity", () => {
    const cases: ReadonlyArray<{
      readonly task: string;
      readonly tools: readonly string[];
      readonly expected: string | null;
    }> = [
      {
        task: "Generate four TypeScript files containing user schema, repository module, service class, and unit tests for the account feature",
        tools: ["file-write"],
        expected: "blueprint",
      },
      {
        task: "Compare alternative caching strategies and weigh pros and cons for our API",
        tools: ["search"],
        expected: "tree-of-thought",
      },
      {
        task: "Review and refine the onboarding email draft for new enterprise customers so the tone is crisp, warm, accurate, and ready to send",
        tools: [],
        expected: "reflexion",
      },
    ];
    for (const c of cases) {
      const classification = classifyTask(c.task);
      const result = heuristicClassify(
        {
          taskDescription: c.task,
          taskType: "general",
          memoryContext: "",
          availableTools: c.tools,
          config: defaultReasoningConfig,
          contextProfile: { tier: "mid" },
        },
        classification,
      );
      expect(result).toBe(c.expected);
    }
  });
});

describe("Phase 7A.4 — code-action routes Worker calls through ToolPolicyGate & executeToolAndObserve", () => {
  const runWithPolicyGate = async (opts: {
    readonly deny: boolean;
    readonly code: string;
  }) => {
    let executedCount = 0;
    const events: RecordedToolEvent[] = [];

    const echoDef: ToolDefinition = {
      name: "echo",
      description: "Echo a message",
      parameters: [
        { name: "text", type: "string", description: "text", required: true },
      ],
      riskLevel: "low",
      timeoutMs: 5000,
      requiresApproval: false,
      source: "function",
    };

    const policyLayer = makeToolPolicyGateLayer({
      rules: opts.deny
        ? { echo: { action: "deny", reason: "blocked by policy gate" } }
        : { echo: { action: "allow" } },
      defaultAction: "deny",
    });

    const toolsLayer = ToolServiceLive.pipe(
      Layer.provideMerge(policyLayer),
    );

    const sharedLayer = toolsLayer.pipe(Layer.provideMerge(EventBusLive));

    const program = Effect.gen(function* () {
      const bus = yield* EventBus;
      const unsubscribe = yield* bus.subscribe((event) => {
        if (
          event._tag === "ToolCallStarted" ||
          event._tag === "ToolCallCompleted"
        ) {
          events.push(event as RecordedToolEvent);
        }
        return Effect.void;
      });

      const toolSvc = yield* ToolService;
      yield* toolSvc.register(echoDef, (args) =>
        Effect.sync(() => {
          executedCount += 1;
          return { echoed: args.text };
        }),
      );

      const res = yield* executeCodeAction({
        taskDescription: "call echo",
        taskType: "simple",
        memoryContext: "",
        availableTools: ["echo"],
        availableToolSchemas: [ECHO_SCHEMA],
        config: oneIterationConfig,
      }).pipe(
        Effect.provide(TestLLMServiceLayer([{ text: opts.code }])),
      );

      unsubscribe();
      return res;
    }).pipe(
      Effect.provide(sharedLayer),
    );

    const result = await Effect.runPromise(
      provideTestEnvelope(program, buildRunEnvelope({})),
    );
    return { result, executedCount, events };
  };

  it("blocks a ToolPolicyGate-denied tool and emits ToolCallStarted/Completed(success=false)", async () => {
    const code =
      "```typescript\n(async () => { return await echo({ text: 'secret' }); })()\n```";
    const { result, executedCount, events } = await runWithPolicyGate({
      deny: true,
      code,
    });
    expect(executedCount).toBe(0);
    expect(result.status).toBe("failed");
    expect(String(result.error)).toContain("blocked by policy gate");
    const started = events.find((e) => e._tag === "ToolCallStarted");
    const completed = events.find((e) => e._tag === "ToolCallCompleted");
    expect(started?.toolName).toBe("echo");
    expect(completed?.toolName).toBe("echo");
    expect(completed?.callId).toBe(started?.callId);
    expect(completed?.success).toBe(false);
  }, 20000);

  it("allows a ToolPolicyGate-approved tool, returns decoded value, and emits ToolCallStarted/Completed(success=true)", async () => {
    const code =
      "```typescript\n(async () => { const r = await echo({ text: 'hello' }); return r.echoed; })()\n```";
    const { result, executedCount, events } = await runWithPolicyGate({
      deny: false,
      code,
    });
    expect(executedCount).toBe(1);
    expect(result.status).toBe("completed");
    expect(String(result.output)).toContain("hello");
    const started = events.find((e) => e._tag === "ToolCallStarted");
    const completed = events.find((e) => e._tag === "ToolCallCompleted");
    expect(started?.toolName).toBe("echo");
    expect(completed?.toolName).toBe("echo");
    expect(completed?.callId).toBe(started?.callId);
    expect(completed?.success).toBe(true);
  }, 20000);
});
