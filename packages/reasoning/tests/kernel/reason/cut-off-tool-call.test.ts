// Run: bun test packages/reasoning/tests/kernel/reason/cut-off-tool-call.test.ts --timeout 20000
//
// A model reply cut off at the output budget while it was still writing a tool
// call's arguments. Trace 3861uq522ty49-cont-2f040d6c (hosted model, capability
// fallback, output budget 2000): iterations 28 and 30-33 were file writes with
// ~6 KB of arguments, each stopped at exactly 2000 output tokens. The provider
// reported tool_use, so the output budget was never raised; the partial call
// parsed to {} and the empty-arguments gate refused it five times with "it had
// no arguments", until the run ended stall_deliverable.
//
// Providers now report max_tokens for a cut-off reply even with tool calls
// (llm-provider 78d080327). The kernel must then:
//  (a) never run or refuse the partial call, and re-run the iteration with the
//      escalated output budget (escalatedOutputBudget), on a streamed reply and
//      on a complete() reply replayed as stream events (call input {});
//  (b) when the escalated call is cut off again, tell the model once, in its
//      next request, that the reply was cut off at N output tokens before the
//      tool arguments finished and to write the content in smaller parts.
//
// RED-ON-CUT (proven 2026-12-06, restored):
//  - consume-think-stream.ts: let tool_use_start overwrite a reported
//    max_tokens -> (a, stop reason first) fails (the partial call is refused).
//  - normalize-think-response.ts: drop the cut-off tool-call branch of Stage 2
//    -> (b) fails (the model gets "Resume directly ... mid-thought" instead).
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Ref, Stream } from "effect";
import {
  LLMService,
  TestLLMService,
  type CompletionRequest,
  type StreamEvent,
} from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { reactKernel } from "../../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../../src/kernel/loop/run-pass.js";
import { mockToolServiceLayer } from "../../../src/testing/tool-service-mock.js";
import { escalatedOutputBudget } from "../../../src/kernel/llm-gateway.js";
import type { ToolSchema } from "../../../src/kernel/capabilities/attend/tool-formatting.js";
import type { KernelInput } from "../../../src/kernel/state/kernel-state.js";

const SAVE: ToolSchema = {
  name: "save-document",
  description: "Save a document to a path",
  parameters: [
    { name: "path", type: "string", required: true },
    { name: "content", type: "string", required: true },
  ],
};

const LONG = "x".repeat(6000);
const PARTIAL_ARGS = `{"path":"notes.md","content":"${LONG.slice(0, 5000)}`;

type Shape = "stream" | "complete-replay" | "stop-first";

/** A reply cut off at the requested cap while writing save-document's arguments. */
function cutOff(req: CompletionRequest, id: string, shape: Shape): StreamEvent[] {
  const cap = req.maxTokens ?? 2000;
  const usage: StreamEvent = { type: "usage", usage: { inputTokens: 900, outputTokens: cap, totalTokens: 900 + cap, estimatedCost: 0 } };
  const start: StreamEvent = { type: "tool_use_start", id, name: SAVE.name };
  // A complete() reply could not parse the cut arguments: its call input is {}.
  const delta: StreamEvent = { type: "tool_use_delta", input: shape === "complete-replay" ? "{}" : PARTIAL_ARGS };
  const done: StreamEvent = { type: "content_complete", content: "", stopReason: "max_tokens" };
  return shape === "stop-first" ? [done, start, delta, usage] : [start, delta, done, usage];
}

function call(id: string, args: Record<string, unknown>): StreamEvent[] {
  return [
    { type: "tool_use_start", id, name: SAVE.name },
    { type: "tool_use_delta", input: JSON.stringify(args) },
    { type: "content_complete", content: "", stopReason: "tool_use" },
    { type: "usage", usage: { inputTokens: 900, outputTokens: 400, totalTokens: 1300, estimatedCost: 0 } },
  ];
}

const answer = (text: string): StreamEvent[] => [
  { type: "text_delta", text },
  { type: "content_complete", content: text, stopReason: "end_turn" },
  { type: "usage", usage: { inputTokens: 900, outputTokens: 20, totalTokens: 920, estimatedCost: 0 } },
];

const requestText = (req: CompletionRequest): string => `${req.systemPrompt ?? ""}\n${JSON.stringify(req.messages)}`;

