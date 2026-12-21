// Run: bun run repo test packages/reasoning/tests/kernel/seam-harness-loop2-stall-deliverable.test.ts
//
// Live trace 01MACQ8M4A44512YM80DC266DH (crypto-bot on ollama/mimo-v2.6:latest):
//   1. On a tools-withheld answer turn after stall_deliverable, the model
//      emitted a native file-write({ "file-path": "report.md", content: <18,519-char report> }).
//      refuseWithheldToolCall discarded the finished report and failed with stall_deliverable.
//   2. On a tools-withheld answer turn, non-deliverable lookup calls (web-search)
//      must still be strictly refused without fabricating an answer.
//   3. Parallel spawn-agent tool results in a single iteration must all share
//      recency-budget projection in projectResultsStage (and surface all refs
//      when truncated to preview+ref via finalizeStage).
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { LLMService, TestLLMService, type LLMErrors, type StreamEvent } from "@reactive-agents/llm-provider";
import { handleThinking } from "../../src/kernel/capabilities/reason/think.js";
import { WITHHELD_CALL_REFUSAL, unresolvedStrikesOf } from "../../src/kernel/capabilities/reason/unresolved-tool-call.js";
import { deliverableTextOf } from "../../src/kernel/capabilities/reason/assistant-turn.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import { makeKernelContext, makeKernelInput, makeKernelState } from "../../src/testing/kernel-fixtures.js";
import { projectResultsStage } from "../../src/assembly/stages/project-results.js";
import { finalizeStage } from "../../src/assembly/stages/finalize.js";
import { EventLog } from "../../src/assembly/event-log.js";
import { ResultStore } from "../../src/assembly/result-store.js";
import { resolveCapability } from "../../src/assembly/capability.js";
import { emptyTrace } from "../../src/assembly/trace.js";
import type { KernelState } from "../../src/kernel/state/kernel-state.js";

const FILE_WRITE = {
  name: "file-write",
  description: "write a file",
  parameters: [
    { name: "file-path", type: "string", description: "path", required: true },
    { name: "content", type: "string", description: "content", required: true },
  ],
};

const WEB_SEARCH = {
  name: "web-search",
  description: "search the web",
  parameters: [{ name: "query", type: "string", description: "query", required: true }],
};

const SUBSTANTIVE_REPORT = [
  "# Crypto Market Trends Report — December 21, 2026",
  "",
  "Bitcoin (BTC) trades near $45,115 after a week of ETF outflows totaling $900M.",
  "Ethereum (ETH) holds near $1,820 with steady staking participation and moderate L2 volume.",
  "XRP trades near $0.75013 following post-resolution consolidation and ETF outflow pressure.",
  "Stellar (XLM) tracks broader altcoin liquidity with elevated exchange concentration.",
].join("\n");

async function thinkOnce(
  state: KernelState,
  reply: { text: string; toolCall: { name: string; args: Record<string, unknown> } },
) {
  const seen = { tools: -1 };
  const inner = TestLLMService([reply]);
  const llm = Layer.succeed(
    LLMService,
    LLMService.of({
      ...inner,
      stream: (request) => {
        seen.tools = request.tools?.length ?? 0;
        return inner.stream(request) as Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors>;
      },
    }),
  );
  const context = makeKernelContext({
    input: makeKernelInput({
      task: "Research BTC, ETH, XRP, XLM and render a markdown report",
      availableToolSchemas: [FILE_WRITE, WEB_SEARCH],
      allToolSchemas: [FILE_WRITE, WEB_SEARCH],
    }),
    profile: CONTEXT_PROFILES.mid,
  });
  const out = await Effect.runPromise(
    provideTestEnvelope(handleThinking(state, context).pipe(Effect.provide(llm))),
  );
  return { out, tools: seen.tools };
}

const observation = makeStep("observation", "BTC=$45,115 ETH=$1,820 XRP=$0.75 XLM=$0.12", {
  observationResult: { success: true, toolName: "web-search" },
} as never);

const answerTurnGate = makeStep("harness_signal", "exit gate", {
  exitGate: {
    proposedBy: "stall_deliverable",
    gateDecision: "deny-once",
    reason: "stall_deliverable",
    outstanding: ["write the final answer"],
    answerTurnAt: 17,
  },
});

