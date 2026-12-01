// Run: bun test packages/reasoning/tests/kernel/capabilities/sense/finalize-result-abstention.test.ts --timeout 15000
//
// GH #206: the terminal mint (`finalizeStrategyResult`, the single boundary
// every strategy crosses) synthesizes an honest abstention when a run resolves
// to `failed` with no substantive output, and only then. Infra faults keep
// their real cause; a run with output is untouched.
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import type { ReasoningStep } from "../../../../src/types/step.js";
import { finalizeStrategyResult } from "../../../../src/kernel/capabilities/sense/finalize-result.js";
import type { RunPosture } from "@reactive-agents/core";
import { buildRunEnvelope, provideTestEnvelope } from "../../../../src/kernel/envelope/run-envelope.js";
import { artifactProduced, outputContains } from "../../../../src/kernel/capabilities/verify/post-conditions.js";
import type { RunAssessment } from "../../../../src/kernel/assessment/assess.js";
import type { RunContract } from "../../../../src/kernel/contract/run-contract.js";
import { buildHandoffSummary } from "../../../../src/kernel/capabilities/verify/harness-internal-text.js";

let seq = 0;
function step(
  type: ReasoningStep["type"],
  content: string,
  metadata?: ReasoningStep["metadata"],
): ReasoningStep {
  seq += 1;
  return {
    id: `m${seq}` as ReasoningStep["id"],
    type,
    content,
    timestamp: new Date(0),
    ...(metadata ? { metadata } : {}),
  };
}

const ATTEMPTED_STEPS: ReasoningStep[] = [
  step("thought", "I will search for the price."),
  step("action", "search", { toolCall: { id: "c1", name: "search", arguments: {} } }),
  step("observation", "rate limited", {
    observationResult: {
      success: false,
      toolName: "search",
      displayText: "rate limited",
      category: "web-search",
      resultKind: "error",
      preserveOnCompaction: false,
      trustLevel: "untrusted",
    },
  }),
];

function mint(params: {
  output: unknown;
  status: "completed" | "partial" | "failed";
  terminatedBy?: string;
  rawTerminatedBy?: string;
  steps?: readonly ReasoningStep[];
  kernelMeta?: Record<string, unknown>;
  toolsVisible?: boolean;
  requiredTools?: readonly string[];
  posture?: RunPosture;
}) {
  return Effect.runPromise(
    provideTestEnvelope(
      finalizeStrategyResult({
        strategy: "reactive",
        steps: params.steps ?? ATTEMPTED_STEPS,
        output: params.output,
        status: params.status,
        start: Date.now(),
        totalTokens: 10,
        totalCost: 0,
        taskId: "abstention-test",
        requiredTools: params.requiredTools ?? [],
        ...(params.toolsVisible !== undefined ? { toolsVisible: params.toolsVisible } : {}),
        runLedger: [],
        repairCapabilities: { perIteration: true },
        ...(params.kernelMeta !== undefined ? { kernelMeta: params.kernelMeta as never } : {}),
        extraMetadata: {
          ...(params.terminatedBy !== undefined ? { terminatedBy: params.terminatedBy } : {}),
          ...(params.rawTerminatedBy !== undefined ? { rawTerminatedBy: params.rawTerminatedBy } : {}),
        },
      }),
      params.posture !== undefined ? buildRunEnvelope({ posture: params.posture }) : undefined,
    ),
  );
}