type GuardEvent = Extract<AgentEvent, { _tag: "GuardFiredEmitted" }>;

async function run(script: readonly ((req: CompletionRequest) => StreamEvent[])[]) {
  const requests: CompletionRequest[] = [];
  const executed: { toolName: string; args?: unknown }[] = [];
  const base = TestLLMService([{ text: "FINAL ANSWER: saved notes.md" }]);
  const llm = Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      stream: (req: CompletionRequest) => {
        const i = requests.length;
        requests.push(req);
        const step = script[Math.min(i, script.length - 1)]!;
        return Effect.succeed(Stream.fromIterable(step(req)));
      },
    }),
  );
  const tools = mockToolServiceLayer({
    execute: (req) =>
      Effect.sync(() => {
        // The kernel sends `arguments` (tool-execution.ts); the mock type names `args`.
        executed.push({ toolName: req.toolName, args: "arguments" in req ? req.arguments : req.args });
        return { success: true, result: { saved: true } };
      }),
  });
  const input: KernelInput = { task: "Write notes.md with the full report.", availableToolSchemas: [SAVE] };
  const { pass, events } = await Effect.runPromise(
    Effect.gen(function* () {
      const log = yield* Ref.make<AgentEvent[]>([]);
      const bus = yield* EventBus;
      yield* bus.subscribe((ev) => Ref.update(log, (xs) => [...xs, ev]));
      const pass = yield* runPass(reactKernel, input, { maxIterations: 8, strategy: "reactive", kernelType: "react", taskId: "cut-off-tool-call" });
      return { pass, events: yield* Ref.get(log) };
    }).pipe(Effect.provide(Layer.mergeAll(llm, tools, EventBusLive))),
  );
  const refusals = events.filter((e): e is GuardEvent => e._tag === "GuardFiredEmitted" && e.guard === "tool-gate");
  return { pass, requests, executed, refusals };
}

const FULL = { path: "notes.md", content: LONG };

describe("a reply cut off inside a tool call's arguments", () => {
  for (const shape of ["stream", "complete-replay", "stop-first"] as const) {
    it(`(a, ${shape}) the partial call never runs or is refused; the iteration re-runs with the escalated output budget`, async () => {
      const { requests, executed, refusals, pass } = await run([
        (req) => cutOff(req, "c1", shape),
        () => call("c2", FULL),
        () => answer("FINAL ANSWER: saved notes.md"),
      ]);
      expect(refusals).toEqual([]);
      expect(executed).toHaveLength(1);
      expect(executed[0]!.args).toEqual(FULL);
      const first = requests[0]!.maxTokens ?? 0;
      expect(first).toBeGreaterThan(0);
      expect(requests[1]!.maxTokens).toBe(escalatedOutputBudget(first));
      // Nothing about the cut call reached the thread.
      expect(JSON.stringify(pass.messages)).not.toContain("not run");
      expect(JSON.stringify(pass.messages)).not.toContain('"c1"');
    }, 20000);
  }

  it("(b) still cut off at the escalated budget: one honest line naming the cut-off and token count, then smaller parts", async () => {
    const { requests, executed, refusals, pass } = await run([
      (req) => cutOff(req, "c1", "stream"),
      (req) => cutOff(req, "c2", "stream"),
      () => call("c3", { path: "notes.md", content: LONG.slice(0, 1000) }),
      () => answer("FINAL ANSWER: saved notes.md in parts"),
    ]);
    const escalated = requests[1]!.maxTokens ?? 0;
    expect(escalated).toBe(escalatedOutputBudget(requests[0]!.maxTokens ?? 0));
    const third = requestText(requests[2]!);
    expect(third).toContain(`Your reply was cut off at ${escalated} output tokens before the arguments of ${SAVE.name} finished`);
    expect(third).toContain("smaller parts");
    // The task stays in the request (the prose recovery turn replaced it at iteration 0).
    expect(third).toContain("Write notes.md with the full report.");
    expect(third).not.toContain("Pick up mid-thought");
    expect(third).not.toContain("no arguments");
    // The third call keeps the escalated budget (no new escalation).
    expect(requests[2]!.maxTokens).toBe(escalated);
    expect(refusals).toEqual([]);
    expect(executed.map((e) => e.toolName)).toEqual([SAVE.name]);
    expect(pass.status).not.toBe("failed");
  }, 20000);
});
