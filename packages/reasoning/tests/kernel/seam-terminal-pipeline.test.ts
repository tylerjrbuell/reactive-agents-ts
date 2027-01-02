// Run: bun test packages/reasoning/tests/kernel/seam-terminal-pipeline.test.ts --timeout 20000
//
// One terminal path (Plan 9 Phase 2, one completion authority).
//
// Pins:
//   (a) runner.ts reaches the post-loop terminal steps ONLY through
//       `runKernelTerminalPipeline` (one call, no direct gate imports), and no
//       other src file calls the terminal gates — terminal-pipeline.ts owns them;
//   (b) the step order is the documented order;
//   (c) every deliverable render is the shared `runTerminalSynthesis` call: no
//       other src file issues a generous synthesize call directly;
//   (d) `runTerminalSynthesis` contract: generous synthesize at 0.2, thinking-
//       safe content, spend reported, provider error → empty with zero spend.
//
// RED-ON-CUT (shown during the mission, then restored):
//   - call `runOutputQualityGate(` directly from runner.ts → (a) fails;
//   - swap two entries in KERNEL_TERMINAL_STEPS → (b) fails;
//   - inline a `budgetClass: "generous"` gatewayComplete in pace-terminal.ts → (c) fails;
//   - drop `extractDeliverableContent` in terminal-synthesis.ts → (d) fails.
import { describe, it, expect } from "bun:test";
import { Effect, Layer } from "effect";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { LLMError, LLMService, TestLLMService, type TestTurn } from "@reactive-agents/llm-provider";
import type { CompletionRequest } from "@reactive-agents/llm-provider";
import { KERNEL_TERMINAL_STEPS, terminalFences } from "../../src/kernel/loop/terminal-pipeline.js";
import {
  DEFAULT_TERMINAL_SYNTHESIS_MAX_TOKENS,
  runTerminalSynthesis,
} from "../../src/kernel/loop/terminal-synthesis.js";
import { proposeCapExit } from "../../src/kernel/loop/exit-gate.js";
import { synthesizeUnreadResults } from "../../src/strategies/substrate/unread-results.js";
import { initialKernelState, transitionState, type KernelInput, type KernelRunOptions, type KernelState } from "../../src/kernel/state/kernel-state.js";

const SRC = join(import.meta.dir, "../../src");

function srcFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...srcFiles(p));
    else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

