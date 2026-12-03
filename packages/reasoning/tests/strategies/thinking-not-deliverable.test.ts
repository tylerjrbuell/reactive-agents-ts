// Run: bun test packages/reasoning/tests/strategies/thinking-not-deliverable.test.ts --timeout 20000
//
// Run 01M75SJ5SXXHSA63BKXM2R2P77 (mimo-v2.6 on Ollama, plan-execute-reflect):
// the planner returned one analysis step, the generation call came back with
// EMPTY content and 398 chars of provider-separated thinking ("Let me list
// the workspace..."), and the run shipped that thinking as a succeeded answer.
// Cause: deliverable call sites extracted text with `extractThinkingSafeContent`,
// whose fallback chain returns the thinking when content is empty.
//
// Pins:
//   (a) `extractDeliverableContent` strips think tags and never returns thinking;
//   (b) plan-execute's single-analysis path: thinking-only generation is not a
//       completed answer and the thinking text is not the output;
//   (c) the same run's Cortex view read "structured-output-native" as its
//       strategy: the planner's structured-output sub-call published that
//       label on ReasoningStepCompleted. Every step event now names the
//       strategy that ran.
//
// RED-ON-CUT (shown during the mission, then restored): route single-analysis.ts
// back to `extractThinkingSafeContent` → (b) fails (output === the thinking);
// drop `strategy:` from the planner call in plan-execute.ts → (c) fails;
// make tree-of-thought return its best candidate when Phase 2 has no output
// → (d) fails (output === the thinking-derived candidate).
import { describe, it, expect } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { EventBus, EventBusLive } from "@reactive-agents/core";
import { LLMService, TestLLMService, type CompletionRequest, type StreamEvent } from "@reactive-agents/llm-provider";
import { executePlanExecute } from "../../src/strategies/plan-execute.js";
import { executeReactive } from "../../src/strategies/reactive.js";
import { executeTreeOfThought } from "../../src/strategies/tree-of-thought.js";
import { defaultReasoningConfig } from "../../src/types/config.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { extractDeliverableContent } from "../../src/kernel/utils/stream-parser.js";

const THINKING =
  "The user wants me to read notes.txt in the workspace and reply with the launch code only. Let me check the workspace.";

