import { describe, expect, it } from "bun:test";
import { Schema } from "effect";
import { ReasoningMetadataSchema } from "../../src/types/reasoning.js";

describe("ReasoningMetadataSchema.terminatedBy", () => {
  const base = { duration: 1, cost: 0, tokensUsed: 0, stepsCount: 1, confidence: 0.5 };

  it("decodes an open-string value such as budget-limit:x", () => {
    const decoded = Schema.decodeUnknownSync(ReasoningMetadataSchema)({
      ...base,
      terminatedBy: "budget-limit:x",
    });
    expect(decoded.terminatedBy).toBe("budget-limit:x");
  });
});