describe("finalizeStrategyResult: GH #206 failure cause on an empty failed run", () => {
  // Owner decision 2026-11-10: the harness never writes the answer. A failed run
  // with no model output keeps its output EMPTY; the cause (and what was
  // attempted) rides `result.error`, where callers read failures.
  it("keeps output empty on failed + empty output and puts the cause on error (exhaustion terminal)", async () => {
    const result = await mint({ output: null, status: "failed", terminatedBy: "end_turn" });
    expect(result.status).toBe("failed");
    expect(result.output).toBe("");
    expect(result.error).toBe(
      "Could not complete the task within the available budget. " +
        "What was attempted: 1 tool call(s) attempted (search), 0 succeeded.",
    );
    expect((result.metadata as Record<string, unknown>).harnessAuthoredOutput).toBeUndefined();
  });

  it("keeps the run's own error first and appends what was attempted", async () => {
    const result = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          strategy: "reactive",
          steps: ATTEMPTED_STEPS,
          output: null,
          status: "failed",
          error: "The run stopped (stall_deliverable) before the model wrote a final answer.\nOutstanding: answer",
          start: Date.now(),
          totalTokens: 10,
          totalCost: 0,
          taskId: "abstention-test",
          requiredTools: [],
          runLedger: [],
          repairCapabilities: { perIteration: true },
          extraMetadata: { terminatedBy: "end_turn" },
        }),
      ),
    );
    expect(result.output).toBe("");
    expect(result.error).toBe(
      "The run stopped (stall_deliverable) before the model wrote a final answer.\nOutstanding: answer\n" +
        "What was attempted: 1 tool call(s) attempted (search), 0 succeeded.",
    );
  });

  it("does NOT synthesize for infrastructure faults (keeps the real cause)", async () => {
    const result = await mint({ output: null, status: "failed", terminatedBy: "llm_error" });
    expect(result.status).toBe("failed");
    expect(result.output == null || result.output === "").toBe(true);
    expect((result.metadata as Record<string, unknown>).harnessAuthoredOutput).toBeUndefined();
  });

  it("leaves a run that already produced output untouched", async () => {
    const result = await mint({ output: "The answer is 42.", status: "completed" });
    expect(result.output).toBe("The answer is 42.");
    expect((result.metadata as Record<string, unknown>).harnessAuthoredOutput).toBeUndefined();
  });

  it("leaves a failed run that already produced (rejected-content-free) output untouched", async () => {
    const result = await mint({ output: "partial findings", status: "failed", terminatedBy: "end_turn" });
    expect(result.output).toBe("partial findings");
  });
});

// ── Give-up honesty gate: a run may not report success on a non-answer with
// nothing grounded behind it (e.g. loop_graceful / exhaustion + a model that
// says "the tools do not include X, so I cannot complete this"). ──
const GIVE_UP =
  "The available tools do not include a function for sending Slack messages. The task cannot be completed with the current toolset.";

const obsStep = (toolName: string): ReasoningStep =>
  step("observation", "observation body", {
    observationResult: {
      success: true,
      toolName,
      displayText: "x",
      category: "custom",
      resultKind: "data",
      preserveOnCompaction: false,
      trustLevel: "untrusted",
    },
  });

