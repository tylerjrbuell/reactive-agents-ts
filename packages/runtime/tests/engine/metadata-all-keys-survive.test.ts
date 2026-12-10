// Run: bun test packages/runtime/tests/engine/metadata-all-keys-survive.test.ts --timeout 20000
//
// Every key the engine reads off a strategy result survives the two boundaries:
// `normalizeReasoningResult` (decoder table in engine/util.ts) and result
// assembly (engine/execute-result-assembly.ts). The fixture is typed over
// `EngineMetadataKey`, so a key added to `ENGINE_METADATA_KEYS` fails
// compilation here until it has a value; a missing decoder fails the first test,
// a missing forward fails the second.
//
// Red-on-cut: replace any entry of ENGINE_METADATA_DECODERS (util.ts) with
// `() => undefined`; the first test names the dropped key.
import { describe, expect, it } from "bun:test";
import type { AgentId, Task, TaskId } from "@reactive-agents/core";
import {
  assembleTaskResult,
  ENGINE_METADATA_DESTINATION,
} from "../../src/engine/execute-result-assembly.js";
import {
  ENGINE_METADATA_KEYS,
  normalizeReasoningResult,
  type EngineMetadataKey,
} from "../../src/engine/util.js";
import type { ExecutionContext } from "../../src/types.js";

const FIXTURE: Record<EngineMetadataKey, unknown> = {
  inputTokens: 60,
  outputTokens: 40,
  kernelIterations: 3,
  strategyFallback: true,
  planOnly: true,
  confidence: 0.9,
  llmCalls: 7,
  terminatedBy: "final_answer",
  rawTerminatedBy: "budget-limit:tokens:1/0",
  selectedStrategy: "plan-execute-reflect",
  harnessAuthoredOutput: true,
  awaitingApprovalFor: { gateId: "g1", toolName: "shell-execute", args: { cmd: "ls" } },
  awaitingInteractionFor: { interactionId: "i1", kind: "form", prompt: "p", schemaJson: "{}" },
  abstention: { reason: "no evidence", missing: ["web-search"] },
  outstandingCriteria: ["c1"],
  budgetTerminalPartial: true,
  verificationWarning: "unverified",
  verdict: { enforced: true, failed: ["grounding-on-required"] },
  extensions: { plan: { steps: 2 } },
  runLedger: [{ kind: "claim" }],
  scratchpad: { _tool_result_1: "full text" },
  lastDialectObserved: "fenced-json",
};

const BASE = { duration: 1, cost: 0, tokensUsed: 100, stepsCount: 2 };

const TASK: Task = {
  id: "t1" as TaskId,
  agentId: "a1" as AgentId,
  type: "query",
  input: { question: "q" },
  priority: "medium",
  status: "running",
  metadata: { tags: [] },
  createdAt: new Date(),
};

function makeCtx(): ExecutionContext {
  return {
    taskId: "t1",
    agentId: "a1",
    sessionId: "s1",
    phase: "complete",
    agentState: "completed",
    iteration: 1,
    maxIterations: 4,
    messages: [],
    toolResults: [],
    cost: 0,
    tokensUsed: 100,
    startedAt: new Date(),
    metadata: {},
  };
}

const normalized = () =>
  normalizeReasoningResult({ output: "done", status: "completed", metadata: { ...BASE, ...FIXTURE } });

describe("engine metadata: every key survives normalizeReasoningResult", () => {
  it("lists exactly the fixture keys", () => {
    const listed: string[] = [...ENGINE_METADATA_KEYS];
    expect(listed.sort()).toEqual(Object.keys(FIXTURE).sort());
  });

  for (const key of ENGINE_METADATA_KEYS) {
    it(`keeps ${key}`, () => {
      const kept: unknown = normalized()?.metadata[key];
      expect(kept).toEqual(FIXTURE[key]);
    });
  }

  it("refuses the wrong container for each guarded key", () => {
    const hostile = Object.fromEntries(ENGINE_METADATA_KEYS.map((k) => [k, "nope"]));
    const md = normalizeReasoningResult({ output: "", status: "completed", metadata: { ...BASE, ...hostile } })?.metadata;
    const kept = ENGINE_METADATA_KEYS.filter((k) => md?.[k] !== undefined).sort();
    expect(kept).toEqual(["lastDialectObserved", "rawTerminatedBy", "selectedStrategy", "terminatedBy", "verificationWarning"]);
    expect(md?.lastDialectObserved).toBe("none");
  });
});

describe("engine metadata: every result-bound key survives result assembly", () => {
  const result = assembleTaskResult({
    task: TASK,
    ctx: makeCtx(),
    rr: normalized() as NonNullable<ExecutionContext["metadata"]["reasoningResult"]>,
    verificationOutcome: { output: "done", success: true, blocked: false },
    executionDurationMs: 1,
    toolCallLog: [],
    entropyLog: [],
    terminatedByRaw: "final_answer",
    debrief: undefined,
    boundaryVerification: undefined,
    traceLinkage: null,
    ambientRunMeter: null,
  });
  const topLevel = new Set<EngineMetadataKey>(["awaitingApprovalFor", "awaitingInteractionFor", "abstention"]);
  const resultBound = ENGINE_METADATA_KEYS.filter(
    (k) => ENGINE_METADATA_DESTINATION[k] === "result" && k !== "scratchpad",
  );

  for (const key of resultBound) {
    it(`forwards ${key}`, () => {
      if (key === "confidence") return expect(result.metadata.confidence).toBe("high");
      const landed: unknown = topLevel.has(key)
        ? Reflect.get(result, key)
        : Reflect.get(result.metadata, key);
      expect(landed).toEqual(FIXTURE[key]);
    });
  }
});
