import { describe, test, expect } from "bun:test";
import { computeTrustReceipt } from "../src/types/receipt.js";
import type { ModelEscalationFact, ModelEscalationReason } from "../src/index.js";

const base = {
  terminatedBy: "final_answer_tool",
  goalAchieved: true,
  abstained: false,
  success: true,
  modelId: "qwen3:4b",
  now: 1000,
  toolCalls: [{ name: "calculator", ok: true }],
};

describe("TrustReceipt.modelEscalation", () => {
  test("absent input leaves the receipt without the key (byte-identical)", () => {
    const r = computeTrustReceipt(base);
    expect("modelEscalation" in r).toBe(false);
    expect(JSON.stringify(r)).toBe(JSON.stringify(computeTrustReceipt({ ...base, modelEscalation: undefined })));
  });

  test("passes the fact through verbatim", () => {
    const reason: ModelEscalationReason = "stall";
    const fact: ModelEscalationFact = { fromModel: "qwen3:4b", toModel: "claude-sonnet", reason, iteration: 4 };
    const r = computeTrustReceipt({ ...base, modelEscalation: fact });
    expect(r.modelEscalation).toEqual(fact);
  });
});
