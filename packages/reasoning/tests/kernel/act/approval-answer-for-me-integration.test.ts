import { describe, expect, it } from "bun:test";
import { Effect, Layer, Option, Ref } from "effect";
import { EventBusLive } from "@reactive-agents/core";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import {
  JudgmentService,
  makeJudgmentServiceLive,
  type JudgmentBackend,
} from "@reactive-agents/judgment";
import {
  ToolApprovalGate,
  ToolService,
  ToolServiceLive,
  evaluateAnswerForMe,
  makeToolPolicyGateLayer,
} from "@reactive-agents/tools";
import { buildRunEnvelope, RunEnvelope } from "../../../src/kernel/envelope/run-envelope.js";
import { executeToolAndObserve } from "../../../src/kernel/capabilities/act/tool-observe.js";
import { stepToEntries } from "../../../src/kernel/ledger/step-projection.js";
import type { RunLedger } from "../../../src/kernel/ledger/run-ledger.js";
import type { ResolvedApprovalPolicy } from "../../../src/kernel/capabilities/act/approval-gate.js";
import type { KernelStateLike } from "@reactive-agents/core";

const minimalState: KernelStateLike = {
  taskId: "t-afm",
  strategy: "reactive",
  kernelType: "react",
  steps: [],
  toolsUsed: new Set<string>(),
  iteration: 0,
  tokens: 0,
  cost: 0,
  status: "thinking",
  output: null,
  error: null,
  meta: {},
};

function makeFakeJudgmentLayer(
  handler: JudgmentBackend["evaluate"],
): Layer.Layer<JudgmentService> {
  const backend: JudgmentBackend = {
    name: "system1-fake",
    evaluate: handler,
    capabilities: {
      supportedKinds: ["noul", "choice", "score"],
      distributions: true,
      calibrated: true,
      images: false,
      modelCatalog: false,
    },
  };
  return makeJudgmentServiceLive(backend);
}

function makeAnswerForMePolicy(): ResolvedApprovalPolicy {
  return {
    mode: "block",
    tools: new Set<string>(),
    decide: (pending) =>
      evaluateAnswerForMe({
        toolName: pending.toolName,
        arguments: pending.args,
        resolvedEffect: pending.effect ?? "unknown",
        workspaceRoots: ["/workspace/app"],
        ...(pending.reason !== undefined ? { reason: pending.reason } : {}),
      }),
  };
}