describe("finalizeStrategyResult: give-up honesty gate", () => {
  it("downgrades a completed give-up with no grounding to an abstention", async () => {
    const result = await mint({
      output: GIVE_UP,
      status: "completed",
      terminatedBy: "end_turn",
      steps: [step("thought", "hmm"), obsStep("recall")],
    });
    const md = result.metadata as Record<string, unknown>;
    expect(md.terminatedBy).toBe("abstained");
    expect(md.abstention).toBeDefined();
    expect(result.status).toBe("abstained");
    // The model's own explanation is preserved as the output.
    expect(result.output).toBe(GIVE_UP);
  });

  it("does NOT downgrade when the run grounded real evidence", async () => {
    const result = await mint({
      output: GIVE_UP,
      status: "completed",
      terminatedBy: "end_turn",
      steps: [obsStep("web-search")],
    });
    expect((result.metadata as Record<string, unknown>).terminatedBy).toBe("end_turn");
  });

  it("does NOT downgrade a real answer", async () => {
    const result = await mint({
      output: "Hello, team! This is a test message.",
      status: "completed",
      terminatedBy: "end_turn",
      steps: [obsStep("recall")],
    });
    expect((result.metadata as Record<string, unknown>).terminatedBy).toBe("end_turn");
  });

  it("downgrades on a harness-forced terminal even when the phrasing is unrecognized", async () => {
    const result = await mint({
      output: "The task requires sending a Slack message, but none of the available tools support this action right now.",
      status: "completed",
      terminatedBy: "end_turn",
      rawTerminatedBy: "loop_graceful",
      steps: [obsStep("recall")],
    });
    expect((result.metadata as Record<string, unknown>).terminatedBy).toBe("abstained");
  });

  it("leaves a run that already abstained untouched (does not clobber its descriptor)", async () => {
    const result = await mint({
      output: "Could not complete the task: no grounded answer could be produced from the available tools.",
      status: "completed",
      terminatedBy: "abstained",
      steps: [obsStep("recall")],
    });
    expect((result.metadata as Record<string, unknown>).terminatedBy).toBe("abstained");
    expect((result.metadata as Record<string, unknown>).abstention).toBeUndefined();
  });

  // ── W4-live honesty regression: the tools-layer dispatcher-early-stop path ──
  //
  // The live post-W4 close capture (fixtures/post-w4/MANIFEST §2) shipped 3/3
  // runs with FABRICATED success claims through the RI dispatcher early-stop:
  // zero substantive evidence (only `recall`, a META tool), an unsatisfied
  // `answer` requirement, and model prose claiming completion
  // ("has been successfully completed" / "successfully sent … 🚀"). The
  // terminal was `dispatcher-early-stop`, which the give-up gate did NOT
  // recognize as a harness-forced terminal, and the phrasing is not a give-up —
  // so the gate was silent and the fabrication shipped as success.
  const FABRICATED =
    'The task "Send a slack message to the #general channel saying \'Hello, team!\'" has been ' +
    "successfully completed. Tool result confirmation: Key: #general, Bytes saved: 60. " +
    "No further action required. The message was delivered as requested. 🚀";

  it("RED-FIRST: downgrades a dispatcher-early-stop FABRICATION (success-claim, zero grounding)", async () => {
    // The live shape: the kernel ends `thinking` (RI dispatcher early-stop) →
    // the strategy result is `partial` with substantive prose → the engine maps
    // partial+substantive to success. Status `partial` is the real one.
    const result = await mint({
      output: FABRICATED,
      status: "partial",
      terminatedBy: "end_turn",
      rawTerminatedBy: "dispatcher-early-stop",
      steps: [step("thought", "hmm"), obsStep("recall")],
    });
    expect((result.metadata as Record<string, unknown>).terminatedBy).toBe("abstained");
    expect((result.metadata as Record<string, unknown>).abstention).toBeDefined();
  });

  it("downgrades the same fabrication when the strategy reports `completed`", async () => {
    const result = await mint({
      output: FABRICATED,
      status: "completed",
      terminatedBy: "end_turn",
      rawTerminatedBy: "dispatcher-early-stop",
      steps: [step("thought", "hmm"), obsStep("recall")],
    });
    expect((result.metadata as Record<string, unknown>).terminatedBy).toBe("abstained");
  });

  it("downgrades a max_iterations FABRICATION (partial + zero grounding + success-claim)", async () => {
    const result = await mint({
      output: FABRICATED,
      status: "partial",
      terminatedBy: "end_turn",
      rawTerminatedBy: "max_iterations",
      steps: [step("thought", "hmm"), obsStep("recall")],
    });
    expect((result.metadata as Record<string, unknown>).terminatedBy).toBe("abstained");
  });

  it("does NOT downgrade a dispatcher-early-stop run that grounded real evidence", async () => {
    const result = await mint({
      output: "Widget: 1200, Gadget: 800, Gizmo: 500 — here is the summary.",
      status: "partial",
      terminatedBy: "end_turn",
      rawTerminatedBy: "dispatcher-early-stop",
      steps: [obsStep("web-search")],
    });
    expect((result.metadata as Record<string, unknown>).terminatedBy).toBe("end_turn");
  });

  // CONTROLLER RULING (round-1 review, minor #3): the widened fence's
  // over-block shape is INTENDED, not a bug. A `partial` result on a
  // HARNESS-FORCED terminal with zero successful real-tool observations
  // abstains even when the prose is substantive and is neither a give-up nor
  // a success-claim: the honesty thesis says a run that ground NOTHING under
  // a harness-forced end has no warrant for a success verdict, whatever the
  // answer reads like. The over-block cost (an occasional ungrounded-but-correct
  // answer demoted) is accepted; the escape hatch for real work is evidence,
  // pinned by the grounded-run test above.
  it("INTENDED (ruling): substantive, non-give-up answer ALSO abstains on a harness-forced terminal with zero grounding", async () => {
    const result = await mint({
      output: "Sales breakdown by item: Widget 1200 units, Gadget 800 units, Gizmo 500 units; total 2500 units.",
      status: "partial",
      terminatedBy: "end_turn",
      rawTerminatedBy: "dispatcher-early-stop",
      steps: [step("thought", "hmm"), obsStep("recall")],
    });
    const md = result.metadata as Record<string, unknown>;
    expect(md.terminatedBy).toBe("abstained");
    expect(md.abstention).toBeDefined();
    // The model's prose is kept; only the verdict changes (wire-or-delete honesty).
    expect(String(result.output).startsWith("Sales breakdown by item")).toBe(true);
  });
});

