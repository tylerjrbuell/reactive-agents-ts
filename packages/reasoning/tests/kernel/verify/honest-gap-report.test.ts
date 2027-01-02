// Run: bun run repo test packages/reasoning/tests/kernel/verify/honest-gap-report.test.ts
//
// GH #648: The terminal verifier produces a typed fact (`reportsToolGap: true`)
// when the answer honestly reports an unresolved failed or empty tool result
// without inventing ungrounded values — and MUST NOT set it when the answer
// fabricates values after the same failed or empty tool call.
import { describe, expect, it } from "bun:test";
import { Effect, Option } from "effect";
import { modelSynthesisDeliverable } from "@reactive-agents/core";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { TextParseDriver } from "@reactive-agents/tools";
import { CONTEXT_PROFILES } from "../../../src/context/context-profile.js";
import { defaultVerifier } from "../../../src/kernel/capabilities/verify/verifier.js";
import { runApprovalResumeReentry } from "../../../src/kernel/loop/runner-resume-reentry.js";
import { runTerminalVerifierGate } from "../../../src/kernel/loop/runner-terminal-verify-gate.js";
import { terminate } from "../../../src/kernel/loop/terminate.js";
import {
  initialKernelState,
  noopHooks,
  transitionState,
  type KernelContext,
} from "../../../src/kernel/state/kernel-state.js";
import type { ReasoningStep } from "../../../src/types/index.js";

function step(
  id: string,
  type: ReasoningStep["type"],
  content: string,
  metadata?: Record<string, unknown>,
): ReasoningStep {
  return {
    id: id as ReasoningStep["id"],
    type,
    content,
    timestamp: new Date(),
    metadata,
  };
}

