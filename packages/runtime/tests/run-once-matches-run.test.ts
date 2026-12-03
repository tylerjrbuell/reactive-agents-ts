/**
 * `builder.runOnce(input)` has the same input and result types as
 * `agent.run(input)`: it accepts a `TaskInput` (plain text or typed content
 * parts) and returns the typed `object` when an output schema is set.
 *
 * The type assertions are checked by `tsc --noEmit` (package typecheck). The
 * runtime cases pin that a string still works, that an image part reaches the
 * provider request, and that `result.object` is present.
 */
import { afterEach, describe, expect, expectTypeOf, it } from "bun:test";
import { Layer, Schema } from "effect";
import type { ContentPart } from "@reactive-agents/core";
import {
  LLMService,
  TestLLMService,
  fallbackCapability,
  registerProbedCapability,
  _resetProbedRegistryForTesting,
  type CompletionRequest,
} from "@reactive-agents/llm-provider";
import { ReactiveAgents } from "../src/builder.js";
import type { AgentResult, ReactiveAgent, ReactiveAgentBuilder } from "../src/builder.js";
import type { TaskInput } from "../src/index.js";

const IMAGE: ContentPart = {
  type: "image",
  source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
};
const TEXT: ContentPart = { type: "text", text: "What is in this picture?" };

const capturingLayer = (captured: CompletionRequest[]): Layer.Layer<LLMService> => {
  const base = TestLLMService([{ text: "FINAL ANSWER: a cat" }]);
  return Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      complete: (r) => {
        captured.push(r);
        return base.complete(r);
      },
      stream: (r) => {
        captured.push(r);
        return base.stream(r);
      },
    }),
  );
};

/** True when any message in any captured request carries an image part. */
const sawImage = (captured: readonly CompletionRequest[]): boolean =>
  captured.some((r) =>
    r.messages.some(
      (m) => Array.isArray(m.content) && (m.content as readonly { type: string }[]).some((p) => p.type === "image"),
    ),
  );

afterEach(() => _resetProbedRegistryForTesting());

describe("runOnce matches run", () => {
  it("has run's input type and result type", () => {
    type Answer = { readonly answer: string };
    expectTypeOf<Parameters<ReactiveAgentBuilder<Answer>["runOnce"]>[0]>().toEqualTypeOf<TaskInput>();
    expectTypeOf<ReturnType<ReactiveAgentBuilder<Answer>["runOnce"]>>().toEqualTypeOf<
      ReturnType<ReactiveAgent<Answer>["run"]>
    >();
    expectTypeOf<ReturnType<ReactiveAgentBuilder<Answer>["runOnce"]>>().toEqualTypeOf<
      Promise<AgentResult & { object?: Answer }>
    >();
  });

  it("a string input still works", async () => {
    const result = await ReactiveAgents.create()
      .withName("once")
      .withTestScenario([{ text: "FINAL ANSWER: forty-two" }])
      .runOnce("What is six times seven?");
    expect(result.success).toBe(true);
    expect(result.output).toContain("forty-two");
  });

  it("an image part reaches the provider request", async () => {
    registerProbedCapability({ ...fallbackCapability("test", "seer"), source: "probe", supportsVision: true });
    const captured: CompletionRequest[] = [];
    const input: TaskInput = [TEXT, IMAGE];
    const result = await ReactiveAgents.create()
      .withName("once")
      .withProvider("test")
      .withModel("seer")
      .withReplayLLM(capturingLayer(captured))
      .runOnce(input);
    expect(result.success).toBe(true);
    expect(sawImage(captured)).toBe(true);
  });

  it("with an output schema, result.object is typed and present", async () => {
    const result = await ReactiveAgents.create()
      .withName("once")
      .withTestScenario([{ json: { answer: "forty-two" } }])
      .withOutputSchema(Schema.Struct({ answer: Schema.String }))
      .runOnce("q");
    expectTypeOf(result.object).toEqualTypeOf<{ readonly answer: string } | undefined>();
    expect(result.object).toEqual({ answer: "forty-two" });
  });
});
