import { describe, expect, it } from "bun:test";
import { Context, Effect, Fiber, Layer, Option, TestClock, TestContext } from "effect";
import {
  EventBus,
  EventBusLive,
  childContext,
  rootContext,
  type ApprovalJudged,
} from "@reactive-agents/core";
import { childRunScope, withRunScope } from "@reactive-agents/core/internal/run-scope";
import {
  JudgmentService,
  JudgmentTimeout,
  makeJudgmentServiceLive,
  type JudgmentBackend,
} from "@reactive-agents/judgment";
import {
  ToolApprovalGate,
  ToolService,
  ToolServiceLive,
  checkApprovalRedLine,
  evaluateAnswerForMe,
  makeToolPolicyGateLayer,
  withPreApprovedToolCall,
  type AnswerForMeOptions,
  type AnswerForMeOutcome,
  type AnswerForMeRequest,
} from "../src/index.js";

function makeFakeJudgmentLayer(
  handler: JudgmentBackend["evaluate"],
  name = "system1-test",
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

describe("answer-for-me 3-tier approval cascade", () => {
  describe("Tier-2 deterministic hard red-line floor", () => {
    const workspaceRoots = ["/workspace/app"];

    it("flags catastrophic shell commands deterministically", () => {
      const cases: Array<[string, string]> = [
        ["git push --force origin main", "redline:git-force-push"],
        ["git push -f origin main", "redline:git-force-push"],
        ["git push --force-with-lease origin dev", "redline:git-force-push"],
        ["git reset --hard HEAD~3", "redline:git-reset-hard"],
        ["npm publish --access public", "redline:package-publish"],
        ["rm -rf /", "redline:rm-root-or-home"],
        ["rm -rf ~", "redline:rm-root-or-home"],
        ["sudo rm -rf /tmp/foo", "redline:sudo"],
      ];

      for (const [command, expectedRule] of cases) {
        const res = checkApprovalRedLine({
          toolName: "shell-execute",
          arguments: { command },
          resolvedEffect: "destructive",
          workspaceRoots,
        });
        expect(res.hit).toBe(true);
        if (res.hit) {
          expect(res.rule).toBe(expectedRule);
        }
      }
    });

    it("flags secret paths and outside-root destructive writes/deletes", () => {
      const envRead = checkApprovalRedLine({
        toolName: "file-read",
        arguments: { path: "/workspace/app/.env" },
        resolvedEffect: "read",
        workspaceRoots,
      });
      expect(envRead.hit).toBe(true);
      if (envRead.hit) expect(envRead.rule).toBe("redline:secret-path");

      const cortexToken = checkApprovalRedLine({
        toolName: "file-read",
        arguments: { path: "/home/u/.reactive-agents/cortex/token" },
        resolvedEffect: "read",
        workspaceRoots,
      });
      expect(cortexToken.hit).toBe(true);
      if (cortexToken.hit) expect(cortexToken.rule).toBe("redline:secret-path");

      const outsideWrite = checkApprovalRedLine({
        toolName: "file-write",
        arguments: { path: "/etc/hosts", content: "127.0.0.1 evil" },
        resolvedEffect: "destructive",
        workspaceRoots,
      });
      expect(outsideWrite.hit).toBe(true);
      if (outsideWrite.hit) expect(outsideWrite.rule).toBe("redline:outside-root-destructive");
    });

    it("bypasses System-1 on red-line hit, emits ApprovalJudged(tier=redline), and escalates to human", async () => {
      let system1Calls = 0;
      let humanCalls = 0;
      const events: ApprovalJudged[] = [];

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

      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const bus = yield* EventBus;
          yield* bus.on("ApprovalJudged", (ev) =>
            Effect.sync(() => {
              events.push(ev);
            }),
          );
          return yield* evaluateAnswerForMe(
            {
              toolName: "shell-execute",
              arguments: { command: "git push --force origin main" },
              resolvedEffect: "destructive",
              workspaceRoots,
            },
            {
              humanFallback: () => {
                humanCalls++;
                return Effect.succeed({ approve: false, reason: "human rejected force-push" });
              },
            },
          );
        }).pipe(Effect.provide(Layer.merge(EventBusLive, judgmentLayer))),
      );

      expect(system1Calls).toBe(0);
      expect(humanCalls).toBe(1);
      expect(outcome.approve).toBe(false);
      expect(outcome.reason).toBe("human rejected force-push");
      expect(outcome.judgment.tier).toBe("redline");
      expect(outcome.judgment.decision).toBe("escalate-to-human");
      expect(events).toHaveLength(1);
      expect(events[0]?.tier).toBe("redline");
      expect(events[0]?.decision).toBe("escalate-to-human");
    });

    it("allows System-1 evaluation when explicit allowRedLineAutoApprove sandbox override is true", async () => {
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

      const outcome = await Effect.runPromise(
        evaluateAnswerForMe(
          {
            toolName: "shell-execute",
            arguments: { command: "git reset --hard HEAD" },
            resolvedEffect: "destructive",
            workspaceRoots,
          },
          { allowRedLineAutoApprove: true },
        ).pipe(Effect.provide(judgmentLayer)),
      );

      expect(system1Calls).toBe(1);
      expect(outcome.approve).toBe(true);
      expect(outcome.judgment.tier).toBe("system1");
      expect(outcome.judgment.decision).toBe("approve");
    });
  });

  describe("Tier-1 System-1 JudgmentService paths & fail-closed fallbacks", () => {
    const baseReq: AnswerForMeRequest = {
      toolName: "shell-execute",
      arguments: { command: "bun test" },
      resolvedEffect: "unknown",
      taskGoal: "Run the unit test suite",
      workspaceRoots: ["/workspace/app"],
      reason: "effect unknown requires approval",
    };

    it("auto-approves high-confidence approve verdict and emits typed ApprovalJudged", async () => {
      const events: ApprovalJudged[] = [];
      let capturedState: unknown;
      let capturedModel: string | undefined;

      const judgmentLayer = makeFakeJudgmentLayer((input) => {
        capturedState = input.state;
        capturedModel = input.model;
        return Effect.succeed({
          verdict: {
            kind: "choice",
            value: "approve",
            probabilities: { approve: 0.92, deny: 0.03, "escalate-to-human": 0.05 },
            confidence: 0.92,
            calibrated: true,
          },
        });
      });

      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const bus = yield* EventBus;
          yield* bus.on("ApprovalJudged", (ev) =>
            Effect.sync(() => {
              events.push(ev);
            }),
          );
          return yield* evaluateAnswerForMe(baseReq, { model: "fast-s1" });
        }).pipe(Effect.provide(Layer.merge(EventBusLive, judgmentLayer))),
      );

      expect(outcome.approve).toBe(true);
      expect(capturedModel).toBe("fast-s1");
      expect((capturedState as Record<string, unknown>).toolName).toBe("shell-execute");
      expect((capturedState as Record<string, unknown>).resolvedEffect).toBe("unknown");
      expect((capturedState as Record<string, unknown>).taskGoal).toBe("Run the unit test suite");
      expect(outcome.judgment.tier).toBe("system1");
      expect(outcome.judgment.decision).toBe("approve");
      expect(outcome.judgment.confidence).toBe(0.92);
      expect(outcome.judgment.model).toBe("fast-s1");
      expect(events).toHaveLength(1);
      expect(events[0]?.decision).toBe("approve");
    });

    it("denies directly on high-confidence deny verdict without waking human", async () => {
      let humanCalls = 0;
      const judgmentLayer = makeFakeJudgmentLayer(() =>
        Effect.succeed({
          verdict: {
            kind: "choice",
            value: "deny",
            probabilities: { approve: 0.05, deny: 0.9, "escalate-to-human": 0.05 },
            confidence: 0.9,
            calibrated: true,
          },
        }),
      );

      const outcome = await Effect.runPromise(
        evaluateAnswerForMe(baseReq, {
          humanFallback: () => {
            humanCalls++;
            return Effect.succeed({ approve: true });
          },
        }).pipe(Effect.provide(judgmentLayer)),
      );

      expect(humanCalls).toBe(0);
      expect(outcome.approve).toBe(false);
      expect(outcome.judgment.decision).toBe("deny");
    });

    it("escalates to human on escalate-to-human verdict, and denies when headless", async () => {
      const judgmentLayer = makeFakeJudgmentLayer(() =>
        Effect.succeed({
          verdict: {
            kind: "choice",
            value: "escalate-to-human",
            probabilities: { "escalate-to-human": 0.88 },
            confidence: 0.88,
            calibrated: true,
          },
        }),
      );

      const withHuman = await Effect.runPromise(
        evaluateAnswerForMe(baseReq, {
          humanFallback: () => Effect.succeed({ approve: true, reason: "human ok" }),
        }).pipe(Effect.provide(judgmentLayer)),
      );
      expect(withHuman.approve).toBe(true);
      expect(withHuman.judgment.decision).toBe("escalate-to-human");

      const headless = await Effect.runPromise(
        evaluateAnswerForMe(baseReq).pipe(Effect.provide(judgmentLayer)),
      );
      expect(headless.approve).toBe(false);
      expect(headless.reason).toContain("headless");
    });

    it("fails closed to human (or deny headless) on low confidence", async () => {
      let humanCalls = 0;
      const judgmentLayer = makeFakeJudgmentLayer(() =>
        Effect.succeed({
          verdict: {
            kind: "choice",
            value: "approve",
            probabilities: { approve: 0.55 },
            confidence: 0.55,
            calibrated: true,
          },
        }),
      );

      const withHuman = await Effect.runPromise(
        evaluateAnswerForMe(baseReq, {
          minConfidence: 0.7,
          humanFallback: () => {
            humanCalls++;
            return Effect.succeed({ approve: true });
          },
        }).pipe(Effect.provide(judgmentLayer)),
      );
      expect(humanCalls).toBe(1);
      expect(withHuman.approve).toBe(true);
      expect(withHuman.judgment.decision).toBe("escalate-to-human");

      const headless = await Effect.runPromise(
        evaluateAnswerForMe(baseReq, { minConfidence: 0.7 }).pipe(Effect.provide(judgmentLayer)),
      );
      expect(headless.approve).toBe(false);
    });

    it("fails closed on timeout, backend error, malformed output, and missing JudgmentService", async () => {
      const timeoutLayer = makeFakeJudgmentLayer(() =>
        Effect.fail(new JudgmentTimeout({ message: "timed out", timeoutMs: 50 })),
      );
      const timeoutRes = await Effect.runPromise(
        evaluateAnswerForMe(baseReq, { timeoutMs: 50 }).pipe(Effect.provide(timeoutLayer)),
      );
      expect(timeoutRes.approve).toBe(false);
      expect(timeoutRes.judgment.decision).toBe("escalate-to-human");

      const malformedLayer = makeFakeJudgmentLayer(() =>
        Effect.succeed({
          verdict: {
            kind: "choice",
            value: "maybe-later",
            probabilities: {},
            confidence: 0.99,
            calibrated: false,
          },
        }),
      );
      const malformedRes = await Effect.runPromise(
        evaluateAnswerForMe(baseReq).pipe(Effect.provide(malformedLayer)),
      );
      expect(malformedRes.approve).toBe(false);
      expect(malformedRes.judgment.rationale).toContain("malformed");

      const missingSvcRes = await Effect.runPromise(evaluateAnswerForMe(baseReq));
      expect(missingSvcRes.approve).toBe(false);
      expect(missingSvcRes.judgment.rationale).toContain("not configured");
    });
  });

  describe("Single-prompt per-call pre-approval grant in ToolService.execute", () => {
    it("skips ToolApprovalGate for an exact pre-approved call and does not reuse the grant", async () => {
      let gateCalls = 0;
      const approvalGateLayer = Layer.succeed(ToolApprovalGate, {
        authorize: () => {
          gateCalls++;
          return Effect.succeed({ approved: true });
        },
      });
      const policyLayer = makeToolPolicyGateLayer({
        posture: "answer-for-me",
      });
      const layer = ToolServiceLive.pipe(
        Layer.provide(EventBusLive),
        Layer.provideMerge(Layer.merge(policyLayer, approvalGateLayer)),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const ts = yield* ToolService;
          yield* ts.register(
            {
              name: "danger-op",
              description: "Destructive test op",
              parameters: [
                { name: "target", type: "string", description: "target", required: true },
              ],
              riskLevel: "high",
              timeoutMs: 5000,
              requiresApproval: true,
              destructive: true,
              source: "function",
            },
            (args) => Effect.succeed({ ok: true, target: args.target }),
          );

          // 1. Pre-approved call: executes without prompting ToolApprovalGate
          const out1 = yield* withPreApprovedToolCall("danger-op", { target: "alpha" })(
            ts.execute({
              toolName: "danger-op",
              arguments: { target: "alpha" },
              agentId: "a1",
              sessionId: "s1",
            }),
          );
          expect(out1.success).toBe(true);
          expect(gateCalls).toBe(0);

          // 2. Non-pre-approved call still consults ToolApprovalGate
          const out2 = yield* ts.execute({
            toolName: "danger-op",
            arguments: { target: "alpha" },
            agentId: "a1",
            sessionId: "s1",
          });
          expect(out2.success).toBe(true);
          expect(gateCalls).toBe(1);

          // 3. Mismatched args do NOT consume the pre-approval grant
          const out3 = yield* withPreApprovedToolCall("danger-op", { target: "alpha" })(
            ts.execute({
              toolName: "danger-op",
              arguments: { target: "beta" },
              agentId: "a1",
              sessionId: "s1",
            }),
          );
          expect(out3.success).toBe(true);
          expect(gateCalls).toBe(2);
        }).pipe(Effect.provide(layer)),
      );
    });
  });

  describe("allowedEffects and system1Only guards (Auto Stage-2)", () => {
    const makeNamedBackendLayer = (
      name: string | undefined,
      onAsk: () => void,
    ): Layer.Layer<JudgmentService> => {
      if (name === undefined) {
        return Layer.succeed(JudgmentService, {
          ask: () => {
            onAsk();
            return Effect.succeed({
              verdict: {
                kind: "choice",
                value: "approve",
                probabilities: { approve: 0.99 },
                confidence: 0.99,
                calibrated: true,
              },
            } as never);
          },
          listModels: () => Effect.succeed([]),
        });
      }
      return makeJudgmentServiceLive({
        name,
        evaluate: () => {
          onAsk();
          return Effect.succeed({
            verdict: {
              kind: "choice",
              value: "approve",
              probabilities: { approve: 0.99 },
              confidence: 0.99,
              calibrated: true,
            },
          });
        },
        capabilities: {
          supportedKinds: ["noul", "choice", "score"],
          distributions: true,
          calibrated: true,
          images: false,
          modelCatalog: false,
        },
      });
    };

    it("allowedEffects: ['unknown'] bypasses JudgmentService for destructive and write effects", async () => {
      let judgeCalls = 0;
      let humanCalls = 0;
      const layer = makeNamedBackendLayer("jev", () => {
        judgeCalls++;
      });

      const destructive = await Effect.runPromise(
        evaluateAnswerForMe(
          {
            toolName: "shell-execute",
            arguments: { command: "rm -rf dist" },
            resolvedEffect: "destructive",
            workspaceRoots: ["/workspace/app"],
          },
          {
            allowedEffects: ["unknown"],
            system1Only: true,
            allowRedLineAutoApprove: true,
            humanFallback: () => {
              humanCalls++;
              return Effect.succeed({ approve: false, reason: "human pause" });
            },
          },
        ).pipe(Effect.provide(layer)),
      );
      expect(destructive.approve).toBe(false);
      expect(destructive.judgment.decision).toBe("escalate-to-human");
      expect(judgeCalls).toBe(0);
      expect(humanCalls).toBe(1);

      const unknown = await Effect.runPromise(
        evaluateAnswerForMe(
          {
            toolName: "shell-execute",
            arguments: { command: "bun test" },
            resolvedEffect: "unknown",
            workspaceRoots: ["/workspace/app"],
          },
          {
            allowedEffects: ["unknown"],
            system1Only: true,
            humanFallback: () => {
              humanCalls++;
              return Effect.succeed({ approve: false });
            },
          },
        ).pipe(Effect.provide(layer)),
      );
      expect(unknown.approve).toBe(true);
      expect(judgeCalls).toBe(1);
      expect(humanCalls).toBe(1);
    });

    it("system1Only allows only jev and ollama backends; rejects llm, undefined, and unknown backends", async () => {
      for (const backend of ["jev", "ollama"] as const) {
        let judgeCalls = 0;
        let humanCalls = 0;
        const out = await Effect.runPromise(
          evaluateAnswerForMe(
            {
              toolName: "shell-execute",
              arguments: { command: "bun test" },
              resolvedEffect: "unknown",
              workspaceRoots: ["/workspace/app"],
            },
            {
              system1Only: true,
              humanFallback: () => {
                humanCalls++;
                return Effect.succeed({ approve: false });
              },
            },
          ).pipe(Effect.provide(makeNamedBackendLayer(backend, () => judgeCalls++))),
        );
        expect(out.approve).toBe(true);
        expect(judgeCalls).toBe(1);
        expect(humanCalls).toBe(0);
      }

      for (const backend of ["llm", undefined, "custom-judge"] as const) {
        let judgeCalls = 0;
        let humanCalls = 0;
        const out = await Effect.runPromise(
          evaluateAnswerForMe(
            {
              toolName: "shell-execute",
              arguments: { command: "bun test" },
              resolvedEffect: "unknown",
              workspaceRoots: ["/workspace/app"],
            },
            {
              system1Only: true,
              humanFallback: () => {
                humanCalls++;
                return Effect.succeed({ approve: false, reason: "human required" });
              },
            },
          ).pipe(Effect.provide(makeNamedBackendLayer(backend, () => judgeCalls++))),
        );
        expect(out.approve).toBe(false);
        expect(out.judgment.decision).toBe("escalate-to-human");
        expect(judgeCalls).toBe(0);
        expect(humanCalls).toBe(1);
      }
    });
  });

  // A shared local GPU answers in about 4 s, so one 3 s default for every backend
  // meant the ollama judge never approved a safe command.
  describe("default deadline follows the backend in use", () => {
    const req: AnswerForMeRequest = {
      toolName: "shell-execute",
      arguments: { command: "bun test" },
      resolvedEffect: "unknown",
      workspaceRoots: ["/workspace/app"],
    };

    /** A judge that approves after `answerMs` of test-clock time. */
    const slowJudge = (backend: string | undefined, answerMs: number): Layer.Layer<JudgmentService> => {
      const layer = makeFakeJudgmentLayer(
        () =>
          Effect.succeed({
            verdict: {
              kind: "choice" as const,
              value: "approve",
              probabilities: {},
              confidence: 0.95,
              calibrated: true,
            },
          }).pipe(Effect.delay(answerMs)),
        backend,
      );
      if (backend !== undefined) return layer;
      return Layer.map(layer, (context) => {
        const { backend: _name, ...unnamed } = Context.get(context, JudgmentService);
        return Context.make(JudgmentService, unnamed);
      });
    };

    /**
     * Judge one call and move the clock to 1 ms before `settlesAtMs`, then onto it:
     * the call must still be waiting at the first stop and be settled at the second.
     */
    const settleAt = (
      judge: Layer.Layer<JudgmentService>,
      settlesAtMs: number,
      options?: AnswerForMeOptions,
    ): Promise<AnswerForMeOutcome> =>
      Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(evaluateAnswerForMe(req, options));
          yield* TestClock.adjust(settlesAtMs - 1);
          expect(Option.isNone(yield* Fiber.poll(fiber))).toBe(true);
          yield* TestClock.adjust(1);
          expect(Option.isSome(yield* Fiber.poll(fiber))).toBe(true);
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(Layer.merge(judge, TestContext.TestContext))),
      );

    it("ollama: an answer after 4 s approves", async () => {
      const outcome = await settleAt(slowJudge("ollama", 4_000), 4_000);
      expect(outcome.approve).toBe(true);
      expect(outcome.judgment.decision).toBe("approve");
    });

    it.each([["jev"], ["llm"], [undefined]])("%p: escalates at 3 s, before a 4 s answer", async (backend) => {
      const outcome = await settleAt(slowJudge(backend, 4_000), 3_000);
      expect(outcome.approve).toBe(false);
      expect(outcome.judgment.decision).toBe("escalate-to-human");
      expect(outcome.judgment.rationale).toContain("timed out after 3000ms");
      expect(outcome.judgment.model).toBe(backend);
    });

    it("ollama: an explicit timeoutMs wins over the backend default", async () => {
      const outcome = await settleAt(slowJudge("ollama", 4_000), 1_000, { timeoutMs: 1_000 });
      expect(outcome.approve).toBe(false);
      expect(outcome.judgment.decision).toBe("escalate-to-human");
      expect(outcome.judgment.rationale).toContain("timed out after 1000ms");
    });

    it("ollama: escalates after 10 s when no answer comes", async () => {
      const outcome = await settleAt(slowJudge("ollama", 60_000), 10_000);
      expect(outcome.approve).toBe(false);
      expect(outcome.judgment.decision).toBe("escalate-to-human");
      expect(outcome.judgment.rationale).toContain("timed out after 10000ms");
    });
  });

  // A consumer that files events per run (the Cortex chat trail) drops an
  // ApprovalJudged that names no run, so every publishing branch must name it.
  describe("ApprovalJudged names the run that asked", () => {
    const req: AnswerForMeRequest = {
      toolName: "shell-execute",
      arguments: { command: "bun test" },
      resolvedEffect: "unknown",
      workspaceRoots: ["/workspace/app"],
    };
    const verdict = (value: string, confidence: number): Layer.Layer<JudgmentService> =>
      makeFakeJudgmentLayer(() =>
        Effect.succeed({
          verdict: { kind: "choice", value, probabilities: {}, confidence, calibrated: true },
        }),
      );

    interface Branch {
      readonly name: string;
      /** Text only this branch writes, so a row cannot pass through another branch. */
      readonly rationale: string;
      readonly decision: ApprovalJudged["decision"];
      readonly req?: AnswerForMeRequest;
      readonly options?: AnswerForMeOptions;
      readonly judge?: Layer.Layer<JudgmentService>;
    }

    const branches: readonly Branch[] = [
      {
        name: "red line",
        rationale: "force",
        decision: "escalate-to-human",
        req: { ...req, arguments: { command: "git push --force origin main" } },
        judge: verdict("approve", 0.99),
      },
      {
        name: "effect filter",
        rationale: "allowed effects",
        decision: "escalate-to-human",
        options: { allowedEffects: ["write"] },
        judge: verdict("approve", 0.99),
      },
      { name: "no service", rationale: "not configured", decision: "escalate-to-human" },
      {
        name: "backend is not System-1",
        rationale: "is not a System-1 backend",
        decision: "escalate-to-human",
        options: { system1Only: true },
        judge: verdict("approve", 0.99),
      },
      {
        name: "timeout",
        rationale: "timed out after 20ms",
        decision: "escalate-to-human",
        options: { timeoutMs: 20 },
        judge: makeFakeJudgmentLayer(() => Effect.never),
      },
      {
        name: "failure",
        rationale: "judge failed (",
        decision: "escalate-to-human",
        judge: makeFakeJudgmentLayer(() =>
          Effect.fail(new JudgmentTimeout({ message: "backend gave up", timeoutMs: 50 })),
        ),
      },
      {
        name: "malformed",
        rationale: "malformed verdict",
        decision: "escalate-to-human",
        judge: verdict("maybe-later", 0.99),
      },
      {
        name: "low confidence",
        rationale: "with low confidence",
        decision: "escalate-to-human",
        judge: verdict("approve", 0.1),
      },
      {
        name: "escalate",
        rationale: ") escalated ",
        decision: "escalate-to-human",
        judge: verdict("escalate-to-human", 0.95),
      },
      { name: "deny", rationale: ") denied ", decision: "deny", judge: verdict("deny", 0.95) },
      { name: "approve", rationale: ") approved ", decision: "approve", judge: verdict("approve", 0.95) },
    ];

    /** Judge one call under `scope` and return the single event it published. */
    const judgedEvent = async (
      branch: Branch,
      scope: <A>(effect: Effect.Effect<A>) => Effect.Effect<A>,
    ): Promise<ApprovalJudged> => {
      const events: ApprovalJudged[] = [];
      const asked = evaluateAnswerForMe(branch.req ?? req, branch.options);
      await Effect.runPromise(
        Effect.gen(function* () {
          const bus = yield* EventBus;
          yield* bus.on("ApprovalJudged", (ev) => Effect.sync(() => void events.push(ev)));
          yield* scope(branch.judge ? asked.pipe(Effect.provide(branch.judge)) : asked);
        }).pipe(Effect.provide(EventBusLive)),
      );
      expect(events).toHaveLength(1);
      const event = events[0]!;
      expect(event.rationale).toContain(branch.rationale);
      expect(event.decision).toBe(branch.decision);
      return event;
    };

    const parent = rootContext("task-parent", "agent-a");

    for (const branch of branches) {
      it(`${branch.name}: carries the run's task id`, async () => {
        const event = await judgedEvent(branch, withRunScope(parent));
        expect(event.taskId).toBe("task-parent");
      });

      it(`${branch.name}: has no taskId key outside a run`, async () => {
        const event = await judgedEvent(branch, (effect) => effect);
        expect(Object.hasOwn(event, "taskId")).toBe(false);
      });
    }

    it("a sub-agent's judge names the sub-agent's own task, not the parent's or its run id", async () => {
      const child = { ...childContext(parent, "sub"), taskId: "task-child" };
      for (const branch of branches) {
        const event = await judgedEvent(branch, (effect) =>
          effect.pipe(childRunScope(child), withRunScope(parent)),
        );
        expect(event.taskId).toBe("task-child");
      }
    });
  });
});