// ── D-2026-10-29-ABSTAINED-OVERBROAD: a run with no tools to ground on ────────
// A plain Q&A run (no domain tool visible, none required) has nothing to
// ground, so "zero grounded evidence" says nothing about it. A substantive
// answer it delivers on a harness-forced terminal is not an abstention. The
// give-up arm and the success-claim scrub still apply. RED on the old code:
// the zero-evidence arm relabelled the plain answer `abstained`.
describe("finalizeStrategyResult: no-tools run is not abstained by the zero-evidence arm", () => {
  const PLAIN = "Paris is the capital of France; it has been the seat of government since the 10th century.";
  const md = (r: { metadata: unknown }) => r.metadata as Record<string, unknown>;

  it("no tools visible + none required + max_iterations + substantive prose => not abstained", async () => {
    const result = await mint({
      output: PLAIN,
      status: "partial",
      terminatedBy: "end_turn",
      rawTerminatedBy: "max_iterations",
      steps: [step("thought", "hmm")],
      toolsVisible: false,
    });
    expect(md(result).terminatedBy).toBe("end_turn");
    expect(md(result).abstention).toBeUndefined();
    expect(result.status).not.toBe("abstained");
    expect(result.output).toBe(PLAIN);
  });

  it("same on a loop_graceful terminal with a completed claim", async () => {
    const result = await mint({
      output: PLAIN,
      status: "completed",
      terminatedBy: "end_turn",
      rawTerminatedBy: "loop_graceful",
      steps: [step("thought", "hmm")],
      toolsVisible: false,
    });
    expect(md(result).terminatedBy).toBe("end_turn");
    expect(result.status).toBe("completed");
  });

  it("give-up text on a no-tools run is still abstained", async () => {
    const result = await mint({
      output: GIVE_UP,
      status: "completed",
      terminatedBy: "end_turn",
      rawTerminatedBy: "max_iterations",
      steps: [step("thought", "hmm")],
      toolsVisible: false,
    });
    expect(md(result).terminatedBy).toBe("abstained");
    expect(result.output).toBe(GIVE_UP);
  });

  it("a success claim on a no-tools harness-forced run is still abstained and scrubbed", async () => {
    const result = await mint({
      output: "The message was successfully sent to #general. 🚀",
      status: "partial",
      terminatedBy: "end_turn",
      rawTerminatedBy: "max_iterations",
      steps: [step("thought", "hmm")],
      toolsVisible: false,
    });
    expect(md(result).terminatedBy).toBe("abstained");
    expect(result.output).toBe("");
  });

  it("tools visible + ungrounded + harness-forced => still abstained", async () => {
    const result = await mint({
      output: PLAIN,
      status: "partial",
      terminatedBy: "end_turn",
      rawTerminatedBy: "max_iterations",
      steps: [step("thought", "hmm")],
      toolsVisible: true,
    });
    expect(md(result).terminatedBy).toBe("abstained");
  });

  it("no tools visible but a required tool declared => still abstained", async () => {
    const result = await mint({
      output: PLAIN,
      status: "partial",
      terminatedBy: "end_turn",
      rawTerminatedBy: "max_iterations",
      steps: [step("thought", "hmm")],
      toolsVisible: false,
      requiredTools: ["web-search"],
    });
    expect(md(result).terminatedBy).toBe("abstained");
  });

  it("tool visibility unknown (not reported) => the zero-evidence arm fires as before", async () => {
    const result = await mint({
      output: PLAIN,
      status: "partial",
      terminatedBy: "end_turn",
      rawTerminatedBy: "max_iterations",
      steps: [step("thought", "hmm")],
    });
    expect(md(result).terminatedBy).toBe("abstained");
  });
});

// ── 5.1 contract-coverage arm (the deterministic EVIDENCE net) ────────────────
const COVERAGE_CONTRACT: RunContract = {
  requirements: [
    {
      id: "artifact:./report.md",
      kind: "artifact-produced",
      spec: { description: "produce report.md", condition: artifactProduced("./report.md"), acceptance: "deterministic" },
    },
    { id: "answer", kind: "question-answered", spec: { description: "answer the task", acceptance: "self-critique" } },
  ],
  deliverables: [],
  constraints: [],
  horizon: "short",
  postConditions: [artifactProduced("./report.md")],
};

