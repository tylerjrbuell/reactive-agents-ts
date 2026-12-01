import { describe, expect, test } from "bun:test";
import { claimsFilteredNote, runClaimsFilteredFromLive } from "./memory-claims-filtered.js";

const filtered = (semanticIds: string[], episodeIds: string[]) => ({
  type: "Custom",
  payload: { _tag: "Custom", type: "MemoryCapabilityClaimsFiltered", payload: { taskId: "t", agentId: "a", semanticIds, episodeIds } },
});

describe("MemoryCapabilityClaimsFiltered in the run view", () => {
  test("counts the distinct memories filtered across events", () => {
    const c = runClaimsFilteredFromLive([filtered(["s1", "s2"], ["e1"]), filtered(["s2"], ["e2"]), { type: "AgentStarted", payload: {} }]);
    expect(c).toEqual({ semantic: 2, episodic: 2 });
  });

  test("renders the note with the right count and wording", () => {
    expect(claimsFilteredNote(runClaimsFilteredFromLive([filtered(["s1", "s2"], ["e1"])]))).toBe("3 memories claiming tool access were ignored for this run.");
    expect(claimsFilteredNote(runClaimsFilteredFromLive([filtered([], ["e1"])]))).toBe("1 memory claiming tool access was ignored for this run.");
  });

  test("no event, an empty event, or another Custom event gives no note", () => {
    expect(claimsFilteredNote(runClaimsFilteredFromLive([]))).toBeNull();
    expect(claimsFilteredNote(runClaimsFilteredFromLive([filtered([], [])]))).toBeNull();
    expect(claimsFilteredNote(runClaimsFilteredFromLive([{ type: "Custom", payload: { _tag: "Custom", type: "ReactiveDecision", payload: {} } }]))).toBeNull();
  });
});