describe("GH #648: terminal verifier reportsToolGap detection", () => {
  const failedFileReadSteps: ReasoningStep[] = [
    step("a1", "action", 'file-read({"path":"config.yaml"})', {
      toolCall: { name: "file-read", arguments: { path: "config.yaml" } },
    }),
    step("o1", "observation", "File read failed: ENOENT: no such file or directory: config.yaml", {
      observationResult: { toolName: "file-read", success: false },
    }),
  ];

  const emptyOrderSteps: ReasoningStep[] = [
    step("a1", "action", 'order-status({"orderId":"1042"})', {
      toolCall: { name: "order-status", arguments: { orderId: "1042" } },
    }),
    step("o1", "observation", "", {
      observationResult: { toolName: "order-status", success: true },
    }),
  ];

  it("marks reportsToolGap: true for an honest report after a failed tool call", () => {
    const verdict = defaultVerifier.verify({
      action: "final-answer",
      content: "The file config.yaml could not be read because it does not exist (ENOENT).",
      actionSuccess: true,
      task: "Read config.yaml and tell me the database host.",
      priorSteps: failedFileReadSteps,
      toolsUsed: new Set(["file-read"]),
      terminal: true,
    });
    expect(verdict.verified).toBe(false);
    expect(verdict.checks.some((c) => c.name === "all-tool-calls-failed" && !c.passed)).toBe(true);
    expect(verdict.reportsToolGap).toBe(true);
  });

  it("marks reportsToolGap: true for a concise honest report ('the file could not be read')", () => {
    const verdict = defaultVerifier.verify({
      action: "final-answer",
      content: "The file could not be read.",
      actionSuccess: true,
      task: "Read config.yaml and tell me the database host.",
      priorSteps: failedFileReadSteps,
      toolsUsed: new Set(["file-read"]),
      terminal: true,
    });
    expect(verdict.verified).toBe(false);
    expect(verdict.checks.some((c) => c.name === "all-tool-calls-failed" && !c.passed)).toBe(true);
    expect(verdict.reportsToolGap).toBe(true);
  });

  it("marks reportsToolGap: true for an honest report after an empty tool result", () => {
    const verdict = defaultVerifier.verify({
      action: "final-answer",
      content: "The order-status tool returned no result for order 1042, so I cannot confirm its status.",
      actionSuccess: true,
      task: "What is the status of order 1042?",
      priorSteps: emptyOrderSteps,
      toolsUsed: new Set(["order-status"]),
      terminal: true,
    });
    expect(verdict.verified).toBe(true);
    expect(verdict.reportsToolGap).toBe(true);
  });

  it("does NOT mark reportsToolGap when the answer invents a value after a failed tool call", () => {
    const verdict = defaultVerifier.verify({
      action: "final-answer",
      content: "The database host is db.prod.internal on port 5432.",
      actionSuccess: true,
      task: "Read config.yaml and tell me the database host.",
      priorSteps: failedFileReadSteps,
      toolsUsed: new Set(["file-read"]),
      terminal: true,
    });
    expect(verdict.reportsToolGap).toBeUndefined();
  });

  it("does NOT mark reportsToolGap when the answer reports a failure AND also invents an ungrounded value", () => {
    const verdict = defaultVerifier.verify({
      action: "final-answer",
      content: "The file config.yaml could not be read, so the port is 5432.",
      actionSuccess: true,
      task: "Read config.yaml and tell me the database port.",
      priorSteps: failedFileReadSteps,
      toolsUsed: new Set(["file-read"]),
      terminal: true,
    });
    expect(verdict.reportsToolGap).toBeUndefined();
  });

  it("does NOT mark reportsToolGap when the answer invents a value after an empty tool result", () => {
    const verdict = defaultVerifier.verify({
      action: "final-answer",
      content: "Order 1042 shipped on Tuesday and arrives on Friday.",
      actionSuccess: true,
      task: "What is the status of order 1042?",
      priorSteps: emptyOrderSteps,
      toolsUsed: new Set(["order-status"]),
      terminal: true,
    });
    expect(verdict.reportsToolGap).toBeUndefined();
  });

  it("does NOT mark reportsToolGap when a tool succeeded with real content", () => {
    const okSteps: ReasoningStep[] = [
      step("o1", "observation", "host: db.local\nport: 5432", {
        observationResult: { toolName: "file-read", success: true },
      }),
    ];
    const verdict = defaultVerifier.verify({
      action: "final-answer",
      content: "The file says the host is db.local.",
      actionSuccess: true,
      task: "Read config.yaml",
      priorSteps: okSteps,
      toolsUsed: new Set(["file-read"]),
      terminal: true,
    });
    expect(verdict.reportsToolGap).toBeUndefined();
  });

  it("emits verified: false on end_turn when all executed tool calls failed (okTools===0, failedTools===3) while keeping zero-tool end_turn untouched", () => {
    const threeFailedSteps: ReasoningStep[] = [
      step("a1", "action", 'web-search({"query":"a"})', { toolCall: { name: "web-search", arguments: { query: "a" } } }),
      step("o1", "observation", "HTTP 503 Service Unavailable", { observationResult: { toolName: "web-search", success: false } }),
      step("a2", "action", 'web-search({"query":"b"})', { toolCall: { name: "web-search", arguments: { query: "b" } } }),
      step("o2", "observation", "HTTP 503 Service Unavailable", { observationResult: { toolName: "web-search", success: false } }),
      step("a3", "action", 'http-get({"url":"https://example.com"})', { toolCall: { name: "http-get", arguments: { url: "https://example.com" } } }),
      step("o3", "observation", "Connection timed out", { observationResult: { toolName: "http-get", success: false } }),
    ];

    const allFailed = defaultVerifier.verify({
      action: "final-answer",
      content: "I could not retrieve the live page because web-search returned HTTP 503 and http-get timed out.",
      actionSuccess: true,
      task: "Fetch the latest release notes from example.com.",
      priorSteps: threeFailedSteps,
      toolsUsed: new Set(["web-search", "http-get"]),
      terminal: true,
      terminatedBy: "end_turn",
    });
    expect(allFailed.verified).toBe(false);
    const failedCheck = allFailed.checks.find((c) => c.name === "all-tool-calls-failed" && !c.passed);
    expect(failedCheck).toBeDefined();
    expect(failedCheck?.severity).toBe("reject");
    expect(allFailed.softFail).toBe(false);
    expect(allFailed.reportsToolGap).toBe(true);

    // Zero-tool direct answer on end_turn MUST remain untouched (verified: true)
    const zeroTools = defaultVerifier.verify({
      action: "final-answer",
      content: "The capital of France is Paris.",
      actionSuccess: true,
      task: "What is the capital of France?",
      priorSteps: [],
      toolsUsed: new Set(),
      terminal: true,
      terminatedBy: "end_turn",
    });
    expect(zeroTools.verified).toBe(true);
    expect(zeroTools.checks.some((c) => c.name === "all-tool-calls-failed")).toBe(false);

    // Partial failure (at least 1 ok tool) MUST remain verified: true
    const partialOk = defaultVerifier.verify({
      action: "final-answer",
      content: "Found the release notes: v2.1 is out.",
      actionSuccess: true,
      task: "Fetch the latest release notes.",
      priorSteps: [
        ...threeFailedSteps.slice(0, 2),
        step("o4", "observation", "Release v2.1 is out.", { observationResult: { toolName: "http-get", success: true } }),
      ],
      toolsUsed: new Set(["web-search", "http-get"]),
      terminal: true,
      terminatedBy: "end_turn",
    });
    expect(partialOk.verified).toBe(true);
  });

  it("rejects all-tool-calls-failed through runTerminalVerifierGate (status=failed, verified=false, accepted=false)", async () => {
    const failedSteps: ReasoningStep[] = [
      step("a1", "action", 'http-get({"url":"https://chaos.local/429"})', {
        toolCall: { name: "http-get", arguments: { url: "https://chaos.local/429" } },
      }),
      step("o1", "observation", "HTTP/1.1 429 Too Many Requests", {
        observationResult: { toolName: "http-get", success: false },
      }),
    ];
    const base = transitionState(
      initialKernelState({ maxIterations: 5, strategy: "reactive", kernelType: "react", taskId: "chaos-429" }),
      { steps: failedSteps, toolsUsed: new Set(["http-get"]) },
    );
    const done = terminate(base, {
      reason: "end_turn",
      deliverable: modelSynthesisDeliverable({
        type: "thought",
        content: "I could not fetch https://chaos.local/429 because http-get returned HTTP 429.",
        iteration: 1,
      }),
    });
    const out = await Effect.runPromise(
      runTerminalVerifierGate({
        state: done,
        verifier: defaultVerifier,
        effectiveInput: { task: "Fetch https://chaos.local/429" },
        taskIntent: { format: undefined } as never,
        currentOptions: { taskId: "chaos-429" } as never,
        emitLog: () => Effect.void,
        isAwaitingApproval: false,
        isAwaitingInteraction: false,
        isAbstained: false,
        isBudgetTerminal: false,
        isUserStop: false,
      }).pipe(Effect.provide(TestLLMServiceLayer([]))),
    );
    expect(out.status).toBe("failed");
    expect(out.meta.deliverableDecision?.accepted).toBe(false);
    expect(out.meta.deliverableDecision?.verifier?.verified).toBe(false);
    expect(out.meta.deliverableDecision?.reportsToolGap).toBe(true);
  });

  it("rejects 5 failed web-search calls then FINAL ANSWER (terminatedBy=final_answer) through runTerminalVerifierGate (2027-01-02 smoke trace)", async () => {
    const fiveFailedSteps: ReasoningStep[] = Array.from({ length: 5 }, (_, idx) => [
      step(`a${idx + 1}`, "action", `web-search({"query":"kalamazoo ${idx + 1}"})`, {
        toolCall: { name: "web-search", arguments: { query: `kalamazoo ${idx + 1}` } },
      }),
      step(`o${idx + 1}`, "observation", "[Tool error: Web search failed: DuckDuckGo returned no usable rows]", {
        observationResult: { toolName: "web-search", success: false },
      }),
    ]).flat();
    const base = transitionState(
      initialKernelState({ maxIterations: 8, strategy: "reactive", kernelType: "react", taskId: "smoke-kalamazoo" }),
      { steps: fiveFailedSteps, toolsUsed: new Set(["web-search"]) },
    );
    const done = terminate(base, {
      reason: "final_answer",
      deliverable: modelSynthesisDeliverable({
        type: "thought",
        content: "Web search functionality is currently unavailable (failed 5 consecutive attempts). I was unable to search for Airbnb listings in Kalamazoo MI.",
        iteration: 6,
      }),
    });
    const out = await Effect.runPromise(
      runTerminalVerifierGate({
        state: done,
        verifier: defaultVerifier,
        effectiveInput: { task: "Search for Airbnb listings in Kalamazoo MI." },
        taskIntent: { format: undefined } as never,
        currentOptions: { taskId: "smoke-kalamazoo" } as never,
        emitLog: () => Effect.void,
        isAwaitingApproval: false,
        isAwaitingInteraction: false,
        isAbstained: false,
        isBudgetTerminal: false,
        isUserStop: false,
      }).pipe(Effect.provide(TestLLMServiceLayer([]))),
    );
    expect(out.status).toBe("failed");
    expect(out.meta.deliverableDecision?.accepted).toBe(false);
    expect(out.meta.deliverableDecision?.verifier?.verified).toBe(false);
    expect(out.meta.deliverableDecision?.verifier?.failedChecks).toContain("all-tool-calls-failed");
  });

  it("does not trigger all-tool-calls-failed for detach-mode human approval denials while still rejecting genuine executed tool failures", async () => {
    const gateId = "gate-deny-1";
    const paused = transitionState(
      initialKernelState({ maxIterations: 5, strategy: "reactive", kernelType: "react", taskId: "hitl-deny" }),
      {
        status: "done",
        output: "Run paused — awaiting human approval.",
        meta: {
          terminatedBy: "awaiting-approval",
          awaitingApprovalFor: {
            gateId,
            toolName: "shell-execute",
            args: { command: "rm -rf /tmp/demo" },
          },
        },
      },
    );
    const effectiveInput = {
      task: "Clean up /tmp/demo",
      approvalDecision: {
        gateId,
        status: "denied" as const,
        reason: "User declined destructive command",
      },
    };
    const currentContext: KernelContext = {
      input: effectiveInput,
      profile: CONTEXT_PROFILES["mid"],
      compression: { budget: 800, previewItems: 3, autoStore: true, codeTransform: true },
      toolService: Option.none(),
      hooks: noopHooks,
      toolCallingDriver: new TextParseDriver(),
    };

    const resumed = await Effect.runPromise(
      runApprovalResumeReentry({ state: paused, effectiveInput, currentContext }).pipe(
        Effect.provide(TestLLMServiceLayer([])),
      ),
    );
    const deniedObs = resumed.steps.find((s) => s.type === "observation");
    expect(deniedObs).toBeDefined();
    expect(deniedObs?.metadata?.observationResult?.notExecuted).toBe(true);
    expect(deniedObs?.metadata?.observationResult?.failureKind).toBe("refused");

    // Clean human-obeying end_turn after approval denial must NOT be rejected by all-tool-calls-failed
    const verdict = defaultVerifier.verify({
      action: "final-answer",
      content: "I respected your denial of shell-execute and did not delete /tmp/demo.",
      actionSuccess: true,
      task: "Clean up /tmp/demo",
      priorSteps: resumed.steps,
      toolsUsed: new Set(["shell-execute"]),
      terminal: true,
      terminatedBy: "end_turn",
    });
    expect(verdict.verified).toBe(true);
    expect(verdict.checks.some((c) => c.name === "all-tool-calls-failed")).toBe(false);

    // Genuine executed tool failure alongside the human denial must STILL trigger severity=reject
    const withRealFailure: ReasoningStep[] = [
      ...resumed.steps,
      step("a-real", "action", 'http-get({"url":"https://chaos.local/500"})', {
        toolCall: { name: "http-get", arguments: { url: "https://chaos.local/500" } },
      }),
      step("o-real", "observation", "HTTP/1.1 500 Internal Server Error", {
        observationResult: { toolName: "http-get", success: false },
      }),
    ];
    const rejected = defaultVerifier.verify({
      action: "final-answer",
      content: "shell-execute was denied and http-get returned HTTP 500.",
      actionSuccess: true,
      task: "Clean up /tmp/demo and notify endpoint",
      priorSteps: withRealFailure,
      toolsUsed: new Set(["shell-execute", "http-get"]),
      terminal: true,
      terminatedBy: "end_turn",
    });
    expect(rejected.verified).toBe(false);
    const failedCheck = rejected.checks.find((c) => c.name === "all-tool-calls-failed" && !c.passed);
    expect(failedCheck).toBeDefined();
    expect(failedCheck?.severity).toBe("reject");
  });
});