/** Source with line and block comments removed (prose may name the calls). */
function code(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

const FILES = srcFiles(SRC).map((p) => ({ rel: relative(SRC, p), src: code(p) }));

describe("terminal pipeline — one entry", () => {
  it("(a) runner.ts calls only the pipeline; only the pipeline calls the gates", () => {
    const runner = FILES.find((f) => f.rel === "kernel/loop/runner.ts")!.src;
    expect(runner.match(/runKernelTerminalPipeline\(/g)?.length).toBe(1);
    for (const gate of [
      "runTerminalVerifierGate",
      "emitTerminalDecision",
      "applyRequiredToolsFinalCheck",
      "applyNonFinalAnswerDeliverable",
      "applyOutputOwnershipCluster",
      "proposeCapExit",
    ]) {
      const callers = FILES.filter(
        (f) => new RegExp(`\\b${gate}\\(`).test(f.src) && !new RegExp(`export function ${gate}\\(`).test(f.src),
      ).map((f) => f.rel);
      expect({ gate, callers }).toEqual({ gate, callers: ["kernel/loop/terminal-pipeline.ts"] });
    }
  });

  it("(b) steps run in the documented order", () => {
    expect([...KERNEL_TERMINAL_STEPS]).toEqual([
      "killswitch-stop",
      "complete-hooks",
      "cap-exit-proposal",
      "required-tools",
      "non-final-answer-deliverable",
      "output-ownership",
      "verify-gate",
      "plan-checklist",
      "budget-exhausted",
      "terminal-decision",
      "loop-stop",
    ]);
  });

  it("fences are read off terminatedBy", () => {
    const base = initialKernelState({ maxIterations: 1, strategy: "reactive", kernelType: "react" });
    const at = (terminatedBy: string): KernelState => ({ ...base, meta: { ...base.meta, terminatedBy } });
    expect(terminalFences(at("budget_terminal"))).toEqual({
      isAwaitingApproval: false,
      isAwaitingInteraction: false,
      isAbstained: false,
      isBudgetTerminal: true,
      isUserStop: false,
    });
    expect(terminalFences(at("stop_requested")).isUserStop).toBe(true);
    expect(terminalFences(at("terminate_requested")).isUserStop).toBe(true);
    expect(terminalFences(at("awaiting-approval")).isAwaitingApproval).toBe(true);
    expect(terminalFences(at("awaiting-interaction")).isAwaitingInteraction).toBe(true);
    expect(terminalFences(at("abstained")).isAbstained).toBe(true);
    expect(Object.values(terminalFences(at("final_answer"))).some(Boolean)).toBe(false);
  });
});

describe("terminal synthesis — one call", () => {
  it("(c) no src file but terminal-synthesis.ts issues a generous synthesize call", () => {
    const offenders = FILES.filter((f) => /budgetClass:\s*"generous"/.test(f.src)).map((f) => f.rel);
    expect(offenders).toEqual(["kernel/loop/terminal-synthesis.ts"]);
  });

  const run = (turns: TestTurn[], providerFails = false) => {
    const seen: CompletionRequest[] = [];
    const base = TestLLMService(turns);
    const spy = LLMService.of({
      ...base,
      complete: (req) => {
        seen.push(req);
        return providerFails
          ? Effect.fail(new LLMError({ message: "provider down", provider: "anthropic" }))
          : base.complete(req);
      },
    });
    const program = Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* runTerminalSynthesis(llm, { prompt: "render it", traceContext: { taskId: "t1", iteration: 2 } });
    }).pipe(Effect.provide(Layer.succeed(LLMService, spy)));
    return Effect.runPromise(program).then((r) => ({ r, seen }));
  };

  it("(d) thinking-safe content, generous synthesize request, spend reported", async () => {
    const { r, seen } = await run([{ text: "<think>scratch work</think>The answer is 42." }]);
    expect(r.content).toBe("The answer is 42.");
    expect(r.content).not.toContain("<think>");
    expect(r.tokens).toBeGreaterThan(0);
    expect(seen.length).toBe(1);
    expect(seen[0]!.purpose).toBe("synthesize");
    expect(seen[0]!.temperature).toBe(0.2);
    expect(seen[0]!.messages).toEqual([{ role: "user", content: "render it" }]);
  });

  it("(d) provider error → empty content, zero spend, never fails", async () => {
    const { r } = await run([{ text: "unused" }], true);
    expect(r).toEqual({ content: "", tokens: 0, cost: 0 });
  });

  it("(e) preserves KV-cache prefix (systemPrompt + conversationMessages), bounds maxTokens, sets thinking:false, and enforces bounded timeout", async () => {
    const seen: CompletionRequest[] = [];
    const base = TestLLMService([{ text: "Synthesized answer from cached prefix." }]);
    const spy = LLMService.of({
      ...base,
      complete: (req) => {
        seen.push(req);
        return base.complete(req);
      },
    });
    const prefix = [
      { role: "user" as const, content: "Investigate system metrics" },
      { role: "assistant" as const, content: "Checking metrics..." },
    ];
    const r = await Effect.runPromise(
      runTerminalSynthesis(spy, {
        prompt: "Synthesize final answer now.",
        systemPrompt: "Full cached system prompt",
        conversationMessages: prefix,
        traceContext: { taskId: "t-kv", iteration: 9 },
      }),
    );
    expect(r.content).toBe("Synthesized answer from cached prefix.");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.systemPrompt).toBe("Full cached system prompt");
    expect(seen[0]!.messages).toEqual([...prefix, { role: "user", content: "Synthesize final answer now." }]);
    expect(seen[0]!.maxTokens).toBe(DEFAULT_TERMINAL_SYNTHESIS_MAX_TOKENS);
    expect(seen[0]!.thinking).toBe(false);

    // Hung provider times out cleanly to empty content without hanging
    const hung = LLMService.of({
      ...base,
      complete: () => Effect.never,
    });
    const timedOut = await Effect.runPromise(
      runTerminalSynthesis(hung, {
        prompt: "Synthesize now",
        timeoutMs: 25,
      }),
    );
    expect(timedOut).toEqual({ content: "", tokens: 0, cost: 0 });
  });

  it("(f) proposeCapExit on max_iterations with gathered evidence and empty output runs 1 bounded synthesis pass while keeping terminatedBy/status honest", async () => {
    const seen: CompletionRequest[] = [];
    const base = TestLLMService([{ text: "Iteration limit reached: gathered findings show CPU at 42%." }]);
    const spy = LLMService.of({
      ...base,
      complete: (req) => {
        seen.push(req);
        return base.complete(req);
      },
    });
    const baseState = initialKernelState({ maxIterations: 5, strategy: "reactive", kernelType: "react" });
    const cappedState = transitionState(baseState, {
      iteration: 5,
      llmCalls: 5,
      status: "thinking",
      output: null,
      toolsUsed: new Set(["web-search"]),
      steps: [
        {
          id: "obs-1",
          type: "observation",
          content: "CPU usage is 42% across 4 cores.",
          timestamp: new Date(),
          metadata: { observationResult: { success: true, toolName: "web-search" } },
        },
      ],
      meta: {
        ...baseState.meta,
        lastSystemPrompt: "Cached research system prompt",
        lastProjectedMessages: [{ role: "user", content: "Check CPU metrics" }],
      },
    });
    const input = { task: "Check CPU metrics" } as KernelInput;
    const options = { maxIterations: 5, strategy: "reactive", kernelType: "react", taskId: "cap-1" } as KernelRunOptions;

    const settled = await Effect.runPromise(
      proposeCapExit({ state: cappedState, currentInput: input, currentOptions: options }).pipe(
        Effect.provide(Layer.succeed(LLMService, spy)),
      ),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]!.systemPrompt).toBe("Cached research system prompt");
    expect(seen[0]!.thinking).toBe(false);
    expect(settled.output).toContain("CPU at 42%");
    expect(settled.meta.terminatedBy).toBe("max_iterations");
    expect(settled.meta.outputSynthesized).toBe(true);
    // Honest status: NOT promoted to "done" on max_iterations
    expect(settled.status).not.toBe("done");
  });

  it("(g) synthesizeUnreadResults preserves cached prefix and drops stale continuation preamble on synthesis failure", async () => {
    const seen: CompletionRequest[] = [];
    const base = TestLLMService([{ text: "unused" }]);
    const failingLlm = LLMService.of({
      ...base,
      complete: (req) => {
        seen.push(req);
        return Effect.fail(new LLMError({ message: "LLMTimeoutError", provider: "ollama" }));
      },
    });
    const baseState = initialKernelState({ maxIterations: 10, strategy: "reactive", kernelType: "react" });
    const passState = transitionState(baseState, {
      iteration: 9,
      status: "thinking",
      toolsUsed: new Set(["web-search"]),
      steps: [
        {
          id: "obs-1",
          type: "observation",
          content: "Verified metric: latency p99 = 14ms.",
          timestamp: new Date(),
          metadata: { observationResult: { success: true, toolName: "web-search" } },
        },
      ],
      messages: [
        { role: "user", content: "Investigate p99 latency" },
        { role: "assistant", content: "Continuing the deep investigation...", toolCalls: [{ id: "c0", name: "web-search", arguments: {} }] },
        { role: "tool_result", toolCallId: "c0", toolName: "web-search", content: "Initial probe ok." },
        { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "web-search", arguments: {} }] },
        { role: "tool_result", toolCallId: "c1", toolName: "web-search", content: "Verified metric: latency p99 = 14ms." },
      ],
      meta: {
        ...baseState.meta,
        lastSystemPrompt: "Full cached system prompt for investigation",
        lastProjectedMessages: [{ role: "user", content: "Investigate p99 latency" }],
      },
    });
    const outcome = await Effect.runPromise(
      synthesizeUnreadResults({
        llm: failingLlm,
        taskDescription: "Investigate p99 latency",
        taskId: "t-unread",
        pass: {
          state: passState,
          output: "Continuing the deep investigation...",
          messages: passState.messages,
          steps: passState.steps,
          tokens: 0,
          cost: 0,
          llmCalls: 9,
          iterations: 9,
        } as never,
        output: "Continuing the deep investigation...",
        earlierPasses: [],
        runSpend: { tokens: 0, cost: 0, startedAt: Date.now() },
      }),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]!.systemPrompt).toBe("Full cached system prompt for investigation");
    expect(seen[0]!.messages[0]).toEqual({ role: "user", content: "Investigate p99 latency" });
    expect(seen[0]!.thinking).toBe(false);
    // Must NEVER ship stale continuation-intent preamble as final output
    expect(outcome.output).not.toBe("Continuing the deep investigation...");
    expect(outcome.output).toContain("latency p99 = 14ms");
  });
});
