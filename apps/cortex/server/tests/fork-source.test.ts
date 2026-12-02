import { describe, expect, it } from "bun:test";
import { noCheckpointMessage } from "../services/fork-source.js";

describe("fork source messages", () => {
  it("names the iteration the way the run view numbers it (1-based), not the framework's 0-based checkpoint", () => {
    // The drawer title for checkpoint 1 is "Fork from iteration 2".
    expect(noCheckpointMessage(1)).toContain("iteration 2");
    expect(noCheckpointMessage(0)).toContain("iteration 1");
    expect(noCheckpointMessage(1)).not.toContain("iteration 1.");
  });
});