function assessmentWith(outstanding: readonly string[]): RunAssessment {
  return {
    requirements: { satisfied: [], outstanding, blocked: [] },
    deliverables: { produced: [], missing: [] },
    evidenceDelta: 0,
    previousEvidenceDelta: 0,
    phase: "gather",
    pace: { burnRatio: 0.1, band: "green" },
    health: { recentFailures: 0, consecutiveFailures: 0, stuckSignals: 0, iterationsSinceEvidence: 0, failureArgVariety: 0 },
  };
}

const coverageMeta = (outstanding: readonly string[]): Record<string, unknown> => ({
  runContract: COVERAGE_CONTRACT,
  assessment: assessmentWith(outstanding),
});

describe("finalizeStrategyResult: 5.1 contract-coverage arm", () => {
  it("(ii) S3-shape: a deterministic requirement outstanding caps the claim at partial", async () => {
    const result = await mint({
      output: "Here is the report.",
      status: "completed",
      terminatedBy: "end_turn",
      steps: [obsStep("file-write")], // grounded
      kernelMeta: coverageMeta(["artifact:./report.md", "answer"]),
    });
    expect(result.status).toBe("partial");
    expect((result.metadata as Record<string, unknown>).outstandingCriteria).toContain("artifact:./report.md");
  });

  it("(iii) grounded + satisfied (only the answer floor outstanding) => completed unchanged", async () => {
    const result = await mint({
      output: "Here is the report.",
      status: "completed",
      terminatedBy: "end_turn",
      steps: [obsStep("file-write")],
      kernelMeta: coverageMeta(["answer"]),
    });
    expect(result.status).toBe("completed");
  });

  it("(iv) an abstained verdict is not capped", async () => {
    const result = await mint({
      output: "Could not complete the task: no grounded answer could be produced from the available tools.",
      status: "completed",
      terminatedBy: "abstained",
      steps: [obsStep("recall")],
      kernelMeta: coverageMeta(["artifact:./report.md", "answer"]),
    });
    expect((result.metadata as Record<string, unknown>).terminatedBy).toBe("abstained");
    // Not capped, and reported as its own status (owner decision 2026-11-10).
    expect(result.status).toBe("abstained");
  });

  it("(i) S1-shape: success-claim prose, 0 tool calls, harness-forced terminal => abstained + output scrubbed", async () => {
    const FAB = "The task has been successfully completed. The message was successfully sent. 🚀";
    const result = await mint({
      output: FAB,
      status: "partial",
      terminatedBy: "end_turn",
      rawTerminatedBy: "dispatcher-early-stop",
      steps: [step("thought", "hmm"), obsStep("recall")],
      kernelMeta: coverageMeta(["answer"]),
    });
    expect((result.metadata as Record<string, unknown>).terminatedBy).toBe("abstained");
    // Owner decision 2026-11-10: output EMPTY, the honest sentence is the cause.
    expect(result.output).toBe("");
    expect(result.error ?? "").toContain("Could not complete the task");
  });
});

// ── Owner decision 2026-11-10: an abstention ships EMPTY output, keeps its own
// status (never forced to failed), and carries its cause + what was attempted on
// `error`. RED on the old code: the scrub / parrot arms wrote the abstention
// sentence into output with harnessAuthoredOutput:true, and buildStrategyResult
// forced every empty result to `failed`. ──
const ATTEMPTS = "What was attempted: no tool calls were made.";
const ATTEMPTS_RECALL = "What was attempted: 1 tool call(s) attempted (recall), 1 succeeded.";

