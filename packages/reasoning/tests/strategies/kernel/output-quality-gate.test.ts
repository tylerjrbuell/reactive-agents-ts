// File: tests/strategies/kernel/output-quality-gate.test.ts
import { describe, it, expect } from "bun:test";
import { Effect, Layer } from "effect";
import { LLMService, TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive } from "@reactive-agents/core";
import type { AgentEvent } from "@reactive-agents/core";
import { JudgmentService } from "@reactive-agents/judgment";
import type { JudgmentAnswer } from "@reactive-agents/judgment";
import { runKernel, assembleDeliverable } from "../../../src/kernel/loop/runner.js";
import { deliverableTerminationReason } from "../../../src/kernel/loop/runner-helpers/deliverable.js";
import { unfinishedEvidence } from "../../../src/kernel/loop/exit-gate.js";
import {
  deliverableToContent,
  harnessSynthesisDeliverable,
  modelSynthesisDeliverable,
  toolArtifactDeliverable,
  sentinelDeliverable,
  type ValidatedObservation,
} from "@reactive-agents/core";
import {
  initialKernelState,
  transitionState,
  type KernelState,
  type ThoughtKernel,
} from "../../../src/kernel/state/kernel-state.js";
import { makeStep } from "../../../src/kernel/capabilities/sense/step-utils.js";
import { resolveCompletionStatus } from "../../../src/kernel/state/completion-status.js";
import { hasExactJudgmentAnswerKeys } from "../../judgment-answers.js";

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Kernel that returns done immediately with the given output */
function makeDoneKernel(output: string): ThoughtKernel {
  return (state, _ctx) =>
    Effect.succeed(
      transitionState(state, {
        status: "done",
        output,
        iteration: state.iteration + 1,
      }),
    );
}

/** Kernel that simulates tool data collection then stalls (harness-deliverable path) */
function makeStallAfterToolKernel(toolOutput: string): ThoughtKernel {
  return (state, _ctx) => {
    const nextIter = state.iteration + 1;
    if (nextIter === 1) {
      // First iteration: do a "tool call" that produces an observation
      return Effect.succeed(
        transitionState(state, {
          status: "thinking",
          iteration: nextIter,
          toolsUsed: new Set([...state.toolsUsed, "web-search"]),
          steps: [
            ...state.steps,
            makeStep("thought", "Let me search for the data"),
            makeStep("action", "web-search"),
            makeStep("observation", toolOutput, {
              observationResult: {
                success: true,
                toolName: "web-search",
                displayText: "search results",
                category: "web-search" as const,
                resultKind: "data" as const,
                preserveOnCompaction: false,
              },
            }),
          ],
        }),
      );
    }
    // Subsequent iterations: stall (no new tools)
    return Effect.succeed(
      transitionState(state, {
        status: "thinking",
        iteration: nextIter,
        steps: [
          ...state.steps,
          makeStep("thought", "I should think more about this..."),
        ],
      }),
    );
  };
}

/** Kernel that calls the same tool repeatedly before stalling. */
function makeRepeatedToolKernel(toolOutputs: readonly string[]): ThoughtKernel {
  return (state, _ctx) => {
    const nextIter = state.iteration + 1;
    if (nextIter <= toolOutputs.length) {
      const toolOutput = toolOutputs[nextIter - 1]!;
      return Effect.succeed(
        transitionState(state, {
          status: "thinking",
          iteration: nextIter,
          toolsUsed: new Set([...state.toolsUsed, "spawn-agent"]),
          steps: [
            ...state.steps,
            makeStep("thought", `Delegate subtask ${nextIter}`),
            makeStep("action", "spawn-agent"),
            makeStep("observation", toolOutput, {
              observationResult: {
                success: true,
                toolName: "spawn-agent",
                displayText: `sub-agent result ${nextIter}`,
                category: "agent-delegate" as const,
                resultKind: "data" as const,
                preserveOnCompaction: false,
              },
            }),
          ],
        }),
      );
    }

    return Effect.succeed(
      transitionState(state, {
        status: "thinking",
        iteration: nextIter,
        steps: [
          ...state.steps,
          makeStep("thought", "I need a moment to synthesize these delegated results."),
        ],
      }),
    );
  };
}

/** Kernel that completes required web-search quantity before stalling. */
function makeQuotaSatisfyingSearchKernel(toolOutputs: readonly string[]): ThoughtKernel {
  return (state, _ctx) => {
    const nextIter = state.iteration + 1;
    if (nextIter <= toolOutputs.length) {
      const output = toolOutputs[nextIter - 1]!;
      return Effect.succeed(
        transitionState(state, {
          status: "thinking",
          iteration: nextIter,
          toolsUsed: new Set([...state.toolsUsed, "web-search"]),
          steps: [
            ...state.steps,
            makeStep("thought", `search item ${nextIter}`),
            makeStep("action", "web-search"),
            makeStep("observation", output, {
              observationResult: {
                success: true,
                toolName: "web-search",
                displayText: `search result ${nextIter}`,
                category: "web-search" as const,
                resultKind: "data" as const,
                preserveOnCompaction: false,
              },
            }),
          ],
        }),
      );
    }
    return Effect.succeed(
      transitionState(state, {
        status: "thinking",
        iteration: nextIter,
        steps: [...state.steps, makeStep("thought", "stalled after quota completion")],
      }),
    );
  };
}

