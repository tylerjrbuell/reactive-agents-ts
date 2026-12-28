// Run: bun test packages/reasoning/tests/kernel/explicit-contract-terminal-authority.test.ts --timeout 20000
//
// Catalyst 2.0 Wave B-2: single deterministic explicit-contract terminal authority.
// Pins:
//   1. Happy-path single-pass termination emits zero `terminal_status_override` events.
//   2. Explicit contract enforcement: declared `requiredTools`, bounded model denial
//      (no infinite loop), `fabricationGuard: "block"`, and explicit `verifyCommand`.
//   3. Prose answers and forced-finish terminals are never blocked or re-minted by
//      heuristic prose gates (`looksLikeSuccessClaim`, continuation-intent, open-work).
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Ref } from "effect";
import {
  EventBus,
  EventBusLive,
  modelSynthesisDeliverable,
  type AgentEvent,
} from "@reactive-agents/core";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { executeReactive } from "../../src/strategies/reactive.js";
import { defaultReasoningConfig } from "../../src/types/config.js";
import { buildRunEnvelope, provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { proposeExit, outstandingItems } from "../../src/kernel/loop/exit-gate.js";
import { NO_TOOL_EVIDENCE } from "../../src/kernel/capabilities/verify/requirement-state.js";
import { finalizeStrategyResult } from "../../src/kernel/capabilities/sense/finalize-result.js";
import { judgeActionGroundingAtTerminal } from "../../src/kernel/capabilities/sense/action-grounding-gate.js";
import { resolveHarnessConfig } from "../../src/harness-config.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import { makeKernelInput, makeKernelState } from "../../src/testing/kernel-fixtures.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import type { ReasoningStep } from "../../src/types/index.js";

describe("Catalyst 2.0 Wave B-2 — single explicit-contract terminal authority", () => {
  it("happy-path single-pass termination completes cleanly with zero terminal_status_override events", async () => {
    const events: AgentEvent[] = [];
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.subscribe((ev) => Effect.sync(() => { events.push(ev); }));
        return yield* executeReactive({
          taskDescription: "What is 6 * 7?",
          taskType: "query",
          memoryContext: "",
          availableTools: [],
          availableToolSchemas: [],
          config: defaultReasoningConfig,
          maxIterations: 4,
        } as never);
      }).pipe(
        Effect.provide(Layer.mergeAll(TestLLMServiceLayer([{ text: "FINAL ANSWER: 42." }]), EventBusLive)),
        provideTestEnvelope,
      ),
    );

    expect(result.status).toBe("completed");
    expect(String(result.output ?? "")).toContain("42");
    const overrides = events.filter(
      (e) => e._tag === "GuardFiredEmitted" && e.guard === "terminal_status_override",
    );
    expect(overrides).toEqual([]);
  }, 15000);

  it("explicit requiredTools: denies when uncalled, accepts once called, and bounds repeated model denials", async () => {
    const input = makeKernelInput({
      task: "Read config.json and summarize it.",
      requiredTools: ["file-read"],
    });
    const answer = "The config enables caching and sets timeout to 5000ms.";
    const propose = (steps: ReasoningStep[], llmCalls: number) =>
      Effect.runPromise(
        proposeExit({
          state: makeKernelState({ llmCalls, iteration: llmCalls, steps }),
          proposal: {
            proposedBy: "model",
            kind: "soft",
            reason: "final_answer",
            deliverable: modelSynthesisDeliverable({ type: "thought", content: answer, iteration: llmCalls }),
          },
          input,
          maxIterations: 8,
          taskId: "b2-required",
        }).pipe(Effect.provide(EventBusLive)),
      );

    // Uncalled required tool -> denied
    const d1 = await propose([makeStep("thought", answer)], 1);
    expect(d1.decision).toBe("deny");
    expect(d1.state.steps.at(-1)?.metadata?.exitGate?.outstanding).toContain("call the `file-read` tool");

    // Second refusal without tool call -> still denied once more
    const d2 = await propose([...d1.state.steps, makeStep("thought", answer)], 2);
    expect(d2.decision).toBe("deny");

    // Third attempt without calling tool -> bounded release (handoff, never infinite loop)
    const d3 = await propose([...d2.state.steps, makeStep("thought", answer)], 3);
    expect(d3.decision).toBe("handoff");
    expect(d3.state.status).toBe("failed");

    // Once required tool actually succeeded -> accepted immediately
    const obs = makeStep("observation", '{"cache":true,"timeout":5000}', {
      observationResult: makeObservationResult("file-read", true, '{"cache":true,"timeout":5000}'),
    });
    const accepted = await Effect.runPromise(
      proposeExit({
        state: makeKernelState({
          llmCalls: 2,
          iteration: 2,
          steps: [obs, makeStep("thought", answer)],
          evidence: {
            ...NO_TOOL_EVIDENCE,
            successfulCounts: { "file-read": 1 },
            attemptedCounts: { "file-read": 1 },
            substantive: true,
          },
        }),
        proposal: {
          proposedBy: "model",
          kind: "soft",
          reason: "final_answer",
          deliverable: modelSynthesisDeliverable({ type: "thought", content: answer, iteration: 2 }),
        },
        input,
        maxIterations: 8,
        taskId: "b2-required",
      }).pipe(Effect.provide(EventBusLive)),
    );
    expect(accepted.decision).toBe("accept");
    expect(accepted.state.status).toBe("done");
  });

  it("explicit fabricationGuard: 'block' enforces failure when declared requiredTools never ran", async () => {
    const result = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          strategy: "reactive",
          steps: [makeStep("thought", "I checked the metrics and everything is fine.")],
          output: "I checked the metrics and everything is fine.",
          status: "completed",
          start: Date.now(),
          totalTokens: 100,
          totalCost: 0,
          taskId: "b2-fab-block",
          requiredTools: ["metrics-fetch"],
          runLedger: [],
          repairCapabilities: { perIteration: true },
        }),
        buildRunEnvelope({ fabricationGuard: "block" }),
      ),
    );
    expect(result.status).toBe("failed");
    expect(result.output).toBe("");
    expect((result.metadata as { terminatedBy?: string }).terminatedBy).toBe("abstained");
  });

  it("explicit verifyCommand enforces non-zero exit and passes on exit 0", async () => {
    const writeStep = makeStep("observation", "wrote app.ts", {
      observationResult: makeObservationResult("file-write", true, "wrote app.ts"),
    });
    const baseArgs = {
      harness: resolveHarnessConfig({ verifyCommand: "bun test" }),
      task: "Fix app.ts",
      currentTurnText: undefined,
      output: "Fixed app.ts.",
      steps: [writeStep],
      ledger: undefined,
      toolsVisible: true,
      fenced: false,
      taskId: "b2-verify-cmd",
    };

    const failVerdict = await Effect.runPromise(
      judgeActionGroundingAtTerminal({
        ...baseArgs,
        runVerifyCommand: () => Effect.succeed({ ran: true, exitCode: 1, detail: "1 test failed" }),
      }).pipe(Effect.provide(EventBusLive)),
    );
    expect(failVerdict.failure).toBeDefined();
    expect(failVerdict.failure).toContain("bun test");

    const passVerdict = await Effect.runPromise(
      judgeActionGroundingAtTerminal({
        ...baseArgs,
        runVerifyCommand: () => Effect.succeed({ ran: true, exitCode: 0, detail: "all passed" }),
      }).pipe(Effect.provide(EventBusLive)),
    );
    expect(passVerdict.failure).toBeUndefined();
  });

  it("prose answers with continuation-like wording or success claims are NOT blocked when no explicit contract is unmet", async () => {
    const proseAnswers = [
      "The report has been successfully sent to the team. No further action is required.",
      "Here is the summary. Next I will outline optional follow-ups if you want.",
      "I am unable to run external commands, so here is the exact manual checklist.",
    ];
    const input = makeKernelInput({
      task: "Summarize the deployment checklist.",
      availableToolSchemas: [
        { name: "file-write", description: "write file", parameters: [] },
      ],
    });

    for (const text of proseAnswers) {
      const state = makeKernelState({ iteration: 1, llmCalls: 1, steps: [makeStep("thought", text)] });
      const d = modelSynthesisDeliverable({ type: "thought", content: text, iteration: 1 });
      expect(outstandingItems(state, input, d)).toEqual([]);

      const disposed = await Effect.runPromise(
        proposeExit({
          state,
          proposal: { proposedBy: "model", kind: "soft", reason: "final_answer", deliverable: d },
          input,
          maxIterations: 5,
          taskId: "b2-prose-ok",
        }).pipe(Effect.provide(EventBusLive)),
      );
      expect(disposed.decision).toBe("accept");
      expect(disposed.state.status).toBe("done");
    }
  });

  it("forced-finish terminal with substantive prose is NOT re-minted to abstained or flagged with terminal_status_override", async () => {
    const events = await Effect.runPromise(Ref.make<AgentEvent[]>([]));
    const prose = "The analysis has been successfully completed: revenue grew 12% QoQ.";
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.subscribe((ev) => Ref.update(events, (xs) => [...xs, ev]));
        return yield* finalizeStrategyResult({
          strategy: "reactive",
          steps: [makeStep("thought", prose)],
          output: prose,
          status: "partial",
          start: Date.now(),
          totalTokens: 50,
          totalCost: 0,
          taskId: "b2-forced-finish",
          requiredTools: [],
          runLedger: [],
          repairCapabilities: { perIteration: true },
          toolsVisible: true,
          extraMetadata: { terminatedBy: "max_iterations", rawTerminatedBy: "max_iterations" },
        });
      }).pipe(Effect.provide(EventBusLive), provideTestEnvelope),
    );

    expect(result.status).toBe("partial");
    expect(result.output).toBe(prose);
    expect((result.metadata as { terminatedBy?: string }).terminatedBy).toBe("max_iterations");
    const recorded = await Effect.runPromise(Ref.get(events));
    expect(
      recorded.filter((e) => e._tag === "GuardFiredEmitted" && e.guard === "terminal_status_override"),
    ).toEqual([]);
  });

  it("end-to-end tool call followed by direct answer succeeds in 2 turns with zero overrides", async () => {
    const tools = mockToolServiceLayer({
      execute: () => Effect.succeed({ success: true, result: { status: "healthy", latencyMs: 12 } }),
      getTool: (name) => Effect.succeed({ name, description: "check health", parameters: [] }),
    });
    const events: AgentEvent[] = [];
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.subscribe((ev) => Effect.sync(() => { events.push(ev); }));
        return yield* executeReactive({
          taskDescription: "Check service health.",
          taskType: "query",
          memoryContext: "",
          availableTools: ["health-check"],
          availableToolSchemas: [{ name: "health-check", description: "check health", parameters: [] }],
          requiredTools: ["health-check"],
          config: defaultReasoningConfig,
          maxIterations: 4,
        } as never);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestLLMServiceLayer([
              { toolCall: { id: "c1", name: "health-check", args: {} } },
              { text: "FINAL ANSWER: The service is healthy with 12ms latency." },
            ]),
            tools,
            EventBusLive,
          ),
        ),
        provideTestEnvelope,
      ),
    );

    expect(result.status).toBe("completed");
    expect(String(result.output ?? "")).toContain("healthy");
    expect(
      events.filter((e) => e._tag === "GuardFiredEmitted" && e.guard === "terminal_status_override"),
    ).toEqual([]);
  }, 15000);
});
