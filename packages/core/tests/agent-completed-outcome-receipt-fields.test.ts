import { describe, expect, it } from "bun:test";
import type { AgentEvent, DeliverableReceipt, InterventionReceipt } from "../src/index.js";

type AgentCompleted = Extract<AgentEvent, { _tag: "AgentCompleted" }>;
type ReconciledOutcome = NonNullable<AgentCompleted["outcome"]>;

const base = {
  _tag: "AgentCompleted",
  taskId: "t1",
  agentId: "a1",
  success: true,
  totalIterations: 2,
  totalTokens: 100,
  durationMs: 50,
} as const;

const outcomeBase: ReconciledOutcome = {
  status: "completed",
  terminatedBy: "final_answer",
  provenance: "model-final",
  verdict: null,
  answerSatisfied: true,
  success: true,
};

// The kernel's TerminalOutcome receipt facts ride on AgentCompleted.outcome so the
// runtime reads one reconciled outcome instead of rebuilding them from reasoning steps.
describe("AgentCompleted.outcome receipt fields", () => {
  it("an outcome without deliverables, toolCalls or interventions still typechecks (older publishers)", () => {
    const legacy: AgentCompleted = { ...base, outcome: outcomeBase };
    expect(legacy.outcome?.deliverables).toBeUndefined();
    expect(legacy.outcome?.toolCalls).toBeUndefined();
    expect(legacy.outcome?.interventions).toBeUndefined();
  });

  it("carries the kernel-graded deliverables, the ledger tool calls and the interventions", () => {
    const deliverables: readonly DeliverableReceipt[] = [
      { spec: "produce the file ./report.md", produced: true },
      { spec: "produce the file ./summary.md", produced: false },
    ];
    const interventions: readonly InterventionReceipt[] = [
      { actor: "required-tools-gate", authorityClass: "deterministic", evidence: "web-search pending", whatChanged: "redirected to tool", iter: 1 },
    ];
    const event: AgentCompleted = {
      ...base,
      outcome: {
        ...outcomeBase,
        deliverables,
        toolCalls: [
          { name: "file-write", ok: true, target: "./report.md" },
          { name: "web-search", ok: false },
        ],
        interventions,
      },
    };
    const asAgentEvent: AgentEvent = event;
    expect(asAgentEvent._tag).toBe("AgentCompleted");
    expect(event.outcome?.deliverables?.length).toBe(2);
    expect(event.outcome?.toolCalls?.[0]?.target).toBe("./report.md");
    expect(event.outcome?.toolCalls?.[1]?.target).toBeUndefined();
    expect(event.outcome?.interventions?.[0]?.authorityClass).toBe("deterministic");
  });

  it("deliverables: null means the run contract declared none", () => {
    const event: AgentCompleted = { ...base, outcome: { ...outcomeBase, deliverables: null, toolCalls: [], interventions: [] } };
    expect(event.outcome?.deliverables).toBeNull();
  });

  it("a tool call needs a name and an ok flag", () => {
    // @ts-expect-error — `ok` is required on every ledger tool call
    const missingOk: ReconciledOutcome = { ...outcomeBase, toolCalls: [{ name: "file-write" }] };
    expect(missingOk.toolCalls?.length).toBe(1);
  });
});
