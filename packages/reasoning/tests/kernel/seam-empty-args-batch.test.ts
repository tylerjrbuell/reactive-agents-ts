// Run: bun test packages/reasoning/tests/kernel/seam-empty-args-batch.test.ts --timeout 20000
//
// Empty-arg `{}` tool calls pass through the tool gate directly to normal tool
// validation, returning a crisp 1-line validation ToolResult without deadlocking
// or aborting on a synthetic empty-args gate refusal.
import { describe, it, expect } from "bun:test";
import { Effect, Layer, Ref } from "effect";
import { TestLLMServiceLayer, type TestTurn } from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import { makeObservableLLM } from "../../src/kernel/observable-llm.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import type { KernelInput, KernelMessage } from "../../src/kernel/state/kernel-state.js";

const SHELL: ToolSchema = {
  name: "shell-execute",
  description: "Run an allowed shell command",
  parameters: [{ name: "command", type: "string", required: true }],
};

type GuardEvent = Extract<AgentEvent, { _tag: "GuardFiredEmitted" }>;

const resultFor = (messages: readonly KernelMessage[], id: string) =>
  messages.find((m): m is Extract<KernelMessage, { role: "tool_result" }> => m.role === "tool_result" && m.toolCallId === id);

describe("empty-arg {} calls pass through to normal tool validation without deadlocking", () => {
  it("routes {} to ToolService validation and returns a crisp 1-line validation ToolResult so the model recovers", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const tools = mockToolServiceLayer({
      execute: (req) => {
        const args = ((req as { arguments?: Record<string, unknown>; args?: Record<string, unknown> }).arguments ?? req.args ?? {}) as Record<string, unknown>;
        calls.push({ name: req.toolName, args });
        if (typeof args.command !== "string" || args.command.length === 0) {
          return Effect.fail(new Error('Missing required parameter "command" for tool "shell-execute"'));
        }
        return Effect.succeed({ success: true, result: "README.md\npackage.json" });
      },
    });
    const turns: TestTurn[] = [
      { toolCall: { id: "c1", name: "shell-execute", args: {} } },
      { match: 'Missing required parameter "command"', toolCall: { id: "c2", name: "shell-execute", args: { command: "ls" } } },
      { text: "FINAL ANSWER: listed README.md and package.json." },
    ];
    const input: KernelInput = { task: "List repo files", availableToolSchemas: [SHELL] };

    const { pass, events } = await Effect.runPromise(
      Effect.gen(function* () {
        const log = yield* Ref.make<AgentEvent[]>([]);
        const bus = yield* EventBus;
        yield* bus.subscribe((ev) => Ref.update(log, (xs) => [...xs, ev]));
        const pass = yield* runPass(reactKernel, input, { maxIterations: 6, strategy: "reactive", kernelType: "react", taskId: "empty-args-validation" });
        return { pass, events: yield* Ref.get(log) };
      }).pipe(Effect.provide(Layer.mergeAll(makeObservableLLM().pipe(Layer.provide(TestLLMServiceLayer(turns))), tools, EventBusLive))),
    );

    // No synthetic empty-args tool-gate refusal fired.
    const emptyArgsRefusals = events.filter(
      (e): e is GuardEvent =>
        e._tag === "GuardFiredEmitted" &&
        e.guard === "tool-gate" &&
        (e.metadata as { kind?: string } | undefined)?.kind === "empty-args",
    );
    expect(emptyArgsRefusals).toHaveLength(0);

    // Both calls reached ToolService: first got a crisp validation error, second succeeded.
    expect(calls).toEqual([
      { name: "shell-execute", args: {} },
      { name: "shell-execute", args: { command: "ls" } },
    ]);
    const c1Result = resultFor(pass.messages, "c1");
    expect(c1Result).toBeDefined();
    expect(c1Result!.content).toContain('Missing required parameter "command"');
    expect(c1Result!.content.split("\n").length).toBeLessThanOrEqual(2);
    expect(pass.state.status).toBe("done");
    expect(pass.output).toContain("README.md");
  }, 20000);
});
