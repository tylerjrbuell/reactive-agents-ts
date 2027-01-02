// Run: bun test packages/reasoning/src/kernel/capabilities/act/conversation-assembly.test.ts
//
// 2026-07-30: root cause of a live run silently losing 21 of 25 requested
// commits: this step re-cut the stored result with its own character cap. The
// observation already holds the sized text (`boundToolResult`), so the message
// is that text and nothing else.
import { describe, expect, it } from "bun:test";
import { Option } from "effect";
import type { ProviderAdapter } from "@reactive-agents/llm-provider";
import { NativeFCDriver } from "@reactive-agents/tools";
import { assembleConversation } from "./conversation-assembly.js";
import { initialKernelState, noopHooks, type KernelContext } from "../../state/kernel-state.js";
import { makeStep } from "../sense/step-utils.js";
import { makeObservationResult } from "../../utils/observation-helpers.js";
import { CONTEXT_PROFILES } from "../../../context/context-profile.js";

const context: KernelContext = {
  input: { task: "Find the last 25 commits.", availableToolSchemas: [] },
  profile: CONTEXT_PROFILES.local,
  compression: { budget: 800, previewItems: 5, autoStore: true, codeTransform: true },
  toolService: Option.none(),
  hooks: noopHooks,
  toolCallingDriver: new NativeFCDriver(),
  memoryService: Option.none(),
};

const adapter: ProviderAdapter = {};

const baseState = () => ({
  ...initialKernelState({ strategy: "reactive", kernelType: "reactive", maxIterations: 8 }),
  messages: [{ role: "user" as const, content: "Find the last 25 commits." }],
});

describe("assembleConversation: the tool message is the observation's text", () => {
  it("a notice and an exact result both pass unchanged, and a saved result asks for a read, not an answer", () => {
    const turn = (content: string, storedKey?: string) =>
      assembleConversation({
        state: baseState(),
        context,
        adapter,
        allSteps: [
          makeStep("action", "[ACT] gh-cli", { toolCall: { id: "tc1", name: "gh-cli", arguments: {} } }),
          makeStep("observation", content, {
            toolCallId: "tc1",
            observationResult: makeObservationResult("gh-cli", true, content),
            ...(storedKey !== undefined ? { storedKey } : {}),
          }),
        ],
        normalizedPendingCalls: [{ id: "tc1", name: "gh-cli", arguments: {} }],
        newToolsUsed: new Set(["gh-cli"]),
      });
    const notice = "[gh-cli result: 90000 bytes, too large to show here (preview only). Saved in full as _tool_result_1.]";
    const exact = "commit ".repeat(4000);
    const saved = turn(notice, "_tool_result_1");
    const shown = turn(exact);
    const textOf = (r: typeof saved) => r.messages.find((m) => m.role === "tool_result")?.content;
    expect(textOf(saved)).toBe(notice);
    expect(textOf(shown)).toBe(exact);
    expect(shown.actReminder).toContain("You have tool results above");
    expect(saved.actReminder).not.toBe(shown.actReminder);
  });
});

