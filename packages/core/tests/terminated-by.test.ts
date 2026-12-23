import { describe, it, expect } from "bun:test";
import { Schema } from "effect";
import { TerminatedBy } from "../src/types/result.js";

describe("TerminatedBy", () => {
  it("accepts budget_exceeded", () => {
    expect(Schema.decodeUnknownSync(TerminatedBy)("budget_exceeded")).toBe("budget_exceeded");
  });

  it("still accepts guard_stop and rejects unknown values", () => {
    expect(Schema.decodeUnknownSync(TerminatedBy)("guard_stop")).toBe("guard_stop");
    expect(() => Schema.decodeUnknownSync(TerminatedBy)("nope")).toThrow();
  });
});