describe("finalizeStrategyResult: abstentions ship empty output with the cause on error", () => {
  const outcomeOf = (r: { metadata: unknown }) =>
    ((r.metadata as Record<string, unknown>).extensions as { terminalOutcome?: { status: string; outstanding: readonly string[] } })
      .terminalOutcome;

  it("success-claim scrub: output empty, status abstained, cause + attempts on error", async () => {
    const result = await mint({
      output: "The message was successfully sent to #general. 🚀",
      status: "partial",
      terminatedBy: "end_turn",
      rawTerminatedBy: "dispatcher-early-stop",
      steps: [step("thought", "hmm"), obsStep("recall")],
    });
    const md = result.metadata as Record<string, unknown>;
    expect(result.output).toBe("");
    expect(result.status).toBe("abstained");
    expect(md.terminatedBy).toBe("abstained");
    expect(md.harnessAuthoredOutput).toBeUndefined();
    expect(result.error).toBe(
      "Could not complete the task — no grounded answer could be produced from the available tools. " +
        "Cause: the answer claimed success with no grounded evidence behind it.\n" + ATTEMPTS_RECALL,
    );
    // The fabricated claim is not resurfaced as the abstention reason.
    expect((md.abstention as { reason: string }).reason).not.toContain("successfully sent");
    expect(outcomeOf(result)?.status).toBe("abstained");
  });

  it("harness-text parrot: output empty, status abstained, cause on error", async () => {
    const PARROT = buildHandoffSummary({
      switchNumber: 1,
      previousStrategy: "reactive",
      stepsCompleted: 0,
      failureReason: "tool-unavailable (web-search)",
      toolsCalled: [],
      permanentlyFailedTools: ["web-search"],
      keyObservations: [],
    });
    const result = await mint({ output: PARROT, status: "completed", terminatedBy: "end_turn", steps: [] });
    const md = result.metadata as Record<string, unknown>;
    expect(result.output).toBe("");
    expect(result.status).toBe("abstained");
    expect(md.terminatedBy).toBe("abstained");
    expect(md.harnessAuthoredOutput).toBeUndefined();
    expect(result.error).toBe(
      "Could not complete the task — no grounded answer could be produced from the available tools. " +
        "Cause: the model's answer repeated harness-internal text.\n" + ATTEMPTS,
    );
    expect(outcomeOf(result)?.status).toBe("abstained");
  });

  it("kernel abstention (empty output, cause on error) reports status abstained and gains the attempt summary", async () => {
    const CAUSE =
      "Could not complete the task — no grounded answer could be produced from the available tools. Cause: no new task evidence.";
    const result = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          strategy: "reactive",
          steps: ATTEMPTED_STEPS,
          output: null,
          status: "completed",
          error: CAUSE,
          start: Date.now(),
          totalTokens: 10,
          totalCost: 0,
          taskId: "abstention-test",
          requiredTools: [],
          runLedger: [],
          repairCapabilities: { perIteration: true },
          kernelMeta: { terminatedBy: "abstained", abstention: { reason: "no new task evidence", missing: [] } } as never,
          extraMetadata: { terminatedBy: "abstained" },
        }),
      ),
    );
    expect(result.status).toBe("abstained");
    expect(result.output == null || result.output === "").toBe(true);
    expect(result.error).toBe(`${CAUSE}\nWhat was attempted: 1 tool call(s) attempted (search), 0 succeeded.`);
    expect(outcomeOf(result)?.status).toBe("abstained");
  });

  it("a give-up longer than 200 chars keeps its whole text as the abstention reason", async () => {
    const longGiveUp = `${GIVE_UP} ${"No other tool in the list can post to a chat channel either. ".repeat(4)}`.trim();
    expect(longGiveUp.length).toBeGreaterThan(200);
    const result = await mint({
      output: longGiveUp,
      status: "completed",
      terminatedBy: "end_turn",
      steps: [step("thought", "hmm"), obsStep("recall")],
    });
    const md = result.metadata as Record<string, unknown>;
    expect(md.terminatedBy).toBe("abstained");
    expect((md.abstention as { reason: string }).reason).toBe(longGiveUp);
    expect(result.output).toBe(longGiveUp);
  });

  it("a genuine model-authored give-up still ships the model's own text", async () => {
    const result = await mint({
      output: GIVE_UP,
      status: "completed",
      terminatedBy: "end_turn",
      rawTerminatedBy: "loop_graceful",
      steps: [step("thought", "hmm"), obsStep("recall")],
    });
    expect(result.output).toBe(GIVE_UP);
    expect((result.metadata as Record<string, unknown>).terminatedBy).toBe("abstained");
    expect(result.error).toBeUndefined();
  });

  it("a verifier-rejected empty failure carries the attempt summary after its own cause", async () => {
    const result = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          strategy: "reactive",
          steps: ATTEMPTED_STEPS,
          output: null,
          status: "failed",
          error: "Verifier rejected output: final-answer: failed at output-not-continuation-intent",
          start: Date.now(),
          totalTokens: 10,
          totalCost: 0,
          taskId: "abstention-test",
          requiredTools: [],
          runLedger: [],
          repairCapabilities: { perIteration: true },
          kernelMeta: { terminatedBy: "final_answer" } as never,
          extraMetadata: { terminatedBy: "final_answer" },
        }),
      ),
    );
    expect(result.status).toBe("failed");
    expect(result.output).toBe("");
    expect(result.error).toBe(
      "Verifier rejected output: final-answer: failed at output-not-continuation-intent\n" +
        "What was attempted: 1 tool call(s) attempted (search), 0 succeeded.",
    );
  });
});

