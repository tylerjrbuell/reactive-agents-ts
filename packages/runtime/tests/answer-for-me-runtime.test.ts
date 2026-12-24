import { describe, expect, it } from "bun:test";
import { Effect, Layer, Option } from "effect";
import { EventBusLive } from "@reactive-agents/core";
import {
  JudgmentService,
  makeJudgmentServiceLive,
  type JudgmentBackend,
} from "@reactive-agents/judgment";
import { ToolPolicyGate, inspectToolPolicyGate } from "@reactive-agents/tools";
import { resolveBlockApproval } from "@reactive-agents/reasoning";
import { buildToolPolicyLayer } from "../src/runtime-policy-layer.js";
import { buildRunEnvelopeFromConfig } from "../src/engine/run-envelope-config.js";
import type { ReactiveAgentsConfig } from "../src/types.js";

function makeFakeJudgmentLayer(
  handler: JudgmentBackend["evaluate"],
  name = "system1-runtime-test",
): Layer.Layer<JudgmentService> {
  const backend: JudgmentBackend = {
    name,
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

const minimalConfig = (
  over: Partial<ReactiveAgentsConfig> = {},
): ReactiveAgentsConfig =>
  ({
    agentId: "test-agent",
    provider: "test",
    ...over,
  }) as ReactiveAgentsConfig;

describe("runtime answer-for-me wiring (Wave 1.4b)", () => {
  it("buildToolPolicyLayer forwards budget-neutral ToolPolicyGate.inspect for answer-for-me posture", async () => {
    const policyLayer = buildToolPolicyLayer({
      posture: "answer-for-me",
    }) as Layer.Layer<ToolPolicyGate>;

    const { readDec, writeDec, destructiveDec } = await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* ToolPolicyGate;
        expect(gate.inspect).toBeDefined();
        const readDec = yield* inspectToolPolicyGate(gate, {
          toolName: "file-read",
          riskLevel: "low",
          requiresApproval: false,
          arguments: { path: "README.md" },
          agentId: "a1",
          sessionId: "s1",
          effect: "read",
        });
        const writeDec = yield* inspectToolPolicyGate(gate, {
          toolName: "file-write",
          riskLevel: "low",
          requiresApproval: false,
          arguments: { path: "notes.md" },
          agentId: "a1",
          sessionId: "s1",
          effect: "write",
        });
        const destructiveDec = yield* inspectToolPolicyGate(gate, {
          toolName: "shell-execute",
          riskLevel: "high",
          requiresApproval: true,
          arguments: { command: "rm -rf dist" },
          agentId: "a1",
          sessionId: "s1",
          effect: "destructive",
        });
        return { readDec, writeDec, destructiveDec };
      }).pipe(Effect.provide(policyLayer)),
    );

    expect(readDec?.decision).toBe("allow");
    expect(writeDec?.decision).toBe("allow");
    expect(destructiveDec?.decision).toBe("require-approval");
  });

  it("stays strictly opt-in: without answerForMe, JudgmentService is never called", async () => {
    let system1Calls = 0;
    let humanCalls = 0;

    const judgmentLayer = makeFakeJudgmentLayer(() => {
      system1Calls++;
      return Effect.succeed({
        verdict: {
          kind: "choice",
          value: "approve",
          probabilities: { approve: 0.99 },
          confidence: 0.99,
          calibrated: true,
        },
      });
    });

    const envelope = buildRunEnvelopeFromConfig(
      minimalConfig({
        approvalPolicy: {
          mode: "block",
          tools: ["danger"],
          onApprove: () => {
            humanCalls++;
            return { approve: true };
          },
        },
      }),
    );

    const out = await Effect.runPromise(
      resolveBlockApproval("danger", {}, envelope.rails.approvalPolicy, {
        iteration: 0,
        toolService: Option.none(),
      }).pipe(Effect.provide(judgmentLayer)),
    );

    expect(out.gated).toBe(true);
    if (out.gated) expect(out.approved).toBe(true);
    expect(humanCalls).toBe(1);
    expect(system1Calls).toBe(0);
  });

  it("routes answer-for-me through Tier-2 red-line floor -> Tier-1 System-1 -> human fallback", async () => {
    let system1Calls = 0;
    let humanCalls = 0;

    const judgmentLayer = makeFakeJudgmentLayer(() => {
      system1Calls++;
      return Effect.succeed({
        verdict: {
          kind: "choice",
          value: "approve",
          probabilities: { approve: 0.93 },
          confidence: 0.93,
          calibrated: true,
        },
      });
    });

    const envelope = buildRunEnvelopeFromConfig(
      minimalConfig({
        approvalPolicy: {
          mode: "block",
          tools: ["shell-execute"],
          answerForMe: {
            model: "system1-fast",
            minConfidence: 0.7,
            workspaceRoots: ["/workspace/app"],
          },
          onApprove: () => {
            humanCalls++;
            return { approve: false, reason: "human blocked red-line" };
          },
        },
      }),
      { runTask: "Run build and tests" },
    );

    const layer = Layer.merge(EventBusLive, judgmentLayer);

    // 1. Safe paused call -> System-1 approves, human NOT woken
    const s1Out = await Effect.runPromise(
      resolveBlockApproval(
        "shell-execute",
        { command: "bun test" },
        envelope.rails.approvalPolicy,
        { iteration: 0, toolService: Option.none() },
      ).pipe(Effect.provide(layer)),
    );
    expect(s1Out.gated).toBe(true);
    if (s1Out.gated) {
      expect(s1Out.approved).toBe(true);
      expect(s1Out.judgment?.tier).toBe("system1");
      expect(s1Out.judgment?.decision).toBe("approve");
    }
    expect(system1Calls).toBe(1);
    expect(humanCalls).toBe(0);

    // 2. Red-line call -> System-1 bypassed, human fallback invoked
    const redOut = await Effect.runPromise(
      resolveBlockApproval(
        "shell-execute",
        { command: "git push --force origin main" },
        envelope.rails.approvalPolicy,
        { iteration: 1, toolService: Option.none() },
      ).pipe(Effect.provide(layer)),
    );
    expect(redOut.gated).toBe(true);
    if (redOut.gated) {
      expect(redOut.approved).toBe(false);
      expect(redOut.judgment?.tier).toBe("redline");
    }
    expect(system1Calls).toBe(1);
    expect(humanCalls).toBe(1);
  });

  it("Auto Stage-2 forwards allowedEffects: ['unknown'] and system1Only: true (blocks destructive and llm fallback)", async () => {
    let judgeCalls = 0;
    let humanCalls = 0;

    const approveHandler: JudgmentBackend["evaluate"] = () => {
      judgeCalls++;
      return Effect.succeed({
        verdict: {
          kind: "choice",
          value: "approve",
          probabilities: { approve: 0.94 },
          confidence: 0.94,
          calibrated: true,
        },
      });
    };

    const envelope = buildRunEnvelopeFromConfig(
      minimalConfig({
        approvalPolicy: {
          mode: "block",
          tools: ["shell-execute"],
          answerForMe: {
            allowedEffects: ["unknown"],
            system1Only: true,
            allowRedLineAutoApprove: true,
            workspaceRoots: ["/workspace/app"],
          },
          onApprove: () => {
            humanCalls++;
            return { approve: false, reason: "human required" };
          },
        },
      }),
    );

    const makeToolService = (resolvedEffect: "destructive" | "unknown") =>
      Option.some({
        getTool: () =>
          Effect.succeed({
            name: "shell-execute",
            riskLevel: "high",
            requiresApproval: true,
            effectOf: () => resolvedEffect,
          }),
      } as never);

    const autoPolicyLayer = buildToolPolicyLayer({ posture: "auto" }) as Layer.Layer<ToolPolicyGate>;
    const jevLayer = Layer.mergeAll(EventBusLive, autoPolicyLayer, makeFakeJudgmentLayer(approveHandler, "jev"));
    const llmLayer = Layer.mergeAll(EventBusLive, autoPolicyLayer, makeFakeJudgmentLayer(approveHandler, "llm"));

    // 1. Destructive effect on jev -> skipped, human fallback invoked
    const destOut = await Effect.runPromise(
      resolveBlockApproval(
        "shell-execute",
        { command: "rm -rf dist" },
        envelope.rails.approvalPolicy,
        { iteration: 0, toolService: makeToolService("destructive") },
      ).pipe(Effect.provide(jevLayer)),
    );
    expect(destOut.gated).toBe(true);
    if (destOut.gated) expect(destOut.approved).toBe(false);
    expect(judgeCalls).toBe(0);
    expect(humanCalls).toBe(1);

    // 2. Unknown effect on llm backend -> skipped, human fallback invoked
    const llmOut = await Effect.runPromise(
      resolveBlockApproval(
        "shell-execute",
        { command: "bun test" },
        envelope.rails.approvalPolicy,
        { iteration: 1, toolService: makeToolService("unknown") },
      ).pipe(Effect.provide(llmLayer)),
    );
    expect(llmOut.gated).toBe(true);
    if (llmOut.gated) expect(llmOut.approved).toBe(false);
    expect(judgeCalls).toBe(0);
    expect(humanCalls).toBe(2);

    // 3. Unknown effect on jev System-1 backend -> approved without waking human
    const okOut = await Effect.runPromise(
      resolveBlockApproval(
        "shell-execute",
        { command: "bun test" },
        envelope.rails.approvalPolicy,
        { iteration: 2, toolService: makeToolService("unknown") },
      ).pipe(Effect.provide(jevLayer)),
    );
    expect(okOut.gated).toBe(true);
    if (okOut.gated) expect(okOut.approved).toBe(true);
    expect(judgeCalls).toBe(1);
    expect(humanCalls).toBe(2);
  });

  it("Answer-for-me keeps evaluating non-unknown effects on non-System-1 backends", async () => {
    let judgeCalls = 0;
    let humanCalls = 0;
    const afmPolicyLayer = buildToolPolicyLayer({ posture: "answer-for-me" }) as Layer.Layer<ToolPolicyGate>;
    const llmLayer = Layer.mergeAll(
      EventBusLive,
      afmPolicyLayer,
      makeFakeJudgmentLayer(() => {
        judgeCalls++;
        return Effect.succeed({
          verdict: {
            kind: "choice",
            value: "approve",
            probabilities: { approve: 0.91 },
            confidence: 0.91,
            calibrated: true,
          },
        });
      }, "llm"),
    );

    const envelope = buildRunEnvelopeFromConfig(
      minimalConfig({
        approvalPolicy: {
          mode: "block",
          tools: ["shell-execute"],
          answerForMe: {
            allowRedLineAutoApprove: true,
            workspaceRoots: ["/workspace/app"],
          },
          onApprove: () => {
            humanCalls++;
            return { approve: false };
          },
        },
      }),
    );

    const toolService = Option.some({
      getTool: () =>
        Effect.succeed({
          name: "shell-execute",
          riskLevel: "high",
          requiresApproval: true,
          effectOf: () => "destructive",
        }),
    } as never);

    const out = await Effect.runPromise(
      resolveBlockApproval(
        "shell-execute",
        { command: "rm -rf dist" },
        envelope.rails.approvalPolicy,
        { iteration: 0, toolService },
      ).pipe(Effect.provide(llmLayer)),
    );
    expect(out.gated).toBe(true);
    if (out.gated) expect(out.approved).toBe(true);
    expect(judgeCalls).toBe(1);
    expect(humanCalls).toBe(0);
  });
});

