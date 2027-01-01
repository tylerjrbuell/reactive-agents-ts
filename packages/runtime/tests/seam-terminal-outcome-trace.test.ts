// Run: bun test packages/runtime/tests/seam-terminal-outcome-trace.test.ts --timeout 20000
//
// Plan 8 K1 publisher wiring — "wire it AND pin it".
//
// The kernel mints ONE reconciled TerminalOutcome (`metadata.extensions.terminalOutcome`);
// packages/trace accepts `run-completed.outcome` and `run-started.config.posture`.
// These pins prove the RUNTIME publishes both through a scripted run and that the
// success bit consumes the outcome.
//
// RED-ON-CUT:
//  - drop the `outcome` spread in engine/finalize/run-finalize.ts -> cells 1+2 red.
//  - drop the `posture` spread in engine/execute-agent-started.ts -> cell 3 red.
//  - drop the K1 veto block in engine/execute-success-invariants.ts -> cell 4 red.
//  - drop only its `verdict?.accepted === false` disjunct -> the strategy-shape
//    (no kernelIteration) refused cell red.
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lintTraceEvents, parseTrace, toTraceEvent, type TraceEvent } from "@reactive-agents/trace";
import { ToolExecutionError } from "@reactive-agents/tools";
import { ReactiveAgents } from "../src/builder.js";
import { deriveExecOutput } from "../src/engine/execute-output-derivation.js";
import { deriveExecutionSuccess } from "../src/engine/execute-success-invariants.js";
import { assembleTaskResult } from "../src/engine/execute-result-assembly.js";
import { finalizeRun } from "../src/engine/finalize/run-finalize.js";
import { applyVerificationOutcome } from "../src/engine/finalize/verification-outcome.js";
import { verifyResultBoundary } from "../src/engine/finalize/result-verification.js";
import { readTerminalOutcome } from "../src/engine/finalize/terminal-outcome-read.js";
import { PARTIAL_SUBSTANTIVE_OUTPUT, PARTIAL_TOLERANCE_MARKER } from "../src/engine/finalize/status-authority.js";
import type { AgentEvent } from "@reactive-agents/core";
import type { ExecutionContext } from "../src/types.js";
import { makeExecutionContext, makeRuntimeConfig, makeTask } from "../src/testing/index.js";

type Row = {
  kind?: string;
  status?: string;
  config?: { posture?: string };
  output?: string;
  error?: string;
  outcome?: {
    status: string;
    success: boolean;
    terminatedBy: string | null;
    verdict: { accepted: boolean } | null;
    outstanding?: readonly string[];
  };
};

async function readTraceJsonl(dir: string): Promise<string> {
  const chunks: string[] = [];
  for (const name of (await readdir(dir)).sort()) {
    if (!name.endsWith(".jsonl")) continue;
    chunks.push(await readFile(join(dir, name), "utf8"));
  }
  return chunks.join("\n");
}

function parseRows(jsonl: string): Row[] {
  const rows: Row[] = [];
  for (const line of jsonl.split("\n")) {
    if (line.trim()) rows.push(JSON.parse(line));
  }
  return rows;
}

const gatherTool = {
  definition: {
    name: "gather",
    description: "gather research data",
    parameters: [{ name: "q", type: "string" as const, description: "query", required: true }],
    riskLevel: "low" as const,
    timeoutMs: 5_000,
    requiresApproval: false,
    source: "function" as const,
  },
  handler: () => Effect.succeed("KEY FACT: the core metric rose 12% last quarter."),
};