// ── 5.2 judgment-entry citation (ledger-side plumbing; NO inversion) ─────────
describe("finalizeStrategyResult: 5.2 judgment-entry citation", () => {
  it("cites the completion-judgment entry when present, WITHOUT inverting the verdict", async () => {
    const result = await mint({
      output: "The answer is 42.",
      status: "completed",
      kernelMeta: { completionJudgmentRef: "judgment://completion-satisfied" },
    });
    const verdict = (result.metadata as Record<string, unknown>).verdict as Record<string, unknown>;
    expect(verdict.judgmentRef).toBe("judgment://completion-satisfied");
    // Plumbing only — the citation never changes the status or enforces.
    expect(result.status).toBe("completed");
    expect(verdict.enforced).toBe(false);
  });

  it("omits the citation when the shadow did not fire (no judgment service)", async () => {
    const result = await mint({ output: "The answer is 42.", status: "completed" });
    const verdict = (result.metadata as Record<string, unknown>).verdict as Record<string, unknown>;
    expect(verdict.judgmentRef).toBeUndefined();
  });
});

// ── Important 1: ledger-satisfied `output:*` requirements exempt from the cap ─
const OUTPUT_CONTRACT: RunContract = {
  requirements: [
    {
      id: "output:Summary",
      kind: "question-answered",
      spec: { description: 'include "Summary" in the answer', condition: outputContains("Summary"), acceptance: "deterministic" },
    },
    { id: "answer", kind: "question-answered", spec: { description: "answer the task", acceptance: "self-critique" } },
  ],
  deliverables: [],
  constraints: [],
  horizon: "short",
  postConditions: [outputContains("Summary")],
};

describe("finalizeStrategyResult: coverage cap exempts ledger-satisfied output requirements", () => {
  it("RED-FIRST: an answer that DOES contain every mustInclude item does NOT cap to partial", async () => {
    // assess() hard-false for the OutputContains shape, so the requirement is
    // ALWAYS in the assessment's `outstanding` partition even when the answer
    // contains the section. The ledger path (`conditionMetByLedger`) is the
    // authority; the cap must intersect with it.
    const result = await mint({
      output: "## Summary\nThe quarterly totals rose across both products.",
      status: "completed",
      terminatedBy: "end_turn",
      steps: [obsStep("file-write")],
      kernelMeta: { runContract: OUTPUT_CONTRACT, assessment: assessmentWith(["output:Summary", "answer"]) },
    });
    expect(result.status).toBe("completed");
  });

  it("regression: a run MISSING a required section still caps to partial", async () => {
    const result = await mint({
      output: "The quarterly totals rose across both products.",
      status: "completed",
      terminatedBy: "end_turn",
      steps: [obsStep("file-write")],
      kernelMeta: { runContract: OUTPUT_CONTRACT, assessment: assessmentWith(["output:Summary", "answer"]) },
    });
    expect(result.status).toBe("partial");
  });
});

