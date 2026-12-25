import { describe, expect, test } from "bun:test";
import { foldApprovalJudgments, foldJudgments, type JudgmentEventLike } from "../src/index.js";

const ledger = (entries: readonly unknown[], extra: Record<string, unknown> = {}): JudgmentEventLike => ({
  type: "LedgerEntryAppended",
  payload: { taskId: "run-1", agentId: "a", entries, ...extra },
  ts: 7,
});

const judged = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: "approval-judged",
  iteration: 1,
  seq: 1,
  toolName: "shell-execute",
  effect: "unknown",
  tier: "system1",
  model: "nimble",
  decision: "escalate-to-human",
  confidence: 0.95,
  rationale: "The judge left it to a person.",
  latencyMs: 25,
  ...extra,
});

describe("foldApprovalJudgments", () => {
  test("one row per approval-judged entry, with what the judge said; other entry kinds are skipped", () => {
    const rows = foldApprovalJudgments([
      { type: "AgentStarted", payload: {}, ts: 1 },
      ledger([{ kind: "requirement", requirementId: "answer", seq: 0 }, judged()]),
    ]);
    expect(rows).toEqual([
      {
        id: "1:1",
        ts: 7,
        toolName: "shell-execute",
        effect: "unknown",
        tier: "system1",
        model: "nimble",
        decision: "escalate-to-human",
        confidence: 0.95,
        rationale: "The judge left it to a person.",
        latencyMs: 25,
      },
    ]);
  });

  test("a judge that gave no answer has no confidence, and a fixed rule has no model either", () => {
    const rows = foldApprovalJudgments([
      ledger([
        judged({ confidence: undefined, rationale: "no answer within 300ms" }),
        judged({ tier: "redline", model: undefined, confidence: undefined, rationale: "Red-line floor" }),
      ]),
    ]);
    expect(rows.map((r) => ["confidence" in r, "model" in r, r.tier])).toEqual([
      [false, true, "system1"],
      [false, false, "redline"],
    ]);
  });

  test("a resumed run announces its ledger again: the judgment stays one row", () => {
    const rows = foldApprovalJudgments([ledger([judged()]), ledger([judged()], { restored: true }), ledger([{ kind: "tool-result", seq: 2 }])]);
    expect(rows).toHaveLength(1);
  });

  test("a sub-agent's judgment shows on its own run, not again on the parent's; the run's own later pass counts", () => {
    const rows = foldApprovalJudgments([ledger([judged({ pass: "sub-agent:kid" }), judged({ pass: "continuation", toolName: "file-write" })])]);
    expect(rows.map((r) => r.toolName)).toEqual(["file-write"]);
  });

  test("the ApprovalJudged event adds no second row and no judgment to the asks", () => {
    const both: JudgmentEventLike[] = [{ type: "ApprovalJudged", payload: judged(), ts: 6 }, ledger([judged()])];
    expect(foldApprovalJudgments(both)).toHaveLength(1);
    expect(foldJudgments(both).judgments).toBe(0);
  });

  test("malformed payloads and entries add no row and do not throw", () => {
    const rows = foldApprovalJudgments([
      { type: "LedgerEntryAppended", payload: {}, ts: 1 },
      ledger([null, 3, judged({ toolName: "" }), judged({ decision: "maybe" }), judged({ tier: "other" })]),
    ]);
    expect(rows).toEqual([]);
  });
});