describe("seam-harness-loop2-stall-deliverable", () => {
  it("Pin #1: withheld answer turn salvages substantive file-write report without executing the tool", async () => {
    const state = makeKernelState({ llmCalls: 17, steps: [observation, answerTurnGate] });
    const { out, tools } = await thinkOnce(state, {
      text: "I've gathered live prices and trend research for all four assets. Here is the report.",
      toolCall: {
        name: "file-write",
        args: { "file-path": "report.md", content: SUBSTANTIVE_REPORT },
      },
    });
    expect(tools).toBe(0);
    expect(out.status).not.toBe("acting");
    const added = out.steps.slice(state.steps.length);
    expect(added.some((s) => s.type === "action")).toBe(false);
    expect(added.some((s) => s.content === WITHHELD_CALL_REFUSAL)).toBe(false);
    expect(out.meta.terminatedBy).not.toBe("stall_deliverable");
    const thought = added.find((s) => s.type === "thought");
    expect(thought).toBeDefined();
    expect(deliverableTextOf(thought!)).toContain("# Crypto Market Trends Report");
    expect(out.output ?? "").toContain("# Crypto Market Trends Report");
    expect(unresolvedStrikesOf(out)).toBe(0);
  });

  it("Pin #2: withheld answer turn still refuses non-deliverable lookup tool calls (web-search)", async () => {
    const state = makeKernelState({ llmCalls: 17, steps: [observation, answerTurnGate] });
    const { out, tools } = await thinkOnce(state, {
      text: "",
      toolCall: {
        name: "web-search",
        args: { query: "Bitcoin price December 2026 ETF outflow streak support resistance analysis" },
      },
    });
    expect(tools).toBe(0);
    expect(out.status).not.toBe("acting");
    const added = out.steps.slice(state.steps.length);
    expect(added.some((s) => s.type === "action")).toBe(false);
    expect(added.at(-1)?.content).toBe(WITHHELD_CALL_REFUSAL);
    const thought = added.find((s) => s.type === "thought");
    expect(thought && deliverableTextOf(thought)).toBe("");
    expect(out.output ?? "").toBe("");
    expect(unresolvedStrikesOf(out)).toBe(0);
  });

  it("Pin #3: 4 parallel spawn-agent tool results in one turn all get recency budget in projectResultsStage", () => {
    const cap = resolveCapability({
      window: 32768,
      outputBudget: 2000,
      dialect: "native-fc",
      tier: "local",
    });
    // Each child result sits strictly between toolResultPreserveBudget and recencyBudgetChars.
    const fillerSize = Math.floor((cap.toolResultPreserveBudget + cap.recencyBudgetChars) / 2);
    expect(fillerSize).toBeGreaterThan(cap.toolResultPreserveBudget);
    expect(fillerSize).toBeLessThan(cap.recencyBudgetChars);

    const assets = ["BTC", "ETH", "XRP", "XLM"] as const;
    const store = new ResultStore();
    let log = new EventLog().append({ kind: "goal", text: "Research BTC, ETH, XRP, XLM" });

    for (const asset of assets) {
      log = log.append({ kind: "tool_called", tool: "spawn-agent", callId: `call-${asset}`, args: { asset } });
    }
    const refs: string[] = [];
    for (const asset of assets) {
      const marker = `SENTINEL-${asset}-COMPLETE`;
      const payload = `## ${asset} Market Trends\n${"data ".repeat(Math.ceil(fillerSize / 5))}\n${marker}`;
      const ref = store.put("spawn-agent", payload);
      refs.push(ref);
      log = log.append({ kind: "tool_result", callId: `call-${asset}`, ref, shape: "result" });
    }

    const projected = projectResultsStage({
      log,
      capability: cap,
      store,
      persona: { system: "" },
      tools: { schemas: [] },
      // Force window pressure so only recency-tier results escape the preserve floor.
      systemPrompt: "p ".repeat(cap.window * 2),
      messages: [],
      toolSchemas: [],
      trace: emptyTrace(cap),
    });

    const toolMessages = projected.messages.filter((m) => m.role === "tool_result");
    expect(toolMessages).toHaveLength(4);
    for (let i = 0; i < assets.length; i++) {
      expect(String(toolMessages[i]!.content)).toContain(`SENTINEL-${assets[i]}-COMPLETE`);
    }
    const toolTraces = projected.trace.messages.filter((m) => m.role === "tool_result");
    expect(toolTraces.map((t) => t.projection)).toEqual(["full", "full", "full", "full"]);

    // When all 4 parallel results exceed even recencyBudgetChars, all 4 refs remain visible.
    const hugeStore = new ResultStore();
    let hugeLog = new EventLog().append({ kind: "goal", text: "Research BTC, ETH, XRP, XLM" });
    for (const asset of assets) {
      hugeLog = hugeLog.append({ kind: "tool_called", tool: "spawn-agent", callId: `h-${asset}`, args: { asset } });
    }
    const hugeRefs: string[] = [];
    for (const asset of assets) {
      const ref = hugeStore.putWithRef(`_tool_result_${assets.indexOf(asset) + 1}`, "spawn-agent", `${asset} ` + "x".repeat(cap.recencyBudgetChars + 500));
      hugeRefs.push(ref);
      hugeLog = hugeLog.append({ kind: "tool_result", callId: `h-${asset}`, ref, shape: "result" });
    }
    const hugeProjected = finalizeStage(
      projectResultsStage({
        log: hugeLog,
        capability: cap,
        store: hugeStore,
        persona: { system: "" },
        tools: { schemas: [] },
        systemPrompt: "p ".repeat(cap.window * 2),
        messages: [],
        toolSchemas: [],
        trace: emptyTrace(cap),
      }),
    );
    expect(hugeProjected.trace.projection?.refs).toEqual(expect.arrayContaining(hugeRefs));
  });
});