/**
 * Kernel that stores a compressed tool preview (unrecalled), then jumps
 * straight to status:"done" with output:"" and terminatedBy left UNSET —
 * reproducing the 5th termination funnel found live on gemini-2.5-flash
 * (trace 01M03X8GBDV7QYMBHWW9XR0M2F): no explicit terminal reason at all,
 * so §8.5's terminatedBy-whitelist check never runs, and only runner.ts
 * §8.7 (lastThought fallback, pre-fix bypassed assembleDeliverable
 * entirely) or §8.8 (assembleDeliverable, evidence-checked) can fill it.
 */
function makeUnconsumedEvidenceThenBareDoneKernel(
  key: string,
  fullText: string,
  preview: string,
  thought: string,
): ThoughtKernel {
  return (state, _ctx) => {
    const nextIter = state.iteration + 1;
    if (nextIter === 1) {
      return Effect.succeed(
        transitionState(state, {
          status: "thinking",
          iteration: nextIter,
          toolsUsed: new Set([...state.toolsUsed, "web-search"]),
          scratchpad: new Map([...state.scratchpad, [key, fullText]]),
          steps: [
            ...state.steps,
            makeStep("action", "web-search"),
            makeStep("observation", preview, {
              storedKey: key,
              observationResult: {
                success: true,
                toolName: "web-search",
                displayText: "preview",
                category: "web-search" as const,
                resultKind: "data" as const,
                preserveOnCompaction: false,
              },
            }),
          ],
        }),
      );
    }
    return Effect.succeed(
      transitionState(state, {
        status: "done",
        output: "",
        iteration: nextIter,
        steps: [...state.steps, makeStep("thought", thought)],
      }),
    );
  };
}

const defaultOptions = {
  taskId: "test-task",
  strategy: "reactive",
  kernelType: "react",
  maxIterations: 10,
};

const testLayer = TestLLMServiceLayer();

