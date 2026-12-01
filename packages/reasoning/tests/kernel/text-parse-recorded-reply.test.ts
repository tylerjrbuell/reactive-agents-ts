// Run: bun test packages/reasoning/tests/kernel/text-parse-recorded-reply.test.ts --timeout 15000
//
// N2 (coding-agent spike, wiki/Research/Harness-Reports/2026-11-30-coding-agent-spike.md):
// a model without native tool calling (`supportsToolCalling === false` ⇒
// TextParseDriver) replies in EXACTLY the taught `<tool_use>` grammar and the
// kernel took the markup as the final answer — run 01M8QKBDS9N42EHKYX8DKWKDT8
// (qwen2.5-coder:7b) ended `success` after one turn with a printed `grep` call
// as its output, zero tools executed.
//
// Root cause: runner.ts wired the ToolCallResolver only for FC-capable
// providers, so on the text-parse path the assistant-turn boundary
// (assistant-turn.ts) had no parser to run and every turn resolved `prose`.
// Fix: the one resolver is wired for every provider; it parses native calls
// first and the assistant's text against the run's tool surface, so both
// drivers resolve turns through the same boundary.
//
// These arms drive the REAL runKernel wiring with an incapable stub provider
// and the recorded reply verbatim; the kernel runs the real think phase once
// on the context the runner built.

import { describe, expect, it } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { EventBusLive } from "@reactive-agents/core";
import { LLMService } from "@reactive-agents/llm-provider";
import { runKernel } from "../../src/kernel/loop/runner.js";
import { handleThinking } from "../../src/kernel/capabilities/reason/think.js";
import {
  transitionState,
  type KernelInput,
  type KernelState,
  type ThoughtKernel,
} from "../../src/kernel/state/kernel-state.js";
import type { ToolCallSpec } from "@reactive-agents/tools";
import { resolutionDispatches, type AssistantTurn } from "../../src/kernel/capabilities/reason/assistant-turn.js";

/** The model reply recorded in trace 01M8QKBDS9N42EHKYX8DKWKDT8, verbatim. */
const RECORDED_REPLY =
  "To find where the discount for 'gold' tier customers is computed and its numeric value, we can use the `grep` tool to search for relevant keywords in the codebase. Let's start by searching for \"gold tier\" and \"discount\" in the codebase.\n\n<tool_use>\ntool: grep\npattern: \"gold tier.*discount\"\npath: .\ncaseSensitive: false\nmaxMatches: 10\n</tool_use>";

const TASK =
  "Where in this codebase is the discount for 'gold' tier customers computed, and what is its numeric value? Name the file and the function. Do not modify any files.";

/** The tool surface the recorded run resolved (tool-surface-resolved, seq 19). */
const SPIKE_TOOLS = [
  { name: "file-read", description: "Read a file.", parameters: [
    { name: "path", type: "string", required: true },
    { name: "encoding", type: "string" },
  ] },
  { name: "list-directory", description: "List a directory.", parameters: [
    { name: "path", type: "string" },
  ] },
  { name: "file-write", description: "Write a file.", parameters: [
    { name: "path", type: "string", required: true },
    { name: "content", type: "string", required: true },
    { name: "encoding", type: "string" },
  ] },
  { name: "file-edit", description: "Edit a file.", parameters: [
    { name: "path", type: "string", required: true },
    { name: "oldText", type: "string", required: true },
    { name: "newText", type: "string", required: true },
    { name: "replaceAll", type: "boolean" },
  ] },
  { name: "grep", description: "Search file contents.", parameters: [
    { name: "pattern", type: "string", required: true },
    { name: "path", type: "string" },
    { name: "glob", type: "string" },
    { name: "caseSensitive", type: "boolean" },
    { name: "maxMatches", type: "number" },
  ] },
];

/** A provider WITHOUT native tool calling that streams `content` for every request. */
function incapableLLM(content: string): Layer.Layer<LLMService> {
  const usage = { inputTokens: 472, outputTokens: 91, totalTokens: 563, estimatedCost: 0 };
  return Layer.succeed(LLMService, {
    complete: () =>
      Effect.succeed({ content, stopReason: "end_turn", usage, model: "qwen2.5-coder:7b" }) as never,
    stream: () =>
      Effect.succeed(
        Stream.fromIterable([
          { type: "text_delta", text: content },
          { type: "content_complete", content },
          { type: "usage", usage },
        ]) as never,
      ),
    completeStructured: () => Effect.succeed({ ok: true }) as never,
    embed: () => Effect.succeed([]),
    countTokens: () => Effect.succeed(0),
    getModelConfig: () => Effect.succeed({} as never),
    getStructuredOutputCapabilities: () => Effect.succeed({} as never),
    capabilities: () =>
      Effect.succeed({
        supportsToolCalling: false,
        supportsStreaming: true,
        supportsStructuredOutput: false,
        supportsLogprobs: false,
      }),
  } as never);
}

