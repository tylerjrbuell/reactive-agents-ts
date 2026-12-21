// Run: bun test packages/reasoning/tests/kernel/seam-harness-loop1-pins.test.ts --timeout 20000
//
// Item 173 regression pins (real Dec 19-20 Cortex/harness traces):
//   1. harness:answer-turn-tool-call (01MA8SPFG23ZJHV289MF93XVZJ shape):
//      tool attempts failed (hasMaterial: false), loop_resolution granted an
//      answer turn (tools withheld), the model emitted a tool call (refused),
//      and the next loop_resolution proposal exited loop_graceful with NO
//      re-ask. Re-ask ONCE with plain-text-only guidance; a second slip still
//      accepts the loop_graceful failure.
//   2. harness:stall-after-work (01MAB0SCCV9WX5GC4EET8M1BNT shape):
//      real tool evidence gathered, advisory-only heuristic requested-action
//      items kept tools on the first stall_deliverable deny-once, and the
//      second stall_deliverable proposal handed off with failure without ever
//      granting a tools-withheld answer turn to synthesize the evidence.
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { EventBusLive, harnessSynthesisDeliverable } from "@reactive-agents/core";
import { LLMService, TestLLMService, type LLMErrors, type StreamEvent, type TestTurn } from "@reactive-agents/llm-provider";
import { handleThinking } from "../../src/kernel/capabilities/reason/think.js";
import { answerTurnPending } from "../../src/kernel/capabilities/reason/answer-turn.js";
import { ANSWER_TURN_REASK_INSTRUCTION, WITHHELD_CALL_REFUSAL, answerTurnReaskDue } from "../../src/kernel/capabilities/reason/unresolved-tool-call.js";
import { proposeExit, type ExitProposer } from "../../src/kernel/loop/exit-gate.js";
import { openWork } from "../../src/kernel/loop/open-work.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeKernelContext, makeKernelInput, makeKernelState } from "../../src/testing/kernel-fixtures.js";
import type { KernelInput, KernelMessage, KernelState } from "../../src/kernel/state/kernel-state.js";
import type { ReasoningStep } from "../../src/types/index.js";

type Schema = NonNullable<KernelInput["availableToolSchemas"]>[number];

const CRYPTO: Schema = {
  name: "crypto-price",
  description: "get crypto price",
  parameters: [{ name: "coins", type: "string", description: "coins", required: true }],
  mutatesExternalState: false,
  effect: "read",
};
const SEARCH: Schema = {
  name: "web-search",
  description: "search the web",
  parameters: [{ name: "query", type: "string", description: "query", required: true }],
  mutatesExternalState: false,
  effect: "read",
};
const DELETE_RUN: Schema = {
  name: "create_autonomic",
  description: "create an autonomic task",
  parameters: [{ name: "name", type: "string", description: "name", required: true }],
};

async function think(state: KernelState, turn: TestTurn, input: KernelInput) {
  const seen = { tools: -1, wire: "" };
  const inner = TestLLMService([turn]);
  const llm = Layer.succeed(
    LLMService,
    LLMService.of({
      ...inner,
      stream: (request) => {
        seen.tools = request.tools?.length ?? 0;
        seen.wire = (request.systemPrompt ?? "") + JSON.stringify(request.messages);
        return inner.stream(request) as Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors>;
      },
    }),
  );
  const next = await Effect.runPromise(
    provideTestEnvelope(handleThinking(state, makeKernelContext({ input })).pipe(Effect.provide(llm))),
  );
  return { state: next, seen };
}

const propose = (
  state: KernelState,
  input: KernelInput,
  proposedBy: ExitProposer,
  reason: "loop_graceful" | "harness_deliverable" = "loop_graceful",
  maxIterations = 10,
) =>
  Effect.runPromise(
    proposeExit({
      state,
      proposal: {
        proposedBy,
        kind: "soft",
        reason,
        deliverable: harnessSynthesisDeliverable([], undefined, ""),
      },
      input,
      maxIterations,
      taskId: "t",
    }).pipe(Effect.provide(EventBusLive)),
  );

function failedAttemptsState(): KernelState {
  const messages: KernelMessage[] = [
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: CRYPTO.name, arguments: {} }] },
    { role: "tool_result", toolCallId: "c1", toolName: CRYPTO.name, content: "crypto-price was not run: missing coins", isError: true },
  ];
  const steps: ReasoningStep[] = [
    makeStep("action", "crypto-price({})", { toolUsed: CRYPTO.name } as never),
    makeStep("observation", "crypto-price was not run: missing coins", {
      observationResult: { success: false, toolName: CRYPTO.name, notExecuted: true },
    } as never),
  ];
  return makeKernelState({ messages, steps, iteration: 6, llmCalls: 6 });
}

function stalledWithAdvisoryOnlyState(): KernelState {
  const result = "Clearwater Beach is ranked one of the top beaches in Florida with soft white sand.";
  const messages: KernelMessage[] = [
    { role: "assistant", content: "", toolCalls: [{ id: "s1", name: SEARCH.name, arguments: { query: "Clearwater" } }] },
    { role: "tool_result", toolCallId: "s1", toolName: SEARCH.name, content: result },
  ];
  const steps: ReasoningStep[] = [
    makeStep("action", 'web-search({"query":"Clearwater"})', { toolUsed: SEARCH.name } as never),
    makeStep("observation", result, { observationResult: { success: true, toolName: SEARCH.name } } as never),
  ];
  return makeKernelState({
    messages,
    steps,
    toolsUsed: new Set([SEARCH.name]),
    iteration: 12,
    llmCalls: 12,
  });
}