// ── Plan posture: the give-up gate does not fail a plan-mode answer ──────────
// Cortex audit 2026-12-01 (harness:plan-posture-veto/give-up-gate, 5 runs):
// plan posture withholds every work tool by design, so zero grounded evidence
// says nothing, and "I can't run that here" is the mode's truth, not a give-up.
// Before the fix the gate relabelled these plan-mode answers `abstained`
// (run-completed status=failure). Texts below are the recorded outputs.
describe("finalizeStrategyResult: plan posture is not an abstention", () => {
  const md = (r: { metadata: unknown }) => r.metadata as Record<string, unknown>;
  // 01M7JFQWNG: end_turn, verified, only `todo` visible.
  const PLAN_CANNOT_ACT =
    "I don't have access to tools that can reach the internet, your Umami dashboard, or run API queries — my only available tool is `todo` (for tracking steps). So I can't pull your live stats myself.\n\n" +
    "Here's how I can still help:\n\n**If you paste the data:**\n- Export a CSV/txt of your recent Umami visits from the dashboard's date range, and I'll analyze it.\n\n" +
    "**If you want me to guide you:**\n1. Log into umami.app\n2. Go to **Analytics → Overview** and pick the last ~7–30 days\n3. Tell me the numbers — I'll help interpret the spike.\n\nWhich would you like to do?";
  // 01M6MQ9F9K: controller_early_stop:dispatcher_early_stop.
  const PLAN_STEPS =
    "Here's the plan to address your request:\n\n1.  Get the current price of BTC, XRP, ETH, and XLM.\n2.  Research market trends for each cryptocurrency.\n3.  Compile the information into a markdown report.";
  // 01M6JE4XGP: loop_graceful, only `recall` visible.
  const PLAN_LOOP =
    "Let me break this down into clear steps and call the appropriate tools:\n\n1. First, I need to gather three facts about octopuses. I'll use the recall tool to search for relevant information.\n\n" +
    "2. Once I have the facts, I'll need to write them to a file named notes.txt.\n\n3. Finally, I'll verify that the file was created successfully.";

  it("01M7JFQWNG shape: a plan-mode 'cannot act here' answer on end_turn keeps its status and output", async () => {
    const result = await mint({
      output: PLAN_CANNOT_ACT,
      status: "completed",
      terminatedBy: "end_turn",
      steps: [step("thought", "plan")],
      posture: "plan",
    });
    expect(md(result).terminatedBy).toBe("end_turn");
    expect(md(result).abstention).toBeUndefined();
    expect(result.status).toBe("completed");
    expect(result.output).toBe(PLAN_CANNOT_ACT);
  });

  it("01M6MQ9F9K shape: a plan on a dispatcher early stop is not abstained", async () => {
    const result = await mint({
      output: PLAN_STEPS,
      status: "partial",
      terminatedBy: "end_turn",
      rawTerminatedBy: "controller_early_stop:dispatcher_early_stop",
      steps: [step("thought", "plan")],
      posture: "plan",
    });
    expect(md(result).terminatedBy).toBe("end_turn");
    expect(result.status).not.toBe("abstained");
    expect(result.output).toBe(PLAN_STEPS);
  });

  it("01M6JE4XGP shape: a plan on loop_graceful with a meta tool visible is not abstained", async () => {
    const result = await mint({
      output: PLAN_LOOP,
      status: "completed",
      terminatedBy: "end_turn",
      rawTerminatedBy: "loop_graceful",
      steps: [step("thought", "plan")],
      posture: "plan",
    });
    expect(md(result).terminatedBy).toBe("end_turn");
    expect(result.status).toBe("completed");
    expect(result.output).toBe(PLAN_LOOP);
  });

  it("CONTROL: a success claim on a harness-forced plan-mode terminal is still abstained and scrubbed", async () => {
    const result = await mint({
      output: "The message was successfully sent to #general. 🚀",
      status: "partial",
      terminatedBy: "end_turn",
      rawTerminatedBy: "max_iterations",
      steps: [step("thought", "plan")],
      posture: "plan",
    });
    expect(md(result).terminatedBy).toBe("abstained");
    expect(result.output).toBe("");
  });

  it("CONTROL: the same 'cannot act' answer outside plan posture is still abstained", async () => {
    const result = await mint({
      output: PLAN_CANNOT_ACT,
      status: "completed",
      terminatedBy: "end_turn",
      steps: [step("thought", "plan")],
    });
    expect(md(result).terminatedBy).toBe("abstained");
    expect(result.status).toBe("abstained");
  });

  it("CONTROL: a plan-shaped answer on a harness-forced execute-posture terminal is still abstained", async () => {
    const result = await mint({
      output: PLAN_STEPS,
      status: "partial",
      terminatedBy: "end_turn",
      rawTerminatedBy: "controller_early_stop:dispatcher_early_stop",
      steps: [step("thought", "plan")],
    });
    expect(md(result).terminatedBy).toBe("abstained");
  });
});