/**
 * Run the real runner wiring; the kernel runs ONE real think turn on the
 * context the runner built, records the resulting state, then ends the loop.
 */
async function firstThinkTurn(reply: string): Promise<{ readonly turn: KernelState; readonly mode: string }> {
  const sink: { turn?: KernelState; mode?: string } = {};
  const kernel: ThoughtKernel = (state, context) =>
    Effect.gen(function* () {
      if (sink.turn === undefined) {
        sink.mode = context.toolCallingDriver.mode;
        sink.turn = yield* handleThinking(state, context);
      }
      return transitionState(state, { status: "done", output: "end", iteration: state.iteration + 1 });
    });
  const input: KernelInput = { task: TASK, availableToolSchemas: SPIKE_TOOLS, modelId: "qwen2.5-coder:7b" };
  await Effect.runPromise(
    runKernel(kernel, input, { maxIterations: 8, strategy: "reactive", kernelType: "reactive" }).pipe(
      Effect.provide(Layer.merge(incapableLLM(reply), EventBusLive)),
    ),
  );
  if (sink.turn === undefined || sink.mode === undefined) throw new Error("kernel never ran a think turn");
  return { turn: sink.turn, mode: sink.mode };
}

describe("resolutionDispatches: which turns the resolver's verdict drives", () => {
  const resolved = (disposition: AssistantTurn["meta"]["disposition"]): AssistantTurn => ({
    meta: { disposition, consumedSpans: [], callIds: [], deliverableText: "", source: "text", dialect: "pseudo-code" },
    resolution: { result: { _tag: "final_answer", content: "x" }, dialect: "none" },
  });

  it("native FC: every resolved turn dispatches, prose included", () => {
    expect(resolutionDispatches(resolved("prose"), "native-fc")).toBe(true);
    expect(resolutionDispatches(resolved("calls"), "native-fc")).toBe(true);
  });

  it("text-parse: printed calls (resolved or unresolved) dispatch; prose keeps the oracle path", () => {
    expect(resolutionDispatches(resolved("calls"), "text-parse")).toBe(true);
    expect(resolutionDispatches(resolved("mixed"), "text-parse")).toBe(true);
    expect(resolutionDispatches(resolved("unresolved"), "text-parse")).toBe(true);
    expect(resolutionDispatches(resolved("prose"), "text-parse")).toBe(false);
  });

  it("no resolver wired: nothing dispatches through the resolver branch", () => {
    const bare: AssistantTurn = { meta: resolved("calls").meta };
    expect(resolutionDispatches(bare, "native-fc")).toBe(false);
  });
});

describe("N2: text-parse path executes the taught <tool_use> markup (recorded qwen2.5-coder reply)", () => {
  it("the recorded reply becomes a pending grep call, never the final answer", async () => {
    const { turn, mode } = await firstThinkTurn(RECORDED_REPLY);
    expect(mode).toBe("text-parse");
    expect(turn.status).toBe("acting");
    expect(turn.output ?? null).toBeNull();
    const pending = (turn.meta.pendingNativeToolCalls ?? []) as readonly ToolCallSpec[];
    expect(pending.map((c) => c.name)).toEqual(["grep"]);
    expect(String(pending[0]?.arguments.pattern)).toContain("gold tier.*discount");
    expect(pending[0]?.arguments.path).toBe(".");
  });

  it("the thought step's deliverable view drops the consumed markup", async () => {
    const { turn } = await firstThinkTurn(RECORDED_REPLY);
    const thought = turn.steps.filter((s) => s.type === "thought").at(-1);
    const meta = thought?.metadata?.assistantTurn;
    expect(meta?.disposition).toBe("mixed");
    expect(meta?.source).toBe("text");
    expect(meta?.deliverableText).not.toContain("<tool_use>");
    expect(meta?.deliverableText).toContain("gold");
  });

  it("a prose answer with no markup still terminates on the text-parse path", async () => {
    const prose =
      "The gold tier discount is computed in src/pricing/discounts.ts by the function tierDiscount, and its value is 0.15 (15%).";
    const { turn, mode } = await firstThinkTurn(prose);
    expect(mode).toBe("text-parse");
    expect(turn.status).toBe("done");
    expect(turn.meta.pendingNativeToolCalls ?? []).toEqual([]);
    expect(turn.output ?? "").toContain("0.15");
  });
});
