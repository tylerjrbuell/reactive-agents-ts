// Run: bun test packages/reasoning/tests/kernel/seam-empty-args-batch.test.ts --timeout 20000
//
// Empty-arg `{}` tool calls pass through the tool gate directly to normal tool
// validation, returning a crisp 1-line validation ToolResult without deadlocking
// or aborting on a synthetic empty-args gate refusal.
import { describe, it, expect } from "bun:test";
import { Effect, Layer, Ref, Stream } from "effect";
import { LLMService, TestLLMServiceLayer, type CompletionRequest, type StreamEvent, type TestTurn } from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import { makeObservableLLM } from "../../src/kernel/observable-llm.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import type { KernelInput, KernelMessage } from "../../src/kernel/state/kernel-state.js";
import { isEmptyArgsRecoveryTurn, refusalSteps } from "../../src/kernel/capabilities/decide/tool-call-refusals.js";
import { hashPromptPrefix } from "../../src/kernel/utils/prefix-hash.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";

const SHELL: ToolSchema = {
  name: "shell-execute",
  description: "Run an allowed shell command",
  parameters: [{ name: "command", type: "string", required: true }],
};

const DISCOVER_TOOLS: ToolSchema = {
  name: "discover-tools",
  description: "List available tools",
  parameters: [],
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

  it("isEmptyArgsRecoveryTurn is false on Turn 0, true after empty-{} missing-required-param or gate refusal, and self-retires after success", () => {
    expect(isEmptyArgsRecoveryTurn([])).toBe(false);

    const emptyAction = makeStep("action", 'shell-execute({})', {
      toolCall: { id: "c1", name: "shell-execute", arguments: {} },
    });
    const missingObs = makeStep("observation", 'Missing required parameter "command" for tool "shell-execute"', {
      toolCallId: "c1",
      observationResult: { toolName: "shell-execute", success: false, displayText: "Missing required parameter", category: "error" },
    });
    expect(isEmptyArgsRecoveryTurn([emptyAction, missingObs])).toBe(true);

    const nonEmptyAction = makeStep("action", 'shell-execute({"command":""})', {
      toolCall: { id: "c2", name: "shell-execute", arguments: { command: "" } },
    });
    const nonEmptyObs = makeStep("observation", 'Missing required parameter "command" for tool "shell-execute"', {
      toolCallId: "c2",
      observationResult: { toolName: "shell-execute", success: false, displayText: "Missing required parameter", category: "error" },
    });
    expect(isEmptyArgsRecoveryTurn([nonEmptyAction, nonEmptyObs])).toBe(false);

    const okAction = makeStep("action", 'shell-execute({"command":"ls"})', {
      toolCall: { id: "c3", name: "shell-execute", arguments: { command: "ls" } },
    });
    const okObs = makeStep("observation", "README.md", {
      toolCallId: "c3",
      observationResult: { toolName: "shell-execute", success: true, displayText: "README.md", category: "data" },
    });
    expect(isEmptyArgsRecoveryTurn([emptyAction, missingObs, okAction, okObs])).toBe(false);

    const gateRefusal = refusalSteps(
      [{ call: { id: "g1", name: "shell-execute", arguments: {} }, kind: "empty-args", reason: "empty arguments" }],
      0,
    );
    expect(isEmptyArgsRecoveryTurn(gateRefusal)).toBe(true);
    expect(isEmptyArgsRecoveryTurn([...gateRefusal, okAction, okObs])).toBe(false);
  });

  it("reactively sets toolChoice:'required' on immediate retry after empty-{} refusal on local/Ollama without touching Turn 0 or promptPrefixHash, and self-retires after valid call", async () => {
    const captured: Array<{ toolChoice: CompletionRequest["toolChoice"]; systemPrompt: string | undefined }> = [];
    let turnIdx = 0;
    const turnEvents: readonly (readonly StreamEvent[])[] = [
      [
        { type: "tool_use_start", id: "c1", name: "shell-execute" },
        { type: "tool_use_delta", input: "{}" },
        { type: "content_complete", content: "" },
        { type: "usage", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, estimatedCost: 0 } },
      ],
      [
        { type: "tool_use_start", id: "c2", name: "shell-execute" },
        { type: "tool_use_delta", input: JSON.stringify({ command: "ls" }) },
        { type: "content_complete", content: "" },
        { type: "usage", usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18, estimatedCost: 0 } },
      ],
      [
        { type: "text_delta", text: "FINAL ANSWER: README.md and package.json." },
        { type: "content_complete", content: "FINAL ANSWER: README.md and package.json." },
        { type: "usage", usage: { inputTokens: 14, outputTokens: 8, totalTokens: 22, estimatedCost: 0 } },
      ],
    ];
    const capturingLLM = Layer.succeed(LLMService, {
      complete: () => Effect.succeed({ content: "ok", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, estimatedCost: 0 }, model: "mimo-v2.6:latest" }) as never,
      stream: (req: CompletionRequest) => {
        captured.push({ toolChoice: req.toolChoice, systemPrompt: req.systemPrompt });
        const events = turnEvents[Math.min(turnIdx++, turnEvents.length - 1)]!;
        return Effect.succeed(Stream.fromIterable(events) as never);
      },
      completeStructured: () => Effect.succeed({ ok: true }) as never,
      embed: () => Effect.succeed([]),
      countTokens: () => Effect.succeed(0),
      getModelConfig: () => Effect.succeed({} as never),
      getStructuredOutputCapabilities: () => Effect.succeed({} as never),
      capabilities: () => Effect.succeed({ supportsToolCalling: true, supportsStreaming: true, supportsStructuredOutput: true, supportsLogprobs: false } as never),
    } as never);

    const tools = mockToolServiceLayer({
      execute: (req) => {
        const args = ((req as { arguments?: Record<string, unknown>; args?: Record<string, unknown> }).arguments ?? req.args ?? {}) as Record<string, unknown>;
        if (typeof args.command !== "string" || args.command.length === 0) {
          return Effect.fail(new Error('Missing required parameter "command" for tool "shell-execute"'));
        }
        return Effect.succeed({ success: true, result: "README.md\npackage.json" });
      },
    });

    const input: KernelInput = {
      task: "List repo files",
      availableToolSchemas: [SHELL],
      providerName: "ollama",
      modelId: "mimo-v2.6:latest",
    };

    const pass = await Effect.runPromise(
      runPass(reactKernel, input, { maxIterations: 6, strategy: "reactive", kernelType: "react", taskId: "empty-args-toolchoice" })
        .pipe(Effect.provide(Layer.mergeAll(capturingLLM, tools, EventBusLive))),
    );

    expect(pass.state.status).toBe("done");
    expect(captured.length).toBe(3);
    // Turn 0: untouched (never proactively forced)
    expect(captured[0]!.toolChoice).toBeUndefined();
    // Turn 1: reactive retry after empty-{} missing-required-param refusal
    expect(captured[1]!.toolChoice).toBe("required");
    // promptPrefixHash unchanged between Turn 0 and Turn 1
    expect(hashPromptPrefix(captured[1]!.systemPrompt)).toBe(hashPromptPrefix(captured[0]!.systemPrompt));
    // Turn 2: self-retired once the non-empty tool call succeeded
    expect(captured[2]!.toolChoice).toBeUndefined();
  }, 20000);

  it("does not force toolChoice:'required' on non-local cloud runs after empty-{} refusal", async () => {
    const captured: Array<CompletionRequest["toolChoice"]> = [];
    let turnIdx = 0;
    const turnEvents: readonly (readonly StreamEvent[])[] = [
      [
        { type: "tool_use_start", id: "c1", name: "shell-execute" },
        { type: "tool_use_delta", input: "{}" },
        { type: "content_complete", content: "" },
        { type: "usage", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, estimatedCost: 0 } },
      ],
      [
        { type: "tool_use_start", id: "c2", name: "shell-execute" },
        { type: "tool_use_delta", input: JSON.stringify({ command: "ls" }) },
        { type: "content_complete", content: "" },
        { type: "usage", usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18, estimatedCost: 0 } },
      ],
      [
        { type: "text_delta", text: "FINAL ANSWER: README.md." },
        { type: "content_complete", content: "FINAL ANSWER: README.md." },
        { type: "usage", usage: { inputTokens: 14, outputTokens: 8, totalTokens: 22, estimatedCost: 0 } },
      ],
    ];
    const capturingLLM = Layer.succeed(LLMService, {
      complete: () => Effect.succeed({ content: "ok", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, estimatedCost: 0 }, model: "claude-sonnet-4-5" }) as never,
      stream: (req: CompletionRequest) => {
        captured.push(req.toolChoice);
        const events = turnEvents[Math.min(turnIdx++, turnEvents.length - 1)]!;
        return Effect.succeed(Stream.fromIterable(events) as never);
      },
      completeStructured: () => Effect.succeed({ ok: true }) as never,
      embed: () => Effect.succeed([]),
      countTokens: () => Effect.succeed(0),
      getModelConfig: () => Effect.succeed({} as never),
      getStructuredOutputCapabilities: () => Effect.succeed({} as never),
      capabilities: () => Effect.succeed({ supportsToolCalling: true, supportsStreaming: true, supportsStructuredOutput: true, supportsLogprobs: false } as never),
    } as never);
    const tools = mockToolServiceLayer({
      execute: (req) => {
        const args = ((req as { arguments?: Record<string, unknown>; args?: Record<string, unknown> }).arguments ?? req.args ?? {}) as Record<string, unknown>;
        if (typeof args.command !== "string" || args.command.length === 0) {
          return Effect.fail(new Error('Missing required parameter "command" for tool "shell-execute"'));
        }
        return Effect.succeed({ success: true, result: "README.md" });
      },
    });

    await Effect.runPromise(
      runPass(
        reactKernel,
        { task: "List repo files", availableToolSchemas: [SHELL], providerName: "anthropic", modelId: "claude-sonnet-4-5" },
        { maxIterations: 6, strategy: "reactive", kernelType: "react", taskId: "empty-args-cloud", contextProfile: { tier: "frontier" } },
      ).pipe(Effect.provide(Layer.mergeAll(capturingLLM, tools, EventBusLive))),
    );

    expect(captured).toEqual([undefined, undefined, undefined]);
  }, 20000);

  it("isEmptyArgsRecoveryTurn triggers on mixed batches with a trailing succeeding tool and retires on the next clean iteration", () => {
    const thought0 = makeStep("thought", "");
    const shellEmptyAction = makeStep("action", "shell-execute({})", {
      toolCall: { id: "c1", name: "shell-execute", arguments: {} },
    });
    const shellMissingObs = makeStep("observation", 'Missing required parameter "command" for tool "shell-execute"', {
      toolCallId: "c1",
      observationResult: { toolName: "shell-execute", success: false, displayText: "Missing required parameter", category: "error" },
    });
    const discoverAction = makeStep("action", "discover-tools({})", {
      toolCall: { id: "c2", name: "discover-tools", arguments: {} },
    });
    const discoverOkObs = makeStep("observation", "shell-execute, discover-tools", {
      toolCallId: "c2",
      observationResult: { toolName: "discover-tools", success: true, displayText: "shell-execute, discover-tools", category: "data" },
    });

    // Mixed batch: failing empty-{} shell-execute followed by succeeding discover-tools({})
    expect(isEmptyArgsRecoveryTurn([thought0, shellEmptyAction, shellMissingObs, discoverAction, discoverOkObs])).toBe(true);

    // Mixed batch with tool-gate empty-args refusal followed by succeeding discover-tools({})
    const gateRefusal = refusalSteps(
      [{ call: { id: "g1", name: "shell-execute", arguments: {} }, kind: "empty-args", reason: "empty arguments" }],
      0,
    );
    expect(isEmptyArgsRecoveryTurn([thought0, ...gateRefusal, discoverAction, discoverOkObs])).toBe(true);

    // Same-batch self-recovery: shell-execute({}) followed by shell-execute({command:"ls"}) ok
    const shellOkAction = makeStep("action", 'shell-execute({"command":"ls"})', {
      toolCall: { id: "c3", name: "shell-execute", arguments: { command: "ls" } },
    });
    const shellOkObs = makeStep("observation", "README.md", {
      toolCallId: "c3",
      observationResult: { toolName: "shell-execute", success: true, displayText: "README.md", category: "data" },
    });
    expect(isEmptyArgsRecoveryTurn([thought0, shellEmptyAction, shellMissingObs, shellOkAction, shellOkObs])).toBe(false);

    // Subsequent clean iteration (even calling a different tool) retires recovery immediately
    const thought1 = makeStep("thought", "Checking available tools");
    expect(
      isEmptyArgsRecoveryTurn([
        thought0,
        shellEmptyAction,
        shellMissingObs,
        discoverAction,
        discoverOkObs,
        thought1,
        discoverAction,
        discoverOkObs,
      ]),
    ).toBe(false);
  });

  it("mixed batch [shell-execute({}) fail, discover-tools({}) ok] arms toolChoice:'required' on next iteration without changing promptPrefixHash and retires on clean iteration", async () => {
    const captured: Array<{ toolChoice: CompletionRequest["toolChoice"]; systemPrompt: string | undefined }> = [];
    let turnIdx = 0;
    const turnEvents: readonly (readonly StreamEvent[])[] = [
      [
        { type: "tool_use_start", id: "c1", name: "shell-execute" },
        { type: "tool_use_delta", input: "{}" },
        { type: "tool_use_start", id: "c2", name: "discover-tools" },
        { type: "tool_use_delta", input: "{}" },
        { type: "content_complete", content: "" },
        { type: "usage", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, estimatedCost: 0 } },
      ],
      [
        { type: "tool_use_start", id: "c3", name: "shell-execute" },
        { type: "tool_use_delta", input: JSON.stringify({ command: "ls" }) },
        { type: "content_complete", content: "" },
        { type: "usage", usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18, estimatedCost: 0 } },
      ],
      [
        { type: "text_delta", text: "FINAL ANSWER: README.md and package.json." },
        { type: "content_complete", content: "FINAL ANSWER: README.md and package.json." },
        { type: "usage", usage: { inputTokens: 14, outputTokens: 8, totalTokens: 22, estimatedCost: 0 } },
      ],
    ];
    const capturingLLM = Layer.succeed(LLMService, {
      complete: () => Effect.succeed({ content: "ok", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, estimatedCost: 0 }, model: "mimo-v2.6:latest" }) as never,
      stream: (req: CompletionRequest) => {
        captured.push({ toolChoice: req.toolChoice, systemPrompt: req.systemPrompt });
        const events = turnEvents[Math.min(turnIdx++, turnEvents.length - 1)]!;
        return Effect.succeed(Stream.fromIterable(events) as never);
      },
      completeStructured: () => Effect.succeed({ ok: true }) as never,
      embed: () => Effect.succeed([]),
      countTokens: () => Effect.succeed(0),
      getModelConfig: () => Effect.succeed({} as never),
      getStructuredOutputCapabilities: () => Effect.succeed({} as never),
      capabilities: () => Effect.succeed({ supportsToolCalling: true, supportsStreaming: true, supportsStructuredOutput: true, supportsLogprobs: false } as never),
    } as never);

    const tools = mockToolServiceLayer({
      execute: (req) => {
        const args = ((req as { arguments?: Record<string, unknown>; args?: Record<string, unknown> }).arguments ?? req.args ?? {}) as Record<string, unknown>;
        if (req.toolName === "discover-tools") {
          return Effect.succeed({ success: true, result: "shell-execute, discover-tools" });
        }
        if (typeof args.command !== "string" || args.command.length === 0) {
          return Effect.fail(new Error('Missing required parameter "command" for tool "shell-execute"'));
        }
        return Effect.succeed({ success: true, result: "README.md\npackage.json" });
      },
    });

    const input: KernelInput = {
      task: "List repo files",
      availableToolSchemas: [SHELL, DISCOVER_TOOLS],
      providerName: "ollama",
      modelId: "mimo-v2.6:latest",
    };

    const pass = await Effect.runPromise(
      runPass(reactKernel, input, { maxIterations: 6, strategy: "reactive", kernelType: "react", taskId: "empty-args-mixed-batch" })
        .pipe(Effect.provide(Layer.mergeAll(capturingLLM, tools, EventBusLive))),
    );

    expect(pass.state.status).toBe("done");
    expect(captured.length).toBe(3);
    // Turn 0: untouched (never proactively forced)
    expect(captured[0]!.toolChoice).toBeUndefined();
    // Turn 1: reactive retry armed despite trailing discover-tools({}) success
    expect(captured[1]!.toolChoice).toBe("required");
    // promptPrefixHash unchanged between Turn 0 and Turn 1
    expect(hashPromptPrefix(captured[1]!.systemPrompt)).toBe(hashPromptPrefix(captured[0]!.systemPrompt));
    // Turn 2: retired immediately after clean Turn 1
    expect(captured[2]!.toolChoice).toBeUndefined();
  }, 20000);
});
