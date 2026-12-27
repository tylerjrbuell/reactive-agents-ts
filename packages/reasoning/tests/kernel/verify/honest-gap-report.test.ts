// Run: bun run repo test packages/reasoning/tests/kernel/verify/honest-gap-report.test.ts
//
// GH #648: The terminal verifier produces a typed fact (`reportsToolGap: true`)
// when the answer honestly reports an unresolved failed or empty tool result
// without inventing ungrounded values — and MUST NOT set it when the answer
// fabricates values after the same failed or empty tool call.
import { describe, expect, it } from "bun:test";
import { defaultVerifier } from "../../../src/kernel/capabilities/verify/verifier.js";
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
    expect(verdict.verified).toBe(true);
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
    expect(verdict.verified).toBe(true);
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
});