describe("Item 173: harness:answer-turn-tool-call (loop_graceful after failed attempts)", () => {
  it("re-asks once with tools withheld and plain-text instruction when answer turn slips after failed tool attempts", async () => {
    const input = makeKernelInput({
      task: "Get current BTC and ETH prices and summarize them.",
      availableToolSchemas: [CRYPTO],
      allToolSchemas: [CRYPTO],
      harness: { budgetAnswerTurn: true },
    });
    const firstGate = await propose(failedAttemptsState(), input, "loop_resolution", "loop_graceful", 10);
    expect(firstGate.decision).toBe("deny-once");
    expect(answerTurnPending(firstGate.state)).toBe(true);

    const slipped = await think(firstGate.state, { toolCalls: [{ name: CRYPTO.name, args: { coins: "bitcoin" } }] }, input);
    expect(slipped.seen.tools).toBe(0);
    expect(slipped.state.steps.some((s) => s.type === "observation" && s.content === WITHHELD_CALL_REFUSAL)).toBe(true);
    expect(answerTurnReaskDue(slipped.state.steps)).toBe(true);

    // Next loop_resolution stop: before fix this returned "accept" (loop_graceful failure) with no re-ask.
    const reask = await propose(slipped.state, input, "loop_resolution", "loop_graceful", 10);
    expect(reask.decision).toBe("deny-once");
    expect(answerTurnPending(reask.state)).toBe(true);

    const final = await think(
      reask.state,
      { text: "I could not retrieve live crypto prices because the crypto-price tool calls failed without required parameters." },
      input,
    );
    expect(final.seen.tools).toBe(0);
    expect(final.seen.wire).toContain(ANSWER_TURN_REASK_INSTRUCTION);
    expect(final.state.status).toBe("done");
  }, 20000);

  it("falls back to accept (loop_graceful failure) if the re-ask turn also slips into a tool call", async () => {
    const input = makeKernelInput({
      task: "Get current BTC and ETH prices and summarize them.",
      availableToolSchemas: [CRYPTO],
      allToolSchemas: [CRYPTO],
      harness: { budgetAnswerTurn: true },
    });
    const firstGate = await propose(failedAttemptsState(), input, "loop_resolution", "loop_graceful", 10);
    const slipped1 = await think(firstGate.state, { toolCalls: [{ name: CRYPTO.name, args: { coins: "bitcoin" } }] }, input);
    const reask = await propose(slipped1.state, input, "loop_resolution", "loop_graceful", 10);
    expect(reask.decision).toBe("deny-once");

    const slipped2 = await think(reask.state, { toolCalls: [{ name: CRYPTO.name, args: { coins: "ethereum" } }] }, input);
    expect(answerTurnReaskDue(slipped2.state.steps)).toBe(false);

    const end = await propose(slipped2.state, input, "loop_resolution", "loop_graceful", 10);
    expect(end.decision).toBe("accept");
  }, 20000);
});

describe("Item 173: harness:stall-after-work (stall_deliverable after advisory-only deny-once)", () => {
  it("grants one tools-withheld answer turn on the second stall stop when only heuristic requested-action items remain", async () => {
    const input = makeKernelInput({
      task: "Summarize Clearwater Beach. Create an autonomic schedule for it.",
      availableToolSchemas: [SEARCH, DELETE_RUN],
      allToolSchemas: [SEARCH, DELETE_RUN],
      harness: { budgetAnswerTurn: true },
    });
    const start = stalledWithAdvisoryOnlyState();
    const work = openWork(start, input, "");
    expect(work.length).toBeGreaterThan(0);
    expect(work.every((w) => w.source === "requested-action" && w.basis === "heuristic")).toBe(true);

    // First stall stop keeps tools offered (advisory item exists).
    const first = await propose(start, input, "stall_deliverable", "harness_deliverable", 28);
    expect(first.decision).toBe("deny-once");
    expect(answerTurnPending(first.state)).toBe(false);

    // Second stall stop: before fix this returned "handoff" (status=failed) without ever giving an answer turn.
    const second = await propose(first.state, input, "stall_deliverable", "harness_deliverable", 28);
    expect(second.decision).toBe("deny-once");
    expect(answerTurnPending(second.state)).toBe(true);

    // Answer turn synthesizes gathered evidence in plain text with tools withheld.
    const final = await think(
      second.state,
      { text: "Clearwater Beach is ranked among Florida's top beaches for its soft white sand, based on the web search results." },
      input,
    );
    expect(final.seen.tools).toBe(0);
    expect(final.state.status).toBe("done");

    // Control: a third stall stop after the answer turn was already granted hands off cleanly.
    const third = await propose(second.state, input, "stall_deliverable", "harness_deliverable", 28);
    expect(third.decision).toBe("handoff");
    expect(third.state.status).toBe("failed");
  }, 20000);
});