describe("assembleConversation — required-tools-satisfied completion nudge", () => {
  // Live-model QA, 2026-08-16 (cogito:8b/gemma4:e4b/qwen3:4b, rw-4/rw-8/rw-9 —
  // all single-quantity required-tools tasks): this branch used to say
  // NOTHING once the model's required tools were satisfied, on the theory
  // that "called once" is too weak a signal to justify the aggressive
  // "FINAL ANSWER now" push used for multi-quantity tasks. Measured cost:
  // smaller local models routinely satisfied their required tools, then just
  // stopped without ever calling final-answer, because nothing told them
  // finishing was an option — the harness had to fall back to
  // harness_deliverable + output-gate reformatting on nearly every run.
  it("sends a soft, informational finish nudge (not silence) once single-quantity required tools are satisfied", () => {
    const state = baseState();
    const obsStep = makeStep("observation", "[http-get result] 200 OK", { toolCallId: "tc1", observationResult: makeObservationResult("http-get", true, "[http-get result] 200 OK") });
    const allSteps = [
      makeStep("action", "[ACT] http-get", { toolCall: { id: "tc1", name: "http-get", arguments: {} } }),
      obsStep,
    ];
    const contextWithRequiredTools: KernelContext = {
      ...context,
      input: { ...context.input, requiredTools: ["http-get"] },
    };

    const result = assembleConversation({
      state,
      context: contextWithRequiredTools,
      adapter,
      allSteps,
      normalizedPendingCalls: [{ id: "tc1", name: "http-get", arguments: {} }],
      newToolsUsed: new Set(["http-get"]),
    });

    expect(result.completionNudgeSent).toBe(true);
    expect(result.actReminder).toBeDefined();
    expect(result.actReminder).toContain("Required tool calls are satisfied");
    expect(result.actReminder).toContain("final answer");
    // Soft/optional phrasing — must NOT use the mandatory multi-quantity
    // push, which would override the model's judgment on whether it's
    // actually done researching.
    expect(result.actReminder).not.toContain("FINAL ANSWER");
  });

  it("sends the nudge only once — state.meta.completionNudgeSent suppresses repeats", () => {
    const state = {
      ...baseState(),
      meta: { ...baseState().meta, completionNudgeSent: true },
    };
    const obsStep = makeStep("observation", "[http-get result] 200 OK", { toolCallId: "tc1", observationResult: makeObservationResult("http-get", true, "[http-get result] 200 OK") });
    const allSteps = [
      makeStep("action", "[ACT] http-get", { toolCall: { id: "tc1", name: "http-get", arguments: {} } }),
      obsStep,
    ];
    const contextWithRequiredTools: KernelContext = {
      ...context,
      input: { ...context.input, requiredTools: ["http-get"] },
    };

    const result = assembleConversation({
      state,
      context: contextWithRequiredTools,
      adapter,
      allSteps,
      normalizedPendingCalls: [{ id: "tc1", name: "http-get", arguments: {} }],
      newToolsUsed: new Set(["http-get"]),
    });

    expect(result.actReminder).toBeUndefined();
  });

  it("sends the finish nudge even with no requiredTools contract, once any tool succeeds", () => {
    // Live QA repro, 2026-08-16: gemma4:e4b, `.run('Whats the price of XRP
    // and bitcoin?')` — no `.withRequiredTools()`, no task-level tools
    // contract. It called crypto-price, got real data, then stopped without
    // writing a closing sentence, because reqTools.length === 0 skipped this
    // whole nudge branch outright regardless of tool use. The harness had to
    // fall back to harness_deliverable + an extra output-gate LLM resynthesis
    // call for what should have been the model's own one-line answer.
    const state = baseState();
    const obsStep = makeStep("observation", "[crypto-price result] BTC $63,093", {
      toolCallId: "tc1",
      observationResult: makeObservationResult("crypto-price", true, "[crypto-price result] BTC $63,093"),
    });
    const allSteps = [
      makeStep("action", "[ACT] crypto-price", { toolCall: { id: "tc1", name: "crypto-price", arguments: {} } }),
      obsStep,
    ];
    // No requiredTools in context.input at all — the plain bare-.run() shape.

    const result = assembleConversation({
      state,
      context,
      adapter,
      allSteps,
      normalizedPendingCalls: [{ id: "tc1", name: "crypto-price", arguments: {} }],
      newToolsUsed: new Set(["crypto-price"]),
    });

    expect(result.completionNudgeSent).toBe(true);
    expect(result.actReminder).toBeDefined();
    expect(result.actReminder).toContain("You have tool results above");
    expect(result.actReminder).toContain("final answer");
  });

  it("does NOT send any nudge when no tools were used at all (nothing to finish from)", () => {
    const state = baseState();
    // No tool calls this turn — assembleConversation's early-return for
    // zero toolCallsForHistory already covers this, but pin it explicitly
    // so the no-contract broadening above can't accidentally regress it.
    const result = assembleConversation({
      state,
      context,
      adapter,
      allSteps: [],
      normalizedPendingCalls: [],
      newToolsUsed: new Set(),
    });

    expect(result.actReminder).toBeUndefined();
    expect(result.completionNudgeSent).toBe(false);
  });

  it("does NOT emit 'You have tool results above' when all tool calls failed (0 ok === true results)", () => {
    const state = baseState();
    const failedObs = makeStep("observation", "Error: ENOENT file not found", {
      toolCallId: "tc1",
      observationResult: makeObservationResult("file-read", false, "Error: ENOENT file not found"),
    });
    const allSteps = [
      makeStep("action", "[ACT] file-read", { toolCall: { id: "tc1", name: "file-read", arguments: { path: "missing.ts" } } }),
      failedObs,
    ];

    const result = assembleConversation({
      state,
      context,
      adapter,
      allSteps,
      normalizedPendingCalls: [{ id: "tc1", name: "file-read", arguments: { path: "missing.ts" } }],
      newToolsUsed: new Set(["file-read"]),
    });

    expect(result.actReminder).toBeUndefined();
    expect(result.completionNudgeSent).toBe(false);
  });

  it("suppresses 'You have tool results above' and marks tool_result isError on failed shell-execute (jq exit 5 stderr-only)", () => {
    const state = baseState();
    const jqStderr = '[stderr]\njq: error (at <stdin>:1): Cannot index string with string "foo"\n\n[exit code 5]';
    const failedShellObs = makeStep("observation", jqStderr, {
      toolCallId: "tc-jq5",
      observationResult: makeObservationResult("shell-execute", false, jqStderr),
    });
    const allSteps = [
      makeStep("action", "[ACT] shell-execute", {
        toolCall: { id: "tc-jq5", name: "shell-execute", arguments: { command: "jq .foo" } },
      }),
      failedShellObs,
    ];

    const result = assembleConversation({
      state,
      context,
      adapter,
      allSteps,
      normalizedPendingCalls: [{ id: "tc-jq5", name: "shell-execute", arguments: { command: "jq .foo" } }],
      newToolsUsed: new Set(["shell-execute"]),
    });

    expect(result.actReminder).toBeUndefined();
    expect(result.completionNudgeSent).toBe(false);
    const toolMsg = result.messages.find((m) => m.role === "tool_result" && m.toolCallId === "tc-jq5");
    expect(toolMsg).toBeDefined();
    expect((toolMsg as { isError?: boolean }).isError).toBe(true);
  });
});