describe("kernel executeToolAndObserve + answer-for-me integration", () => {
  it("Tier-0 safe read/write calls under answer-for-me posture never invoke System-1", async () => {
    let system1Calls = 0;
    const judgmentLayer = makeFakeJudgmentLayer(() => {
      system1Calls++;
      return Effect.succeed({
        verdict: {
          kind: "choice",
          value: "approve",
          probabilities: { approve: 0.95 },
          confidence: 0.95,
          calibrated: true,
        },
      });
    });

    const policyLayer = makeToolPolicyGateLayer({ posture: "answer-for-me" });
    const layer = Layer.mergeAll(
      ToolServiceLive.pipe(
        Layer.provide(EventBusLive),
        Layer.provideMerge(policyLayer),
      ),
      judgmentLayer,
      TestLLMServiceLayer(),
    );

    const envelope = buildRunEnvelope({ approvalPolicy: makeAnswerForMePolicy() });

    await Effect.runPromise(
      Effect.gen(function* () {
        const ts = yield* ToolService;
        yield* ts.register(
          {
            name: "safe-read",
            description: "Read-only tool",
            parameters: [],
            riskLevel: "low",
            timeoutMs: 5000,
            requiresApproval: false,
            mutatesExternalState: false,
            source: "function",
          },
          () => Effect.succeed({ data: "hello" }),
        );
        yield* ts.register(
          {
            name: "workspace-write",
            description: "Workspace write tool",
            parameters: [],
            riskLevel: "low",
            timeoutMs: 5000,
            requiresApproval: false,
            mutatesExternalState: true,
            source: "function",
          },
          () => Effect.succeed({ written: true }),
        );

        const readOut = yield* executeToolAndObserve(
          Option.some(ts),
          { toolName: "safe-read", args: {} },
          { state: minimalState, iteration: 0, callId: "c1", phase: "act", strategy: "reactive" },
          {},
        );
        expect(readOut.success).toBe(true);

        const writeOut = yield* executeToolAndObserve(
          Option.some(ts),
          { toolName: "workspace-write", args: {} },
          { state: minimalState, iteration: 1, callId: "c2", phase: "act", strategy: "reactive" },
          {},
        );
        expect(writeOut.success).toBe(true);
      }).pipe(
        Effect.provideService(RunEnvelope, envelope),
        Effect.provide(layer),
      ),
    );

    expect(system1Calls).toBe(0);
  });

  it("records approval-judged on RunLedger and avoids double-prompting ToolApprovalGate", async () => {
    let system1Calls = 0;
    let toolApprovalGateCalls = 0;
    let handlerRuns = 0;

    const judgmentLayer = makeFakeJudgmentLayer(() => {
      system1Calls++;
      return Effect.succeed({
        verdict: {
          kind: "choice",
          value: "approve",
          probabilities: { approve: 0.94 },
          confidence: 0.94,
          calibrated: true,
        },
      });
    });

    const policyLayer = makeToolPolicyGateLayer({ posture: "answer-for-me" });
    const approvalGateLayer = Layer.succeed(ToolApprovalGate, {
      authorize: () => {
        toolApprovalGateCalls++;
        return Effect.succeed({ approved: true });
      },
    });
    const layer = Layer.mergeAll(
      ToolServiceLive.pipe(
        Layer.provide(EventBusLive),
        Layer.provideMerge(Layer.merge(policyLayer, approvalGateLayer)),
      ),
      judgmentLayer,
      TestLLMServiceLayer(),
    );

    const envelope = buildRunEnvelope({ approvalPolicy: makeAnswerForMePolicy() });

    const { result, sinkEntries } = await Effect.runPromise(
      Effect.gen(function* () {
        const ts = yield* ToolService;
        yield* ts.register(
          {
            name: "wipe-cache",
            description: "Destructive cache clear",
            parameters: [
              { name: "scope", type: "string", description: "scope", required: true },
            ],
            riskLevel: "high",
            timeoutMs: 5000,
            requiresApproval: true,
            destructive: true,
            source: "function",
          },
          (args) => {
            handlerRuns++;
            return Effect.succeed({ cleared: args.scope });
          },
        );

        const ledgerSink = yield* Ref.make<RunLedger>([]);
        const out = yield* executeToolAndObserve(
          Option.some(ts),
          { toolName: "wipe-cache", args: { scope: "local" } },
          { state: minimalState, iteration: 2, callId: "c-wipe", phase: "act", strategy: "reactive" },
          { ledgerSink },
        );
        const entries = yield* Ref.get(ledgerSink);
        return { result: out, sinkEntries: entries };
      }).pipe(
        Effect.provideService(RunEnvelope, envelope),
        Effect.provide(layer),
      ),
    );

    expect(result.success).toBe(true);
    expect(handlerRuns).toBe(1);
    expect(system1Calls).toBe(1);
    // ZERO double-prompt: ToolApprovalGate was NOT consulted a second time!
    expect(toolApprovalGateCalls).toBe(0);

    // Step projection emits typed approval-judged entry
    const projected = stepToEntries(result.obsStep, 2);
    const judgedProjected = projected.find((e) => e.kind === "approval-judged");
    expect(judgedProjected).toBeDefined();
    if (judgedProjected?.kind === "approval-judged") {
      expect(judgedProjected.toolName).toBe("wipe-cache");
      expect(judgedProjected.effect).toBe("destructive");
      expect(judgedProjected.tier).toBe("system1");
      expect(judgedProjected.decision).toBe("approve");
      expect(judgedProjected.confidence).toBe(0.94);
    }

    // LedgerSink also received the approval-judged entry
    expect(sinkEntries.some((e) => e.kind === "approval-judged")).toBe(true);
  });

  it("records approval-judged on RunLedger when System-1 denies a call", async () => {
    const judgmentLayer = makeFakeJudgmentLayer(() =>
      Effect.succeed({
        verdict: {
          kind: "choice",
          value: "deny",
          probabilities: { deny: 0.91 },
          confidence: 0.91,
          calibrated: true,
        },
      }),
    );

    const policyLayer = makeToolPolicyGateLayer({ posture: "answer-for-me" });
    const layer = Layer.mergeAll(
      ToolServiceLive.pipe(
        Layer.provide(EventBusLive),
        Layer.provideMerge(policyLayer),
      ),
      judgmentLayer,
      TestLLMServiceLayer(),
    );

    const envelope = buildRunEnvelope({ approvalPolicy: makeAnswerForMePolicy() });

    const { result, sinkEntries } = await Effect.runPromise(
      Effect.gen(function* () {
        const ts = yield* ToolService;
        yield* ts.register(
          {
            name: "drop-table",
            description: "Destructive DB op",
            parameters: [],
            riskLevel: "high",
            timeoutMs: 5000,
            requiresApproval: true,
            destructive: true,
            source: "function",
          },
          () => Effect.succeed({ dropped: true }),
        );

        const ledgerSink = yield* Ref.make<RunLedger>([]);
        const out = yield* executeToolAndObserve(
          Option.some(ts),
          { toolName: "drop-table", args: {} },
          { state: minimalState, iteration: 1, callId: "c-drop", phase: "act", strategy: "reactive" },
          { ledgerSink },
        );
        const entries = yield* Ref.get(ledgerSink);
        return { result: out, sinkEntries: entries };
      }).pipe(
        Effect.provideService(RunEnvelope, envelope),
        Effect.provide(layer),
      ),
    );

    expect(result.success).toBe(false);
    const projected = stepToEntries(result.obsStep, 1);
    const judged = projected.find((e) => e.kind === "approval-judged");
    expect(judged).toBeDefined();
    if (judged?.kind === "approval-judged") {
      expect(judged.decision).toBe("deny");
      expect(judged.tier).toBe("system1");
    }
    expect(sinkEntries.some((e) => e.kind === "approval-judged")).toBe(true);
  });
});