describe("detach-mode pre-pause judge on the run envelope", () => {
  const judgeSays = (value: "approve" | "deny" | "escalate-to-human", confidence = 0.95) =>
    makeFakeJudgmentLayer(() =>
      Effect.succeed({
        verdict: { kind: "choice", value, probabilities: { [value]: confidence }, confidence, calibrated: true },
      }),
    );
  // Durable detach: `durableRuns` set, so the kernel pauses (no live in-process wait).
  const detachConfig = (answerForMe?: { enabled?: boolean; minConfidence?: number }, durable = true) =>
    minimalConfig({
      ...(durable ? { durableRuns: {} } : {}),
      approvalPolicy: {
        mode: "detach",
        tools: ["shell-execute"],
        ...(answerForMe !== undefined ? { answerForMe } : {}),
      },
    });
  const pending = (command: string) => ({ toolName: "shell-execute", args: { command }, iteration: 0 });

  it("exposes preJudge (and no decide) for detach + answerForMe", () => {
    const policy = buildRunEnvelopeFromConfig(detachConfig({ minConfidence: 0.7 }), { runTask: "build" }).rails.approvalPolicy;
    expect(policy?.mode).toBe("detach");
    expect(policy?.preJudge).toBeDefined();
    expect(policy?.decide).toBeUndefined();
  });

  it("no preJudge for detach without answerForMe, or with it disabled", () => {
    expect(buildRunEnvelopeFromConfig(detachConfig()).rails.approvalPolicy?.preJudge).toBeUndefined();
    expect(buildRunEnvelopeFromConfig(detachConfig({ enabled: false })).rails.approvalPolicy?.preJudge).toBeUndefined();
  });

  it("a live (non-durable) detach wait stays on the block seam: decide built, no preJudge", () => {
    const policy = buildRunEnvelopeFromConfig(detachConfig({ minConfidence: 0.7 }, false)).rails.approvalPolicy;
    expect(policy?.mode).toBe("block");
    expect(policy?.decide).toBeDefined();
    expect(policy?.preJudge).toBeUndefined();
  });

  it("block mode is unchanged: decide built, no preJudge", () => {
    const policy = buildRunEnvelopeFromConfig(
      minimalConfig({ approvalPolicy: { mode: "block", tools: ["x"], answerForMe: { minConfidence: 0.7 } } }),
    ).rails.approvalPolicy;
    expect(policy?.decide).toBeDefined();
    expect(policy?.preJudge).toBeUndefined();
  });

  it("approve and deny verdicts settle the call and carry the audit fact", async () => {
    const policy = buildRunEnvelopeFromConfig(detachConfig({ minConfidence: 0.7 }), { runTask: "build" }).rails.approvalPolicy;
    const layer = (v: "approve" | "deny") => Layer.merge(EventBusLive, judgeSays(v));
    const approved = await Effect.runPromise(policy!.preJudge!(pending("bun test")).pipe(Effect.provide(layer("approve"))));
    expect(approved.verdict).toBe("approve");
    expect(approved.judgment?.decision).toBe("approve");
    const denied = await Effect.runPromise(policy!.preJudge!(pending("bun test")).pipe(Effect.provide(layer("deny"))));
    expect(denied.verdict).toBe("deny");
  });

  it("escalates (human card) on a red line, low confidence, a judge escalation, and a missing judge", async () => {
    const policy = buildRunEnvelopeFromConfig(detachConfig({ minConfidence: 0.7 }), { runTask: "build" }).rails.approvalPolicy;
    const run = (cmd: string, judge: Layer.Layer<JudgmentService>) =>
      Effect.runPromise(policy!.preJudge!(pending(cmd)).pipe(Effect.provide(Layer.merge(EventBusLive, judge))));
    expect((await run("git push --force origin main", judgeSays("approve"))).verdict).toBe("escalate");
    expect((await run("bun test", judgeSays("approve", 0.3))).verdict).toBe("escalate");
    expect((await run("bun test", judgeSays("escalate-to-human"))).verdict).toBe("escalate");
    const noJudge = await Effect.runPromise(policy!.preJudge!(pending("bun test")).pipe(Effect.provide(EventBusLive)));
    expect(noJudge.verdict).toBe("escalate");
    expect(noJudge.judgment?.decision).toBe("escalate-to-human");
  });
});