describe("model thinking never becomes the deliverable", () => {
  it("(a) extractDeliverableContent: content only, think tags stripped, no thinking fallback", () => {
    expect(extractDeliverableContent({ content: "", thinking: THINKING })).toBe("");
    expect(extractDeliverableContent({ content: `<think>${THINKING}</think>` })).toBe("");
    expect(extractDeliverableContent({ content: `<think>${THINKING}` })).toBe("");
    expect(extractDeliverableContent({ content: "<think>scratch</think>\nThe code is 7741.", thinking: THINKING })).toBe(
      "The code is 7741.",
    );
  });

  it("(b) plan-execute single-analysis: thinking-only generation is not a completed answer", async () => {
    const inner = TestLLMService([
      {
        match: "planning agent",
        text: JSON.stringify({
          steps: [{ title: "Read launch notes", instruction: "Read notes.txt to obtain the launch code.", type: "analysis" }],
        }),
      },
      { text: "unused" },
    ]);
    // Ollama `think: true` shape: the answer channel is empty, the reasoning
    // arrives in the provider-separated `thinking` field.
    const thinkingOnly: typeof LLMService.Service = {
      ...inner,
      complete: ((req: Parameters<typeof inner.complete>[0]) =>
        inner.complete(req).pipe(
          Effect.map((r) => ({ ...r, content: "", thinking: THINKING })),
        )) as typeof inner.complete,
    };
    const result = await Effect.runPromise(
      provideTestEnvelope(
        executePlanExecute({
          taskDescription: "Read notes.txt in the workspace and reply with the launch code only.",
          taskType: "simple",
          memoryContext: "",
          availableTools: [] as string[],
          config: defaultReasoningConfig,
        }).pipe(Effect.provide(Layer.succeed(LLMService, LLMService.of(thinkingOnly)))),
      ),
    );
    const output = typeof result.output === "string" ? result.output : "";
    expect(output).not.toContain("Let me check the workspace");
    expect(result.status).not.toBe("completed");
  }, 20000);

  it("(c) the planner's structured-output sub-call publishes the run's strategy, not its own", async () => {
    const llm = TestLLMService([
      {
        match: "planning agent",
        text: JSON.stringify({
          steps: [{ title: "Answer", instruction: "Give the launch code.", type: "analysis" }],
        }),
      },
      { text: "7741" },
    ]);
    const strategies = new Set<string>();
    await Effect.runPromise(
      provideTestEnvelope(
        Effect.gen(function* () {
          const eb = yield* EventBus;
          yield* eb.on("ReasoningStepCompleted", (event) =>
            Effect.sync(() => {
              strategies.add(event.strategy);
            }),
          );
          return yield* executePlanExecute({
            taskDescription: "Reply with the launch code only.",
            taskType: "simple",
            memoryContext: "",
            availableTools: [] as string[],
            config: defaultReasoningConfig,
          });
        }).pipe(Effect.provide(Layer.mergeAll(Layer.succeed(LLMService, llm), EventBusLive))),
      ),
    );
    expect([...strategies]).toEqual(["plan-execute-reflect"]);
  }, 20000);

  it("(d) tree-of-thought: thinking-only candidates and execution do not ship thinking as the answer", async () => {
    // ToT's expansion read rescues candidates from <think> (value parsing: they
    // only steer Phase 2 as "Selected Approach"). The answer is always Phase 2's
    // react kernel; its thinking-only turn must not become a succeeded output.
    const candidateThinking =
      "1. Let me check the workspace for notes.txt\n2. Let me read notes.txt directly";
    const llm = TestLLMService([
      { match: "Generate exactly", text: `<think>${candidateThinking}</think>` },
      { match: "Rate each", text: "1: 0.8\n2: 0.7" },
      { match: "Selected Approach", text: "<think>The user wants me to read the notes. Let me check the workspace.</think>" },
    ]);
    const result = await Effect.runPromise(
      provideTestEnvelope(
        executeTreeOfThought({
          taskDescription: "Read notes.txt in the workspace and reply with the launch code only.",
          taskType: "query",
          memoryContext: "",
          availableTools: [] as string[],
          config: {
            ...defaultReasoningConfig,
            strategies: {
              ...defaultReasoningConfig.strategies,
              treeOfThought: { breadth: 2, depth: 1, pruningThreshold: 0.3, skipBfsForTrivial: false },
            },
          },
        }).pipe(Effect.provide(Layer.succeed(LLMService, llm))),
      ),
    );
    const output = typeof result.output === "string" ? result.output : "";
    expect(output).not.toContain("Let me check the workspace");
    expect(output).not.toContain("The user wants me");
    expect(result.status).not.toBe("completed");
  }, 20000);

  // Run 01M8WDC8TYVHB07XSREC5WT7ZP (gemma4:e4b on Ollama, reactive, streamed):
  // iterations 3-6 returned 0 content chars and 1.5-3K chars of provider
  // thinking at end_turn with no tool call. The kernel took the thinking as the
  // thought, the no-tool-call exit proposed it, the exit gate let it through
  // after two denials, and the thinking shipped as result.output.
  //
  // RED-ON-CUT (shown during the mission, then restored): in
  // normalize-think-response.ts restore `cleanContent || providerThinking ||
  // rawThought` as the thought fallback → (e) fails (output === the thinking).
  it("(e) reactive kernel: a model that only ever returns thinking at end_turn ships no answer and does not succeed", async () => {
    const thinkingOnly =
      "The user wants me to read notes.txt in the workspace and reply with the launch code only. " +
      "I should check the workspace before answering anything.\n\n" +
      "Let me check the workspace. I am not sure the file exists, so I will look for it first and then read it carefully.";
    const base = TestLLMService([{ text: "unused" }]);
    const requests: CompletionRequest[] = [];
    const events: StreamEvent[] = [
      { type: "thinking_delta", thinking: thinkingOnly },
      { type: "content_complete", content: "", stopReason: "end_turn", thinking: thinkingOnly },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 400, totalTokens: 410, estimatedCost: 0 } },
    ];
    const llm: typeof LLMService.Service = {
      ...base,
      complete: ((req: CompletionRequest) =>
        Effect.map(base.complete(req), (r) => ({ ...r, content: "", stopReason: "end_turn" as const, thinking: thinkingOnly }))) as typeof base.complete,
      stream: (req: CompletionRequest) => {
        requests.push(req);
        return Effect.succeed(Stream.fromIterable(events));
      },
    };
    const answers: string[] = [];
    const recordingBus: EventBus["Type"] = {
      publish: (event) =>
        Effect.sync(() => {
          if (event._tag === "FinalAnswerProduced") answers.push(event.answer);
        }),
      subscribe: () => Effect.succeed(() => {}),
      on: () => Effect.succeed(() => {}),
    };
    const result = await Effect.runPromise(
      provideTestEnvelope(
        executeReactive({
          taskDescription: "Read notes.txt in the workspace and reply with the launch code only.",
          taskType: "query",
          memoryContext: "",
          availableTools: [] as string[],
          config: {
            ...defaultReasoningConfig,
            strategies: { ...defaultReasoningConfig.strategies, reactive: { maxIterations: 6, temperature: 0.7 } },
          },
        }).pipe(
          Effect.provide(Layer.mergeAll(Layer.succeed(LLMService, LLMService.of(llm)), Layer.succeed(EventBus, recordingBus))),
        ),
      ),
    );
    const output = typeof result.output === "string" ? result.output : JSON.stringify(result.output ?? "");
    expect(output).not.toContain("Let me check the workspace");
    expect(output).not.toContain("The user wants me");
    for (const answer of answers) {
      expect(answer).not.toContain("Let me check the workspace");
      expect(answer).not.toContain("The user wants me");
    }
    expect(result.status).not.toBe("completed");
    const outcome = (result.metadata as { extensions?: { terminalOutcome?: { success?: boolean } } }).extensions?.terminalOutcome;
    expect(outcome?.success).not.toBe(true);
    // Bounded recovery: one retry with thinking off, then the run ends.
    expect(requests.length).toBeLessThanOrEqual(3);
    expect(requests.some((r) => r.thinking === false)).toBe(true);
  }, 20000);
});