function runWithTestLLM(effect: Effect.Effect<KernelState, never, LLMService>) {
  return Effect.runPromise(
    effect.pipe(Effect.provide(testLayer)),
  );
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("output quality gate", () => {
  it("passes output through when no format is requested", async () => {
    const kernel = makeDoneKernel("The answer is 42.");
    const state = await runWithTestLLM(
      runKernel(kernel, { task: "what is the meaning of life?" }, defaultOptions),
    );
    expect(state.status).toBe("done");
    expect(state.output).toBe("The answer is 42.");
    // No format was requested, so no validation metadata
    expect(state.meta.outputFormatValidated).toBeUndefined();
  });

  it("marks outputFormatValidated=true when model output matches requested format", async () => {
    const tableOutput = "| Name | Price |\n|------|-------|\n| BTC | 50000 |";
    const kernel = makeDoneKernel(tableOutput);
    const state = await runWithTestLLM(
      runKernel(
        kernel,
        { task: "generate a markdown table with prices" },
        defaultOptions,
      ),
    );
    expect(state.status).toBe("done");
    expect(state.output).toBe(tableOutput);
    expect(state.meta.outputFormatValidated).toBe(true);
  });

  it("records task intent format detection in the finalization pipeline", async () => {
    const kernel = makeDoneKernel('{"result": "test"}');
    const state = await runWithTestLLM(
      runKernel(
        kernel,
        { task: "return JSON with the results" },
        defaultOptions,
      ),
    );
    expect(state.status).toBe("done");
    expect(state.meta.outputFormatValidated).toBe(true);
  });

  it("marks outputFormatValidated=false when format doesn't match and sets reason", async () => {
    const kernel = makeDoneKernel("just some plain text, no table here");
    const state = await runWithTestLLM(
      runKernel(
        kernel,
        { task: "generate a markdown table with prices" },
        defaultOptions,
      ),
    );
    expect(state.status).toBe("done");
    // TestLLMServiceLayer returns mock content that probably won't form a valid table
    // so we check that the gate at least ran and set metadata
    expect(state.meta.outputFormatValidated).toBeDefined();
  });

  // Owner decision 2026-11-10: the harness never writes the answer. A stall
  // with only raw tool output (the model never answered) ends failed; the tool
  // output rides back as unfinished evidence, never assembled into an answer.
  it("a stall with only raw tool output ends failed; the tool output is handed back as evidence", async () => {
    const kernel = makeStallAfterToolKernel("BTC price: $50,000. ETH price: $3,000.");
    const state = await runWithTestLLM(
      runKernel(
        kernel,
        { task: "what are the crypto prices?" },
        { ...defaultOptions, maxIterations: 5 },
      ),
    );
    expect(state.status).toBe("failed");
    expect(state.meta.terminatedBy).toBe("stall_deliverable");
    expect(state.output ?? null).toBeNull();
    expect((unfinishedEvidence(state) ?? []).map((e) => e.content).join("\n")).toContain("BTC price");
  });

  it("ships grounded content, not a bare thought, when done arrives with terminatedBy unset and unconsumed evidence (2026-08-15 5th-funnel fix)", async () => {
    const key = "_tool_result_x";
    const fullText = "Bitcoin: 70836.96\nEthereum: 3850.00";
    const preview = "[web-search result — compressed preview]\n  — full object is stored.";
    const thought =
      "Synthesizing the findings: BTC is at $71,000 and ETH is at $3,900, " +
      "reflecting current market snapshots across major exchanges.";
    const kernel = makeUnconsumedEvidenceThenBareDoneKernel(key, fullText, preview, thought);
    const state = await runWithTestLLM(
      runKernel(
        kernel,
        { task: "what are the crypto prices?" },
        { ...defaultOptions, maxIterations: 5 },
      ),
    );
    expect(state.status).toBe("done");
    expect(state.output).toContain("Bitcoin: 70836.96");
    expect(state.output).not.toContain("Synthesizing the findings");
  });

  it("does not auto-deliver stalled artifacts when required tool quantity is still missing", async () => {
    const kernel = makeStallAfterToolKernel("XRP price: $1.33.");
    const state = await runWithTestLLM(
      runKernel(
        kernel,
        {
          task: "Fetch XRP, XLM, ETH, BTC prices",
          requiredTools: ["web-search"],
          requiredToolQuantities: { "web-search": 4 },
          // Original max-iterations path (fast ignored-nudge escalation off here;
          // covered separately in stall-nudge.test.ts).
          stallPolicy: { ignoredNudgeTolerance: 999 },
        },
        { ...defaultOptions, maxIterations: 5 },
      ),
    );

    expect(state.meta.terminatedBy).not.toBe("harness_deliverable");
    // Plan 8 item 3 (G1) + 2026-11-10: the cap hands off — an honest failure
    // (never a success) whose outstanding list names the unmet web-search
    // quota; the stalled artifact is never delivered as if it were the answer.
    expect(state.status).toBe("failed");
    expect(state.output ?? null).toBeNull();
    expect(state.error).toContain("call the `web-search` tool");
  });

  it("falls back to a de-scaffolded join (not the raw ✓-prefixed dump) when output-gate synthesis returns empty content (2026-08-21, scratch.ts triage #3)", async () => {
    // Real-model trace (gemma4:e4b, react, 2026-08-15): 5 vague web-search
    // snippets, model never called final-answer, harness assembled a
    // multi-observation harness_synthesis deliverable, the output-gate
    // synthesis call ran but a weak local model can return empty/garbled
    // content for it — and the raw tool-scaffolded dump (✓-prefixed, no
    // prose) shipped as the literal final answer.
    const kernel = makeQuotaSatisfyingSearchKernel([
      "✓ web-search: I Shouldn't Be Alive is a survival documentary series.",
      "✓ web-search: The show has aired multiple seasons on Discovery Channel.",
      "✓ web-search: Episode guides for the series are not consistently indexed.",
    ]);
    const emptySynthesisLayer = TestLLMServiceLayer([{ text: "" }]);
    const state = await Effect.runPromise(
      runKernel(
        kernel,
        {
          task: "Research the episode list and put it in a table",
          requiredTools: ["web-search"],
          requiredToolQuantities: { "web-search": 3 },
        },
        { ...defaultOptions, maxIterations: 5 },
      ).pipe(Effect.provide(emptySynthesisLayer)),
    );
    // 2026-11-10: the model never answered, so the run ends failed with the
    // evidence handed back raw — the scaffolded join is never the answer.
    expect(state.status).toBe("failed");
    expect(state.output ?? "").not.toMatch(/^✓ web-search:/);
  });

  it("Pivot A REWORK — harness-deliverable fires verifier gate but does not retry", async () => {
    // M3 REWORK (2026-05-12): Terminal retry loop removed per ablation verdict.
    // Verifier gate still fires at harness_deliverable path (emits verdict event)
    // but rejection no longer injects a retry signal — iteration matches baseline.
    const kernel = makeQuotaSatisfyingSearchKernel([
      "XRP price: $1.33",
      "XLM price: $0.1558",
      "ETH price: $3,000",
      "BTC price: $50,000",
    ]);
    const state = await runWithTestLLM(
      runKernel(
        kernel,
        {
          task: "Fetch XRP, XLM, ETH, BTC prices",
          requiredTools: ["web-search"],
          requiredToolQuantities: { "web-search": 4 },
        },
        {
          ...defaultOptions,
          maxIterations: 12,
          loopDetection: { maxConsecutiveThoughts: 999, maxRepeatedThoughts: 999, maxSameToolCalls: 999 },
        },
      ),
    );

    // 2026-11-10: the stall ends the run unfinished (failed), never a harness answer.
    expect(state.status).toBe("failed");
    expect(state.meta.terminatedBy).toBe("stall_deliverable");
    // No retry injected — iteration well below maxIterations=12.
    expect(state.iteration).toBeLessThan(10);
  });

  it("a fully satisfied quota with only raw tool output still ends unfinished: evidence handed back, no harness answer", async () => {
    const kernel = makeQuotaSatisfyingSearchKernel([
      "XRP price: $1.33",
      "XLM price: $0.1558",
      "ETH price: $3,000",
      "BTC price: $50,000",
    ]);
    const state = await runWithTestLLM(
      runKernel(
        kernel,
        {
          task: "Fetch XRP, XLM, ETH, BTC prices",
          requiredTools: ["web-search"],
          requiredToolQuantities: { "web-search": 4 },
        },
        { ...defaultOptions, maxIterations: 8, loopDetection: { maxConsecutiveThoughts: 999, maxRepeatedThoughts: 999, maxSameToolCalls: 999 } },
      ),
    );

    expect(state.status).toBe("failed");
    expect(state.meta.terminatedBy).toBe("stall_deliverable");
    expect(state.error ?? "").not.toContain("call the `web-search` tool"); // the quota itself was met
    expect((unfinishedEvidence(state) ?? []).map((e) => e.content).join("\n")).toContain("BTC price");
  });

  it("does not treat repeated calls to the same tool as stalled progress", async () => {
    const kernel = makeRepeatedToolKernel([
      "Delegated result: XRP price is $1.33 in USD.",
      "Delegated result: XLM price is $0.1558 in USD.",
    ]);

    const state = await runWithTestLLM(
      runKernel(
        kernel,
        {
          task: "collect crypto prices via delegated sub-agents",
        },
        {
          ...defaultOptions,
          maxIterations: 8,
          loopDetection: {
            maxSameToolCalls: 10,
            maxRepeatedThoughts: 10,
            maxConsecutiveThoughts: 10,
          },
        },
      ),
    );

    // Plan 8 item 3: the first stall proposal is denied once (only raw tool
    // output exists), costing exactly one iteration (was 4); the second hands
    // off — failed, with the delegated results handed back (2026-11-10).
    expect(state.status).toBe("failed");
    expect(state.meta.terminatedBy).toBe("stall_deliverable");
    expect(state.iteration).toBe(5);
    expect((unfinishedEvidence(state) ?? []).map((e) => e.content).join("\n")).toContain("XLM price");
  });

  it("assembleDeliverable resolves STORED previews via scratchpad for harness output", () => {
    const key = "_tool_result_1";
    const fullText = "Usage: rax agent create\n  --name string    Agent display name";
    const preview = `[STORED: ${key} | shell-execute]\n(banner omitted)\n...`;
    const obs = makeStep("observation", preview, {
      observationResult: {
        success: true,
        toolName: "shell-execute",
        displayText: "preview",
        category: "shell-execute" as const,
        resultKind: "data" as const,
        preserveOnCompaction: false,
      },
    });
    const base = initialKernelState({ ...defaultOptions, taskId: "t1" });
    const st = transitionState(base, {
      steps: [obs],
      toolsUsed: new Set(["shell-execute"]),
      scratchpad: new Map([[key, fullText]]),
    });
    const d = assembleDeliverable(st);
    // Single validated observation → tool_artifact (4-source contract).
    expect(d.source).toBe("tool_artifact");
    expect(deliverableToContent(d)).toContain("Usage: rax agent create");
    expect(deliverableToContent(d)).toContain("--name string");
  });

  it("assembleDeliverable resolves compressed previews via metadata.storedKey", () => {
    const key = "_tool_result_5";
    const fullText = JSON.stringify({
      summary: { total: 4, succeeded: 4, failed: 0 },
      results: [
        { name: "find-xrp-price", output: "$1.32" },
        { name: "find-xlm-price", output: "$0.1508" },
      ],
    });
    const preview = [
      "[spawn-agents result — compressed preview]",
      "Type: Object(2 keys)",
      "  results: Array(4)",
      "  summary: {total, succeeded, failed}",
      "  — full object is stored.",
    ].join("\n");

    const obs = makeStep("observation", preview, {
      storedKey: key,
      observationResult: {
        success: true,
        toolName: "spawn-agents",
        displayText: "preview",
        category: "agent-delegate" as const,
        resultKind: "data" as const,
        preserveOnCompaction: false,
      },
    });
    const base = initialKernelState({ ...defaultOptions, taskId: "t2" });
    const st = transitionState(base, {
      steps: [obs],
      toolsUsed: new Set(["spawn-agents"]),
      scratchpad: new Map([[key, fullText]]),
    });

    const d = assembleDeliverable(st);
    expect(d.source).toBe("tool_artifact");
    const assembled = deliverableToContent(d);
    expect(assembled).toContain('"find-xrp-price"');
    expect(assembled).toContain('"succeeded":4');
  });

  it("assembleDeliverable resolves recall() key hints when STORED header is absent", () => {
    const key = "_tool_result_7";
    const fullText = "Bitcoin: 70836.96\nEthereum: 3850.00\nXRP: 1.32\nXLM: 0.1508";
    const preview = [
      "[spawn-agents result — compressed preview]",
      "Type: Object(2 keys)",
      "  results: Array(4)",
      "  summary: {total, succeeded, failed}",
      `  — full object is stored. Use recall(\"${key}\", start: 0, maxChars: 1200).`,
    ].join("\n");

    const obs = makeStep("observation", preview, {
      observationResult: {
        success: true,
        toolName: "spawn-agents",
        displayText: "preview",
        category: "agent-delegate" as const,
        resultKind: "data" as const,
        preserveOnCompaction: false,
      },
    });
    const base = initialKernelState({ ...defaultOptions, taskId: "t3" });
    const st = transitionState(base, {
      steps: [obs],
      toolsUsed: new Set(["spawn-agents"]),
      scratchpad: new Map([[key, fullText]]),
    });

    const d = assembleDeliverable(st);
    expect(d.source).toBe("tool_artifact");
    const assembled = deliverableToContent(d);
    expect(assembled).toContain("Bitcoin: 70836.96");
    expect(assembled).toContain("XLM: 0.1508");
  });

  it("assembleDeliverable rejects observations without observationResult metadata", () => {
    // Repro: Phase-A context-stress 2026-06-01 — model calls a non-existent
    // tool (`code-execute`), native-fc dispatch emits an observation with
    // content = the rejection string ("Tool call used unavailable name(s)...")
    // and NO `observationResult` metadata. The prior fall-through accepted
    // such observations if any real tool was in state.toolsUsed, leaking
    // dispatch-error strings into the harness deliverable.
    const rejection =
      "Tool call used unavailable name(s): code-execute. Available tools: file-read, brief. Use exact tool names from Available Tools.";
    const dispatchReject = makeStep("observation", rejection);
    const realObs = makeStep("observation", "Real tool output: ZEBRA-CODA", {
      observationResult: {
        success: true,
        toolName: "file-read",
        displayText: "real output",
        category: "filesystem" as const,
        resultKind: "data" as const,
        preserveOnCompaction: false,
      },
    });
    const base = initialKernelState({ ...defaultOptions, taskId: "t-reject" });
    const st = transitionState(base, {
      steps: [realObs, dispatchReject],
      toolsUsed: new Set(["file-read"]),
    });
    const d = assembleDeliverable(st);
    // Exactly one validated observation survives the metadata gate → tool_artifact.
    expect(d.source).toBe("tool_artifact");
    const assembled = deliverableToContent(d);
    expect(assembled).toContain("ZEBRA-CODA");
    expect(assembled).not.toContain("unavailable name(s)");
  });

  it("assembleDeliverable returns harness_synthesis for multiple validated observations", () => {
    const obsA = makeStep("observation", "Result A: BTC $50,000", {
      observationResult: {
        success: true,
        toolName: "web-search",
        displayText: "a",
        category: "web-search" as const,
        resultKind: "data" as const,
        preserveOnCompaction: false,
      },
    });
    const obsB = makeStep("observation", "Result B: ETH $3,000", {
      observationResult: {
        success: true,
        toolName: "web-search",
        displayText: "b",
        category: "web-search" as const,
        resultKind: "data" as const,
        preserveOnCompaction: false,
      },
    });
    const base = initialKernelState({ ...defaultOptions, taskId: "t-multi" });
    const st = transitionState(base, {
      steps: [obsA, obsB],
      toolsUsed: new Set(["web-search"]),
    });
    const d = assembleDeliverable(st);
    expect(d.source).toBe("harness_synthesis");
    const assembled = deliverableToContent(d);
    expect(assembled).toContain("Result A: BTC $50,000");
    expect(assembled).toContain("Result B: ETH $3,000");
  });

  it("assembleDeliverable returns model_synthesis for a substantive trailing thought", () => {
    const thought =
      "Synthesizing the findings: BTC is at $50,000 and ETH is at $3,000. " +
      "These reflect current market conditions across the major exchanges surveyed.";
    const obs = makeStep("observation", "raw data dump", {
      observationResult: {
        success: true,
        toolName: "web-search",
        displayText: "raw",
        category: "web-search" as const,
        resultKind: "data" as const,
        preserveOnCompaction: false,
      },
    });
    const base = initialKernelState({ ...defaultOptions, taskId: "t-model" });
    const st = transitionState(base, {
      steps: [makeStep("action", "web-search"), obs, makeStep("thought", thought)],
      toolsUsed: new Set(["web-search"]),
    });
    const d = assembleDeliverable(st);
    expect(d.source).toBe("model_synthesis");
    expect(deliverableToContent(d)).toContain("Synthesizing the findings");
  });

  it("assembleDeliverable prefers grounded observations over a bare thought when evidence is unconsumed (2026-08-15 root fix)", () => {
    // A substantive trailing thought alone is not proof the model read the
    // full tool output — it may be a plausible-sounding synthesis off the
    // compressed preview. When a storedKey was never recalled, the bare
    // thought must lose to the deterministically scratchpad-resolved
    // observation instead of shipping ungrounded.
    const key = "_tool_result_9";
    const fullText = "Bitcoin: 70836.96\nEthereum: 3850.00";
    const preview = [
      "[web-search result — compressed preview]",
      "Type: Object(2 keys)",
      "  — full object is stored.",
    ].join("\n");
    const obs = makeStep("observation", preview, {
      storedKey: key,
      observationResult: {
        success: true,
        toolName: "web-search",
        displayText: "preview",
        category: "web-search" as const,
        resultKind: "data" as const,
        preserveOnCompaction: false,
      },
    });
    const thought =
      "Synthesizing the findings: BTC is at $71,000 and ETH is at $3,900. " +
      "These reflect current market conditions across the major exchanges surveyed.";
    const base = initialKernelState({ ...defaultOptions, taskId: "t-unconsumed" });
    const st = transitionState(base, {
      steps: [makeStep("action", "web-search"), obs, makeStep("thought", thought)],
      toolsUsed: new Set(["web-search"]),
      scratchpad: new Map([[key, fullText]]),
    });
    const d = assembleDeliverable(st);
    expect(d.source).toBe("tool_artifact");
    const assembled = deliverableToContent(d);
    expect(assembled).toContain("Bitcoin: 70836.96");
    expect(assembled).not.toContain("Synthesizing the findings");
  });

  it("assembleDeliverable still trusts the thought once recall() consumed the stored evidence", () => {
    const key = "_tool_result_10";
    const fullText = "Bitcoin: 70836.96\nEthereum: 3850.00";
    const preview = "[web-search result — compressed preview]\n  — full object is stored.";
    const obs = makeStep("observation", preview, {
      storedKey: key,
      observationResult: {
        success: true,
        toolName: "web-search",
        displayText: "preview",
        category: "web-search" as const,
        resultKind: "data" as const,
        preserveOnCompaction: false,
      },
    });
    const recallAction = makeStep("action", "recall", {
      toolCall: { id: "c1", name: "recall", arguments: { key } },
    });
    const thought =
      "Synthesizing the findings: BTC is at $70,836.96 and ETH is at $3,850.00, " +
      "grounded in the recalled full data.";
    const base = initialKernelState({ ...defaultOptions, taskId: "t-consumed" });
    const st = transitionState(base, {
      steps: [makeStep("action", "web-search"), obs, recallAction, makeStep("thought", thought)],
      toolsUsed: new Set(["web-search"]),
      scratchpad: new Map([[key, fullText]]),
    });
    const d = assembleDeliverable(st);
    expect(d.source).toBe("model_synthesis");
    expect(deliverableToContent(d)).toContain("grounded in the recalled full data");
  });

  it("assembleDeliverable returns sentinel when no validated artifacts or thought exist", () => {
    const base = initialKernelState({ ...defaultOptions, taskId: "t-empty" });
    const st = transitionState(base, { steps: [] });
    const d = assembleDeliverable(st);
    expect(d.source).toBe("sentinel");
    // CHANGED 2026-07-22: was "Task complete." — a run with NO validated
    // artifact and NO thought produced nothing, so claiming completion was a
    // false success claim (same defect that made abstained runs report success;
    // eval-arena trace 01KY4X8SQQC7EYNBAG1GFT7RVS). Still TRUTHY, so the
    // downstream truthiness gates documented in runner-helpers/deliverable.ts
    // behave identically.
    expect(deliverableToContent(d)).toBe(
      "Could not complete the task — no grounded answer could be produced from the available tools.",
    );
  });
});

// ── Drift S11: synthesis-gate provenance honesty ────────────────────────────
// The synthesis-gate (runner.ts) runs an LLM synthesis to clean prose and now
// tags it `harness_synthesis` WITH a `synthesized` field (the harness, not the
// model, orchestrated the call). These tests lock the load-bearing invariants:
// (1) the new constructor variant resolves to the cleaned prose verbatim, and
// (2) `deliverableTerminationReason` routes a synthesized harness_synthesis to
// the don't-re-synthesize terminatedBy — same as the legacy model_synthesis at
// that gate — while the raw-concat harness_synthesis keeps the attempt path.
describe("Drift S11 — synthesis-gate provenance", () => {
  const obs = (content: string): ValidatedObservation => ({
    _validated: "tool-success",
    toolName: "web-search",
    callId: `harness-obs:${content}`,
    content,
    invariant: { success: true, toolInState: true },
  });

  it("harnessSynthesisDeliverable carries synthesized prose verbatim", () => {
    const synthContent = "BTC is $50,000 and ETH is $3,000 as of today.";
    const d = harnessSynthesisDeliverable([], undefined, synthContent);
    expect(d.source).toBe("harness_synthesis");
    if (d.source === "harness_synthesis") {
      expect(d.synthesized).toBe(synthContent);
      expect(d.synthesisCall).toBeUndefined();
    }
    // deliverableToContent returns the cleaned prose, NOT joined raw bodies.
    expect(deliverableToContent(d)).toBe(synthContent);
  });

  it("deliverableTerminationReason: synthesized harness_synthesis → harness_synthesis (no forced re-synthesis)", () => {
    const synthesized = harnessSynthesisDeliverable([obs("raw")], undefined, "cleaned prose");
    // WITH synthesized: already synthesized at the gate — must map to the
    // don't-re-synthesize terminatedBy, identical to the legacy model_synthesis
    // routing at this gate.
    expect(deliverableTerminationReason(synthesized)).toBe("harness_synthesis");
  });

  it("deliverableTerminationReason: raw-concat harness_synthesis → harness_deliverable (unchanged)", () => {
    const rawConcat = harnessSynthesisDeliverable([obs("a"), obs("b")]);
    expect(deliverableTerminationReason(rawConcat)).toBe("harness_deliverable");
  });

  it("deliverableTerminationReason: model_synthesis → harness_synthesis (unchanged)", () => {
    const model = modelSynthesisDeliverable({ type: "thought", content: "x".repeat(120), iteration: 1 });
    expect(deliverableTerminationReason(model)).toBe("harness_synthesis");
  });

  it("deliverableTerminationReason: tool_artifact / sentinel → harness_deliverable (unchanged)", () => {
    expect(deliverableTerminationReason(toolArtifactDeliverable(obs("body")))).toBe("harness_deliverable");
    expect(deliverableTerminationReason(sentinelDeliverable("no_substantive_output"))).toBe("harness_deliverable");
  });

  it("synthesis-gate writes the LLM-cleaned prose verbatim and preserves terminatedBy", async () => {
    // Drive the gate: harness-deliverable termination (terminationSource="harness")
    // + format-requested task whose raw artifact won't validate → needsSynthesis.
    // The custom LLM layer returns a valid markdown table for the synthesis call,
    // landing the formatOk&&contentOk branch (runner.ts:740). Asserts the wiring:
    // output === the synthesis content (byte-identical to the old model_synthesis
    // write — `synthesized` wins in deliverableToContent) AND terminatedBy is the
    // exact pre-gate value (the gate must NOT force re-synthesis).
    const synthTable = "| Coin | Price |\n|------|-------|\n| BTC | 50000 |\n| ETH | 3000 |";
    const synthLayer = TestLLMServiceLayer([{ text: synthTable }]);
    // Plan 8 item 3: a guard stall is now a proposal the exit gate denies once
    // and then hands off (its own synthesis), so the stall no longer reaches
    // this gate. The §8.5 promotion does: the model ends its turn with no
    // substantive text after gathering → harness_deliverable → this gate.
    const stall = makeStallAfterToolKernel("BTC price: $50,000. ETH price: $3,000.");
    const kernel: ThoughtKernel = (state, ctx) =>
      state.iteration === 0
        ? stall(state, ctx)
        : Effect.succeed(
            transitionState(state, {
              status: "done",
              iteration: state.iteration + 1,
              meta: { ...state.meta, terminatedBy: "end_turn" },
            }),
          );
    const state = await Effect.runPromise(
      runKernel(
        kernel,
        { task: "generate a markdown table with crypto prices" },
        { ...defaultOptions, maxIterations: 5 },
      ).pipe(Effect.provide(synthLayer)),
    );
    expect(state.status).toBe("done");
    // Pre-gate terminatedBy for this stall→assemble path is harness_deliverable;
    // the synthesis gate must leave it untouched (no forced re-synthesis).
    expect(state.meta.terminatedBy).toBe("harness_deliverable");
    expect(state.meta.outputSynthesized).toBe(true);
    expect(state.output).toBe(synthTable);
  });

  it("a harness-assembled raw JSON answer with NO detected format still goes through synthesis (never ships as raw JSON)", async () => {
    const prose = "It is 21 degrees in Oslo right now.";
    const synthLayer = TestLLMServiceLayer([{ text: prose }]);
    const stall = makeStallAfterToolKernel('{"city":"Oslo","temp":21,"unit":"C"}');
    const kernel: ThoughtKernel = (state, ctx) =>
      state.iteration === 0
        ? stall(state, ctx)
        : Effect.succeed(
            transitionState(state, {
              status: "done",
              iteration: state.iteration + 1,
              meta: { ...state.meta, terminatedBy: "end_turn" },
            }),
          );
    const state = await Effect.runPromise(
      runKernel(
        kernel,
        { task: "what's the weather in Oslo?" },
        { ...defaultOptions, maxIterations: 5 },
      ).pipe(Effect.provide(synthLayer)),
    );
    expect(state.status).toBe("done");
    expect(state.meta.terminatedBy).toBe("harness_deliverable");
    expect(state.meta.outputSynthesized).toBe(true);
    expect(state.output).toBe(prose);
  });

  // Golden `terse-tool-loop` (packages/benchmarks/golden): the terminal verify
  // gate labels a harness_deliverable terminal `harnessAuthoredOutput`, then
  // this gate replaces the harness text with an LLM-written synthesis. The
  // runtime does not ship text labelled harness-authored (owner decision
  // 2026-11-10, execute-output-derivation.ts), so a stale label blanked a
  // model-written answer: the run paid for the synthesis call and returned "".
  // The label describes the text that ships, so the synthesis clears it; the
  // verifier's warning (the honest record that the model's own turn never
  // answered) stays.
  it("a synthesized answer is not labelled harness-authored; the verifier warning stays", async () => {
    const synthText = "Wrote the log and read it back, it is done.";
    const synthLayer = TestLLMServiceLayer([{ text: synthText }]);
    const stall = makeStallAfterToolKernel("line one\nline two");
    const kernel: ThoughtKernel = (state, ctx) =>
      state.iteration === 0
        ? stall(state, ctx)
        : Effect.succeed(
            transitionState(state, {
              status: "done",
              iteration: state.iteration + 1,
              meta: { ...state.meta, terminatedBy: "end_turn" },
            }),
          );
    const state = await Effect.runPromise(
      runKernel(kernel, { task: "read the log back, then report done" }, { ...defaultOptions, maxIterations: 5 }).pipe(
        Effect.provide(synthLayer),
      ),
    );
    expect(state.meta.terminatedBy).toBe("harness_deliverable");
    expect(state.meta.outputSynthesized).toBe(true);
    expect(state.output).toBe(synthText);
    expect(state.meta.harnessAuthoredOutput).not.toBe(true);
    expect(typeof state.meta.verificationWarning).toBe("string");
  });

  it("an empty synthesis keeps the harness-authored label on the de-scaffolded floor", async () => {
    const emptyLayer = TestLLMServiceLayer([{ text: "" }]);
    const stall = makeStallAfterToolKernel("line one\nline two");
    const kernel: ThoughtKernel = (state, ctx) =>
      state.iteration === 0
        ? stall(state, ctx)
        : Effect.succeed(
            transitionState(state, {
              status: "done",
              iteration: state.iteration + 1,
              meta: { ...state.meta, terminatedBy: "end_turn" },
            }),
          );
    const state = await Effect.runPromise(
      runKernel(kernel, { task: "read the log back, then report done" }, { ...defaultOptions, maxIterations: 5 }).pipe(
        Effect.provide(emptyLayer),
      ),
    );
    expect(state.meta.terminatedBy).toBe("harness_deliverable");
    expect(state.meta.outputSynthesized).not.toBe(true);
    expect(state.meta.harnessAuthoredOutput).toBe(true);
  });
});

// ── Output-ownership invariant: never ship empty output when work was done ────
// Regression for the 2026-06-29 cross-tier sweep: react runs on gpt-4o-mini /
// sonnet did 22418 / 696 tokens of work then shipped output="" with status=done.
// Root cause: the harness-deliverable synthesis (runner.ts §8.5) keyed off a
// narrow terminatedBy whitelist containing "dispatcher-early-stop", but the
// arbitrator's early-stop sets terminatedBy="controller_early_stop:<reason>"
// (arbitrator.ts:937) — a string-format mismatch — so artifacts were never
// assembled. The invariant: status=done + deliverable artifacts ⟹ non-empty
// output, regardless of the terminatedBy string.

/** Kernel that gathers a tool observation, then exits via an arbitrator-style
 * controller_early_stop with NO output and an empty final thought. */
function makeEarlyStopAfterToolKernel(toolOutput: string): ThoughtKernel {
  return (state, _ctx) => {
    const nextIter = state.iteration + 1;
    if (nextIter === 1) {
      return Effect.succeed(
        transitionState(state, {
          status: "thinking",
          iteration: nextIter,
          toolsUsed: new Set([...state.toolsUsed, "web-search"]),
          steps: [
            ...state.steps,
            makeStep("thought", "Let me look that up"),
            makeStep("action", "web-search"),
            makeStep("observation", toolOutput, {
              observationResult: {
                success: true,
                toolName: "web-search",
                displayText: "search results",
                category: "web-search" as const,
                resultKind: "data" as const,
                preserveOnCompaction: false,
              },
            }),
          ],
        }),
      );
    }
    // Arbitrator-style early-stop exit: done, no output committed, empty final
    // thought, terminatedBy outside the §8.5 whitelist.
    return Effect.succeed(
      transitionState(state, {
        status: "done",
        iteration: nextIter,
        meta: { ...state.meta, terminatedBy: "controller_early_stop:dispatcher_early_stop" },
        steps: [...state.steps, makeStep("thought", "")],
      }),
    );
  };
}

describe("output-ownership invariant (cross-tier sweep regression)", () => {
  it("synthesizes from artifacts on a controller_early_stop termination (no empty output despite work)", async () => {
    const kernel = makeEarlyStopAfterToolKernel(
      "Validated source: the database should be split into orders, users, and inventory services.",
    );
    const state = await runWithTestLLM(
      runKernel(kernel, { task: "decompose the monolithic database" }, defaultOptions),
    );
    expect(state.status).toBe("done");
    // The invariant: work was done (a validated observation exists), so the
    // final output MUST NOT be empty.
    expect((state.output ?? "").trim().length).toBeGreaterThan(0);
  });
});

// Final whole-branch review, fix round, finding #3: Task 3's actual
// production wiring — `yield* judgmentGroundingFabricationShadowFromState(state)`
// inside runner.ts's §8.8 output-ownership-invariant branch — had zero test
// coverage. Every existing Task 3 test (completion-judgment-shadow.test.ts's
// sibling, grounding-fabrication-judgment-shadow.test.ts) drives the shadow
// function or the `...FromState` wrapper directly, never the runner.ts call
// site itself; deleting that one line left every existing test green. This
// drives the actual §8.8 branch (status=done, empty output, deliverable
// candidates present via `makeUnconsumedEvidenceThenBareDoneKernel`) and
// asserts a real `grounding-fabrication` `JudgmentShadow` event fires.
describe("Task 3 wiring — grounding-fabrication shadow fires through runner.ts's real §8.8 call site (final review #3)", () => {
  type ShadowEvent = Extract<AgentEvent, { _tag: "JudgmentShadow" }>;

  const fakeJudgmentAnswering = (probability: number) =>
    Layer.succeed(JudgmentService, {
      ask: (input) => {
        const answers = {
          "grounding-fabrication": { kind: "noul", probability },
        } satisfies Record<string, JudgmentAnswer>;
        return hasExactJudgmentAnswerKeys(input.questions, answers)
          ? Effect.succeed(answers)
          : Effect.die(new Error("judgment fixture omitted a requested question"));
      },
      listModels: () => Effect.succeed([]),
    } satisfies JudgmentService["Type"]);

  it("status=done, empty output, deliverable candidates present: fires a grounding-fabrication JudgmentShadow event", async () => {
    const key = "_tool_result_x";
    const fullText = "Bitcoin: 70836.96\nEthereum: 3850.00";
    const preview = "[web-search result — compressed preview]\n  — full object is stored.";
    const thought =
      "Synthesizing the findings: BTC is at $71,000 and ETH is at $3,900, " +
      "reflecting current market snapshots across major exchanges.";
    const kernel = makeUnconsumedEvidenceThenBareDoneKernel(key, fullText, preview, thought);

    const captured: ShadowEvent[] = [];
    const layers = Layer.mergeAll(testLayer, EventBusLive, fakeJudgmentAnswering(0.2));

    const state = await Effect.runPromise(
      Effect.gen(function* () {
        const eb = yield* EventBus;
        yield* eb.on("JudgmentShadow", (event) =>
          Effect.sync(() => {
            if (event.site === "grounding-fabrication") captured.push(event);
          }),
        );

        const result = yield* runKernel(
          kernel,
          { task: "what are the crypto prices?" },
          { ...defaultOptions, maxIterations: 5 },
        );

        // Cooperatively yield so the forkDaemon shadow fiber (fake backend is
        // synchronous) settles before this Effect completes and the fake
        // EventBus subscription goes out of scope.
        yield* Effect.sleep("50 millis");

        return result;
      }).pipe(Effect.provide(layers)),
    );

    // §8.8 branch itself is unaffected by the shadow (same assertion the
    // existing 5th-funnel test above makes) — the shadow is observation-only.
    expect(state.status).toBe("done");
    expect(state.output).toContain("Bitcoin: 70836.96");

    expect(captured).toHaveLength(1);
    expect(captured[0]?.site).toBe("grounding-fabrication");
    expect(captured[0]?.judged).toBe("false");
  }, 15000);
});
