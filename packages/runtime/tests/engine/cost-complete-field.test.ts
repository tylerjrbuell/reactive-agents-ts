import { describe, expect, it } from "bun:test";
import { costCompleteField, costCompleteOf } from "../../src/engine/finalize/run-cost.js";

describe("costCompleteField", () => {
  it("writes nothing when complete", () => {
    expect(costCompleteField(true)).toEqual({});
    expect("costComplete" in costCompleteField(true)).toBe(false);
  });
  it("writes costComplete:false when incomplete", () => {
    expect(costCompleteField(false)).toEqual({ costComplete: false });
  });
});

describe("costCompleteOf", () => {
  it("treats undefined record, absent and true as complete", () => {
    expect(costCompleteOf(undefined)).toBe(true);
    expect(costCompleteOf({})).toBe(true);
    expect(costCompleteOf({ costComplete: undefined })).toBe(true);
    expect(costCompleteOf({ costComplete: true })).toBe(true);
  });
  it("treats only an explicit false as incomplete", () => {
    expect(costCompleteOf({ costComplete: false })).toBe(false);
  });
});