async function runTraced(opts: {
  scenario: unknown[];
  task: string;
  posture?: "plan";
  withGather?: boolean;
  tools?: readonly unknown[];
}): Promise<{ rows: Row[]; jsonl: string; success: boolean }> {
  const dir = await mkdtemp(join(tmpdir(), "ra-k1-outcome-"));
  try {
    const toolConfig = opts.tools
      ? { tools: opts.tools, adaptive: false }
      : opts.withGather
        ? { tools: [gatherTool], adaptive: false }
        : { builtins: [], adaptive: false };
    const agent = await ReactiveAgents.create()
      .withName("k1-outcome")
      .withProvider("test")
      .withModel("test")
      .withTestScenario(opts.scenario as never)
      .withTools(toolConfig as never)
      .withReasoning({ defaultStrategy: "reactive", enableStrategySwitching: false })
      .withMaxIterations(8)
      .withObservability({ tracing: { dir } })
      .build();
    const result = await agent.run(opts.task, opts.posture ? { posture: opts.posture } : undefined);
    await agent.dispose();
    const jsonl = await readTraceJsonl(dir);
    return { rows: parseRows(jsonl), jsonl, success: result.success };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("seam: run-completed.outcome is published from the strategy result", () => {
  it("clean completion: outcome present, status completed, success true", async () => {
    const { rows, success } = await runTraced({
      scenario: [{ text: "FINAL ANSWER: 4." }],
      task: "What is 2 + 2?",
    });
    const rc = rows.find((r) => r.kind === "run-completed");
    expect(rc?.outcome).toBeDefined();
    expect(rc!.outcome).toMatchObject({ status: "completed", success: true });
    expect(rc!.status).toBe("success");
    expect(success).toBe(true);
  }, 20000);

  // Since 2026-11-10 the harness never writes the answer: a guard stop before
  // the model answered ends FAILED with the guard's own reason (no
  // `harness_deliverable`), the outstanding items named, and the gathered
  // evidence attached raw. It is never a success, and no answer is assembled
  // from the tool results.
  it("unanswered guard stop: outcome.success=false, outstanding named, the run is a failure end to end", async () => {
    const { rows, success } = await runTraced({
      scenario: [
        ...Array.from({ length: 5 }, () => ({ toolCall: { name: "gather", args: { q: "a" } } })),
        { text: "FINAL ANSWER: unsynthesized guess." },
      ],
      task: "Research the topic and summarize it.",
      withGather: true,
    });
    const rc = rows.find((r) => r.kind === "run-completed");
    // Vacuity guard: the run really stopped before the model answered.
    expect(rc?.outcome).toBeDefined();
    expect(rc!.outcome!.terminatedBy).not.toBe("harness_deliverable");
    expect(rc!.outcome!.terminatedBy).not.toBeNull();
    expect(rc!.outcome!.status).toBe("failed");
    expect((rc!.outcome!.outstanding ?? []).length).toBeGreaterThan(0);
    expect(rc!.outcome!.success).toBe(false);
    expect(rc!.status).toBe("failure");
    expect(success).toBe(false);
    // No harness-written answer: the raw tool evidence is not shipped as output.
    expect(rc!.output ?? "").not.toContain("KEY FACT");
    expect(rc!.error ?? "").toContain("Outstanding:");
  }, 20000);
});

describe("seam: run-started.config.posture", () => {
  it("plan posture turn stamps config.posture === 'plan'; execute turn leaves it absent", async () => {
    const scenario = [{ text: "FINAL ANSWER: 4." }];
    const plan = await runTraced({ scenario, task: "What is 2 + 2?", posture: "plan" });
    const exec = await runTraced({ scenario, task: "What is 2 + 2?" });
    expect(plan.rows.find((r) => r.kind === "run-started")?.config?.posture).toBe("plan");
    const execStarted = exec.rows.find((r) => r.kind === "run-started");
    expect(execStarted).toBeDefined();
    expect(execStarted!.config?.posture).toBeUndefined();
  }, 20000);
});

describe("seam: terminalOutcome is a success veto in deriveExecutionSuccess", () => {
  const outcome = (over: Record<string, unknown>) => ({
    status: "partial",
    terminatedBy: "max_iterations",
    provenance: "model-final",
    verdict: null,
    answerSatisfied: null,
    success: false,
    ...over,
  });
  const derive = (terminalOutcome: unknown) => {
    const ctx = makeExecutionContext();
    const rr: ExecutionContext["metadata"]["reasoningResult"] = {
      status: "partial",
      output: "usable answer",
      metadata: {
        cost: 0,
        tokensUsed: 0,
        stepsCount: 0,
        terminatedBy: "max_iterations",
        extensions: terminalOutcome === undefined ? {} : { terminalOutcome },
      },
    };
    return deriveExecutionSuccess({
      ctx,
      task: makeTask({ id: "t", input: { question: "q" } }),
      config: makeRuntimeConfig(),
      rr,
      hasSubstantiveOutput: true,
      outputForSuccess: "usable answer",
    }).executionSucceeded;
  };

  it("refused verdict with no outstandingCriteria still vetoes (RED-ON-CUT target)", () => {
    expect(derive(outcome({ verdict: { accepted: false, summary: "blocked" } }))).toBe(false);
    expect(derive(outcome({ answerSatisfied: false }))).toBe(false);
  });

  it("honest partial (no refusal) keeps the tolerance lane; absent/malformed outcome is inert", () => {
    expect(derive(outcome({}))).toBe(true);
    expect(derive(undefined)).toBe(true);
    expect(derive({ status: "nonsense" })).toBe(true);
  });

  // D9 P5: strategy-owned terminals (plan-execute today; blueprint/code-action/
  // ToT next) now mint a REAL delivery verdict through finalizeStrategyResult.
  // Their result carries no kernel pass: `extensions` has `terminalOutcome`
  // but NO `kernelIteration`, the outcome has `deliverable`/`verifierVerdict`
  // from the strategy's own delivery decision, and `rr.metadata` carries no
  // `outstandingCriteria` (so the W5 veto cannot be what refuses it; the K1
  // verdict check alone must). RED-ON-CUT: delete the
  // `reconciled.verdict?.accepted === false ||` disjunct -> the refused pin
  // goes red.
  const deriveStrategy = (terminalOutcome: Record<string, unknown>) => {
    const ctx = makeExecutionContext();
    const rr: ExecutionContext["metadata"]["reasoningResult"] = {
      status: "partial",
      output: "plan step results, synthesized",
      metadata: {
        cost: 0,
        tokensUsed: 0,
        stepsCount: 4,
        terminatedBy: "end_turn",
        extensions: { terminalOutcome },
      },
    };
    const succeeded = deriveExecutionSuccess({
      ctx,
      task: makeTask({ id: "t", input: { question: "q" } }),
      config: makeRuntimeConfig(),
      rr,
      hasSubstantiveOutput: true,
      outputForSuccess: "plan step results, synthesized",
    }).executionSucceeded;
    return { succeeded, ctx, rr };
  };
  const strategyOutcome = (over: Record<string, unknown>) => ({
    status: "partial",
    terminatedBy: "end_turn",
    provenance: "model-final",
    verdict: null,
    answerSatisfied: null,
    success: false,
    authority: "strategy",
    deliverable: null,
    verifierVerdict: null,
    outstanding: [],
    ...over,
  });

  it("strategy shape: refused delivery verdict on a partial is NOT success (RED-ON-CUT target)", () => {
    const { succeeded, ctx, rr } = deriveStrategy(
      strategyOutcome({
        verdict: { accepted: false, summary: "deliverable not grounded" },
        deliverable: { outcome: "block", reason: "deliverable not grounded", accepted: false },
        verifierVerdict: { verified: false, failedChecks: ["grounded"] },
        outstanding: ["grounded"],
      }),
    );
    // Vacuity guards: genuinely the kernel-meta-less shape, and only K1 can veto.
    expect(rr?.metadata?.extensions?.["kernelIteration"]).toBeUndefined();
    expect(rr?.metadata?.outstandingCriteria).toBeUndefined();
    expect(succeeded).toBe(false);
    expect(ctx.metadata.terminalOutcomeNotSuccess).toBe(true);
  });

  it("strategy shape: accepted delivery verdict on a partial stays tolerated", () => {
    const { succeeded, ctx } = deriveStrategy(
      strategyOutcome({
        verdict: { accepted: true, summary: "delivered" },
        deliverable: { outcome: "pass", reason: "delivered", accepted: true },
        verifierVerdict: { verified: true, failedChecks: [] },
      }),
    );
    expect(succeeded).toBe(true);
    expect(ctx.metadata.terminalOutcomeNotSuccess).toBeUndefined();
    expect(ctx.metadata[PARTIAL_TOLERANCE_MARKER]).toBe(PARTIAL_SUBSTANTIVE_OUTPUT);
  });

  it("strategy shape: null verdict (unjudged strategy) on a partial stays tolerated", () => {
    const { succeeded, ctx } = deriveStrategy(strategyOutcome({}));
    expect(succeeded).toBe(true);
    expect(ctx.metadata.terminalOutcomeNotSuccess).toBeUndefined();
    expect(ctx.metadata[PARTIAL_TOLERANCE_MARKER]).toBe(PARTIAL_SUBSTANTIVE_OUTPUT);
  });

  it("readTerminalOutcome rejects malformed slots without throwing", () => {
    expect(readTerminalOutcome(undefined)).toBeUndefined();
    expect(readTerminalOutcome({ extensions: { terminalOutcome: "x" } })).toBeUndefined();
    expect(readTerminalOutcome({ extensions: { terminalOutcome: outcome({}) } })?.status).toBe("partial");
  });
});

describe("seam: dispatcher_early_stop & verifier reject fail cleanly with populated outcome.verifierVerdict", () => {
  const makeBus = () => {
    const published: AgentEvent[] = [];
    const eb = {
      publish: (ev: AgentEvent) =>
        Effect.sync(() => {
          published.push(ev);
        }),
      on: () => Effect.succeed(() => {}),
    };
    return { published, eb };
  };

  const makeEarlyStopRun = async (opts: {
    output: string;
    rawTerminatedBy?: string;
    toolCallLog: { toolName: string; success: boolean; durationMs: number; iteration: number; callId?: string }[];
    kernelStatus?: "completed" | "partial" | "failed";
    kernelVerifierVerdict?: { verified: boolean; failedChecks: string[] } | null;
  }) => {
    const ctx = makeExecutionContext();
    const task = makeTask({ id: "t-early", input: { question: "Inspect repo files" } });
    const config = makeRuntimeConfig();
    const rawTerminatedBy = opts.rawTerminatedBy ?? "controller_early_stop:dispatcher_early_stop";
    const kernelStatus = opts.kernelStatus ?? "completed";
    const rr: ExecutionContext["metadata"]["reasoningResult"] = {
      status: kernelStatus,
      output: opts.output,
      metadata: {
        cost: 0,
        tokensUsed: 100,
        stepsCount: 3,
        terminatedBy: "guard_stop",
        rawTerminatedBy,
        extensions: {
          terminalOutcome: {
            status: kernelStatus,
            terminatedBy: rawTerminatedBy,
            provenance: "model-final",
            verdict: null,
            answerSatisfied: null,
            success: kernelStatus === "completed",
            authority: "guard:dispatcher_early_stop",
            verifierVerdict: opts.kernelVerifierVerdict ?? null,
            toolCalls: opts.toolCallLog.map((t) => ({ name: t.toolName, ok: t.success })),
          },
        },
      },
    };
    ctx.metadata.reasoningResult = rr;
    const { terminatedByRaw, executionSucceeded } = deriveExecutionSuccess({
      ctx,
      task,
      config,
      rr,
      hasSubstantiveOutput: opts.output.trim().length > 0,
      outputForSuccess: opts.output,
      toolCallLog: opts.toolCallLog,
    });
    const verificationOutcome = applyVerificationOutcome(
      opts.output,
      executionSucceeded,
      ctx.metadata as Record<string, unknown>,
    );
    const boundaryVerification = await Effect.runPromise(
      verifyResultBoundary({
        config,
        taskId: String(task.id),
        task: "Inspect repo files",
        output: String(verificationOutcome.output ?? ""),
        success: verificationOutcome.success,
        steps: [],
        toolsUsed: new Set(opts.toolCallLog.filter((t) => t.success).map((t) => t.toolName)),
        terminatedBy: rawTerminatedBy,
        iteration: 2,
      }),
    );
    const result = assembleTaskResult({
      task,
      ctx,
      rr,
      verificationOutcome,
      executionDurationMs: 50,
      toolCallLog: opts.toolCallLog,
      entropyLog: [],
      terminatedByRaw,
      debrief: undefined,
      boundaryVerification,
      traceLinkage: null,
      ambientRunMeter: null,
    });
    const { published, eb } = makeBus();
    await Effect.runPromise(
      finalizeRun({
        ctx,
        task,
        config,
        eb,
        result,
        executionStartMs: Date.now() - 50,
        entropyLog: [],
        executionSucceeded,
      }),
    );
    const completed = published.find(
      (e): e is Extract<AgentEvent, { _tag: "AgentCompleted" }> => e._tag === "AgentCompleted",
    );
    return { result, completed, boundaryVerification };
  };

  it("0 ok tool calls on dispatcher_early_stop fails run, withholds stale preamble, and populates outcome.verifierVerdict", async () => {
    const { result, completed } = await makeEarlyStopRun({
      output: "Let me run a quick command to check the repository files.",
      toolCallLog: [
        { toolName: "shell-execute", success: false, durationMs: 10, iteration: 1 },
        { toolName: "shell-execute", success: false, durationMs: 10, iteration: 2 },
      ],
    });
    expect(result.success).toBe(false);
    expect(result.output).toBe("");
    expect(result.outcome).toBe("failed");
    expect(completed?.success).toBe(false);
    expect(completed?.output).toBe("");
    expect(completed?.runOutcome).toBe("failed");
    expect(completed?.outcome?.verifierVerdict).not.toBeNull();
    expect(completed?.outcome?.verifierVerdict?.verified).toBe(false);
  });

  it("boundary verifier reject (severity:'reject') on controller_early_stop:dispatcher_early_stop flips to failure even with >=1 ok tool call", async () => {
    const { result, completed, boundaryVerification } = await makeEarlyStopRun({
      output: "Let me inspect the remaining configuration files next.",
      toolCallLog: [
        { toolName: "shell-execute", success: true, durationMs: 10, iteration: 1 },
        { toolName: "shell-execute", success: false, durationMs: 10, iteration: 2 },
      ],
    });
    expect(boundaryVerification?.verdict).toBe("reject");
    expect(result.success).toBe(false);
    expect(result.output).toBe("");
    expect(result.outcome).toBe("failed");
    expect(completed?.success).toBe(false);
    expect(completed?.output).toBe("");
    expect(completed?.runOutcome).toBe("failed");
    expect(completed?.outcome?.verifierVerdict).not.toBeNull();
    expect(completed?.outcome?.verifierVerdict?.verified).toBe(false);
    expect(completed?.outcome?.verifierVerdict?.failedChecks).toContain("output-not-continuation-intent");
  });

  it(">= 1 ok tool calls with valid final answer preserves success and populates outcome.verifierVerdict", async () => {
    const { result, completed, boundaryVerification } = await makeEarlyStopRun({
      output: "The repository contains 3 TypeScript modules under src/ with all tests passing.",
      toolCallLog: [
        { toolName: "shell-execute", success: true, durationMs: 10, iteration: 1 },
      ],
    });
    expect(boundaryVerification?.verdict).toBe("pass");
    expect(result.success).toBe(true);
    expect(result.output).toContain("3 TypeScript modules");
    expect(result.outcome).toBe("success");
    expect(completed?.success).toBe(true);
    expect(completed?.outcome?.verifierVerdict).toEqual({ verified: true, failedChecks: [] });
  });

  it("harness_deliverable + rejected kernel verifier-verdict (output-is-model-authored) emits failure, preserves outcome.verifierVerdict, and passes trace-lint", async () => {
    const ctx = makeExecutionContext();
    const task = makeTask({ id: "t-hd-reject", input: { question: "Produce ./plan.json" } });
    const config = makeRuntimeConfig();
    const toolCallLog = [
      { toolName: "file-write", success: true, durationMs: 10, iteration: 1 },
    ];
    const rr: ExecutionContext["metadata"]["reasoningResult"] = {
      status: "completed",
      output: "Written ./plan.json",
      metadata: {
        cost: 0,
        tokensUsed: 120,
        stepsCount: 4,
        terminatedBy: "end_turn",
        rawTerminatedBy: "harness_deliverable",
        harnessAuthoredOutput: true,
        extensions: {
          terminalOutcome: {
            status: "completed",
            terminatedBy: "harness_deliverable",
            provenance: "tool-artifact",
            verdict: {
              accepted: true,
              summary: "overridden by deliverable decision: harness-authored-verified-artifact",
            },
            deliverable: {
              outcome: "pass",
              reason: "harness-authored-verified-artifact",
              accepted: true,
            },
            verifierVerdict: {
              verified: false,
              failedChecks: ["output-is-model-authored"],
            },
            deliverables: [{ spec: "produce the file ./plan.json", produced: true }],
            outstanding: [],
            answerSatisfied: true,
            success: true,
            authority: "stall-deliverable",
            toolCalls: [{ name: "file-write", ok: true }],
          },
        },
      },
    };
    ctx.metadata.reasoningResult = rr;
    ctx.metadata.lastResponse = String(rr.output ?? "");

    const { sanitizedOutput, outputForSuccess, hasSubstantiveOutput } = deriveExecOutput(ctx);
    expect(hasSubstantiveOutput).toBe(false);

    const { terminatedByRaw, executionSucceeded } = deriveExecutionSuccess({
      ctx,
      task,
      config,
      rr,
      hasSubstantiveOutput,
      outputForSuccess,
      toolCallLog,
    });
    expect(executionSucceeded).toBe(false);

    const verificationOutcome = applyVerificationOutcome(
      sanitizedOutput,
      executionSucceeded,
      ctx.metadata as Record<string, unknown>,
    );
    const boundaryVerification = await Effect.runPromise(
      verifyResultBoundary({
        config,
        taskId: String(task.id),
        task: "Produce ./plan.json",
        output: String(verificationOutcome.output ?? ""),
        success: verificationOutcome.success,
        steps: [],
        toolsUsed: new Set(["file-write"]),
        terminatedBy: "harness_deliverable",
        iteration: 2,
      }),
    );
    const result = assembleTaskResult({
      task,
      ctx,
      rr,
      verificationOutcome,
      executionDurationMs: 50,
      toolCallLog,
      entropyLog: [],
      terminatedByRaw,
      debrief: undefined,
      boundaryVerification,
      traceLinkage: null,
      ambientRunMeter: null,
    });
    const { published, eb } = makeBus();
    await Effect.runPromise(
      finalizeRun({
        ctx,
        task,
        config,
        eb,
        result,
        executionStartMs: Date.now() - 50,
        entropyLog: [],
        executionSucceeded,
      }),
    );
    const completed = published.find(
      (e): e is Extract<AgentEvent, { _tag: "AgentCompleted" }> => e._tag === "AgentCompleted",
    );

    expect(result.success).toBe(false);
    expect(result.output).toBe("");
    expect(result.outcome).toBe("failed");
    expect(completed?.success).toBe(false);
    expect(completed?.output).toBe("");
    expect(completed?.terminationReason).toBe("harness_deliverable");
    expect(completed?.runOutcome).toBe("failed");
    expect(completed?.outcome?.authority).toBe("runtime-success-veto:harness-deliverable-verifier-reject");
    expect(completed?.outcome?.verifierVerdict).toEqual({
      verified: false,
      failedChecks: ["output-is-model-authored"],
    });

    const events: TraceEvent[] = [
      {
        kind: "verifier-verdict",
        runId: String(task.id),
        timestamp: 1000,
        iter: 2,
        seq: 1,
        action: "final-answer",
        terminal: true,
        source: "kernel",
        verified: false,
        severity: "escalate",
        summary: "final-answer: failed at output-is-model-authored",
        checks: [{ name: "output-is-model-authored", passed: false, severity: "escalate" }],
      },
      {
        kind: "run-completed",
        runId: String(task.id),
        timestamp: 1001,
        iter: -1,
        seq: 2,
        status: completed?.success ? "success" : "failure",
        output: completed?.output,
        terminatedBy: completed?.terminationReason,
        outcome: completed?.outcome,
        totalTokens: completed?.totalTokens ?? 0,
        totalCostUsd: completed?.totalCostUsd ?? 0,
        durationMs: completed?.durationMs ?? 0,
      },
    ];
    const report = lintTraceEvents(events);
    expect(report.errorCount).toBe(0);
    expect(report.violations.some((v) => v.ruleId === "false-success-zero-ok-or-rejected")).toBe(false);
  });

  it("harness_deliverable with null kernel verifierVerdict still flips to failure when boundary verifier rejects", async () => {
    const { result, completed, boundaryVerification } = await makeEarlyStopRun({
      output: "Written ./plan.json",
      rawTerminatedBy: "harness_deliverable",
      toolCallLog: [{ toolName: "file-write", success: true, durationMs: 10, iteration: 1 }],
      kernelStatus: "completed",
      kernelVerifierVerdict: null,
    });
    expect(boundaryVerification?.result.verified).toBe(false);
    expect(result.success).toBe(false);
    expect(result.output).toBe("");
    expect(result.outcome).toBe("failed");
    expect(completed?.success).toBe(false);
    expect(completed?.output).toBe("");
    expect(completed?.outcome?.verifierVerdict?.verified).toBe(false);
    expect(completed?.outcome?.verifierVerdict?.failedChecks).toContain("output-is-model-authored");
  });

  it("exhausted post-runaway-no-escalate failure emits run-completed with status 'failure' and terminatedBy 'thinking_runaway' (never 'max_iterations')", async () => {
    const ctx = makeExecutionContext();
    const task = makeTask({ id: "t-thinking-runaway", input: { question: "Inspect repo files" } });
    const config = makeRuntimeConfig();
    const rr: ExecutionContext["metadata"]["reasoningResult"] = {
      status: "failed",
      output: "",
      error: "Thinking runaway exhausted without escalation",
      metadata: {
        cost: 0,
        tokensUsed: 150,
        stepsCount: 1,
        terminatedBy: "guard_stop",
        rawTerminatedBy: "thinking_runaway",
        extensions: {
          kernelIteration: 1,
          terminalOutcome: {
            status: "failed",
            terminatedBy: "thinking_runaway",
            provenance: "none",
            verdict: null,
            answerSatisfied: null,
            success: false,
            authority: "guard:thinking_runaway",
            verifierVerdict: null,
            toolCalls: [],
          },
        },
      },
    };
    ctx.metadata.reasoningResult = rr;
    ctx.metadata.lastResponse = "";

    const { terminatedByRaw, executionSucceeded } = deriveExecutionSuccess({
      ctx,
      task,
      config,
      rr,
      hasSubstantiveOutput: false,
      outputForSuccess: "",
      toolCallLog: [],
    });
    expect(terminatedByRaw).toBe("guard_stop");
    expect(ctx.metadata.rawTerminatedBy).toBe("thinking_runaway");
    expect(executionSucceeded).toBe(false);

    const verificationOutcome = applyVerificationOutcome(
      "",
      executionSucceeded,
      ctx.metadata as Record<string, unknown>,
    );
    const boundaryVerification = await Effect.runPromise(
      verifyResultBoundary({
        config,
        taskId: String(task.id),
        task: "Inspect repo files",
        output: String(verificationOutcome.output ?? ""),
        success: verificationOutcome.success,
        steps: [],
        toolsUsed: new Set(),
        terminatedBy: "thinking_runaway",
        iteration: 1,
      }),
    );
    const result = assembleTaskResult({
      task,
      ctx,
      rr,
      verificationOutcome,
      executionDurationMs: 50,
      toolCallLog: [],
      entropyLog: [],
      terminatedByRaw,
      debrief: undefined,
      boundaryVerification,
      traceLinkage: null,
      ambientRunMeter: null,
    });
    const { published, eb } = makeBus();
    await Effect.runPromise(
      finalizeRun({
        ctx,
        task,
        config,
        eb,
        result,
        executionStartMs: Date.now() - 50,
        entropyLog: [],
        executionSucceeded,
      }),
    );

    const completed = published.find(
      (e): e is Extract<AgentEvent, { _tag: "AgentCompleted" }> => e._tag === "AgentCompleted",
    );
    expect(result.success).toBe(false);
    expect(result.outcome).toBe("failed");
    expect(completed).toBeDefined();
    expect(completed!.success).toBe(false);
    expect(completed!.terminationReason).toBe("thinking_runaway");
    expect(completed!.terminationReason).not.toBe("max_iterations");
    expect(completed!.runOutcome).toBe("failed");
    expect(completed!.outcome?.status).toBe("failed");
    expect(completed!.outcome?.terminatedBy).toBe("thinking_runaway");

    const runCompleted = toTraceEvent(completed!, 1);
    expect(runCompleted).not.toBeNull();
    expect(runCompleted!.kind).toBe("run-completed");
    if (runCompleted!.kind === "run-completed") {
      expect(runCompleted!.status).toBe("failure");
      expect(runCompleted!.terminatedBy).toBe("thinking_runaway");
      expect(runCompleted!.terminatedBy).not.toBe("max_iterations");
      expect(runCompleted!.outcome?.status).toBe("failed");
      expect(runCompleted!.outcome?.terminatedBy).toBe("thinking_runaway");
    }

    const report = lintTraceEvents([runCompleted!]);
    expect(report.errorCount).toBe(0);
  });
});

describe("Tier A Wave 8a: live-pipeline trace passes lintTraceEvents with 0 errors", () => {
  const failingGatherTool = {
    definition: {
      name: "gather",
      description: "gather research data",
      parameters: [{ name: "q", type: "string" as const, description: "query", required: true }],
      riskLevel: "low" as const,
      timeoutMs: 5_000,
      requiresApproval: false,
      source: "function" as const,
    },
    handler: () =>
      Effect.fail(
        new ToolExecutionError({
          message: "upstream gather source unavailable",
          toolName: "gather",
        }),
      ),
  };

  it("clean short-horizon tool call + FINAL ANSWER emits a schema-valid trace with 0 lint errors", async () => {
    const { jsonl, success } = await runTraced({
      scenario: [
        { toolCall: { name: "gather", args: { q: "core metric" } } },
        { text: "FINAL ANSWER: The core metric rose 12% last quarter." },
      ],
      task: "Look up the core metric and summarize it.",
      withGather: true,
    });

    expect(success).toBe(true);
    const trace = parseTrace(jsonl);
    expect(trace.events.length).toBeGreaterThan(0);
    expect(Object.keys(trace.skipped ?? {})).toEqual([]);
    expect(trace.events.some((e) => e.kind === "run-started")).toBe(true);
    expect(trace.events.some((e) => e.kind === "llm-exchange")).toBe(true);
    expect(trace.events.some((e) => e.kind === "tool-call-end" && e.ok === true)).toBe(true);
    expect(trace.events.some((e) => e.kind === "run-completed" && e.status === "success")).toBe(true);

    const report = lintTraceEvents(trace.events);
    expect(report.errorCount).toBe(0);
    expect(report.violations.filter((v) => v.severity === "error")).toEqual([]);
  }, 20000);

  it("zero-ok tool failure / unanswered guard stop fails cleanly and passes lintTraceEvents with 0 errors", async () => {
    const { jsonl, success } = await runTraced({
      scenario: [
        ...Array.from({ length: 5 }, () => ({ toolCall: { name: "gather", args: { q: "core metric" } } })),
        { text: "FINAL ANSWER: unsynthesized guess." },
      ],
      task: "Look up the core metric and summarize it.",
      tools: [failingGatherTool],
    });

    expect(success).toBe(false);
    const trace = parseTrace(jsonl);
    expect(trace.events.length).toBeGreaterThan(0);
    expect(Object.keys(trace.skipped ?? {})).toEqual([]);
    expect(trace.events.some((e) => e.kind === "tool-call-end" && e.ok === false)).toBe(true);
    expect(trace.events.some((e) => e.kind === "tool-call-end" && e.ok === true)).toBe(false);
    expect(trace.events.some((e) => e.kind === "run-completed" && e.status === "failure")).toBe(true);

    const report = lintTraceEvents(trace.events);
    expect(report.errorCount).toBe(0);
    expect(report.violations.filter((v) => v.severity === "error")).toEqual([]);
    expect(report.violations.some((v) => v.ruleId === "false-success-zero-ok-or-rejected")).toBe(false);
  }, 20000);
});
