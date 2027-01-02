import { describe, expect, test } from "bun:test";
import type { UiStreamEvent } from "@reactive-agents/ui-core";
import { displayLivePhaseOf, initialLivePhase, reduceLivePhase } from "./live-phase.js";

describe("live-phase reducer", () => {
  test("walks through Thinking -> Prefetching inputs -> Calling <tool> -> Repairing tool call -> Refused by policy -> Verifying checks", () => {
    let phase = initialLivePhase();
    expect(phase).toEqual({ kind: "thinking", label: "Thinking", tone: "running" });
    // A lifecycle phase that names the model is no proof one is loading.
    expect(reduceLivePhase(phase, { _tag: "PhaseStarted", phase: "bootstrap", timestamp: 0 })).toBe(phase);

    phase = reduceLivePhase(phase, { _tag: "PhaseStarted", phase: "input-prefetch", timestamp: 1 });
    expect(phase).toEqual({ kind: "prefetching-inputs", label: "Prefetching inputs", tone: "running" });

    phase = reduceLivePhase(phase, {
      _tag: "ToolCallStarted",
      toolName: "mcp__enterprise_analytics_cluster__run_sql_query",
      callId: "c1",
    });
    expect(phase).toEqual({
      kind: "calling-tool",
      label: "Calling mcp__enterprise_analytics_cluster__run_sql_query",
      toolName: "mcp__enterprise_analytics_cluster__run_sql_query",
      tone: "running",
    });

    phase = reduceLivePhase(phase, {
      _tag: "ExitGateDecision",
      decision: "repair",
      outstanding: ["fix tool call args"],
      iteration: 2,
    });
    expect(phase).toEqual({ kind: "repairing-tool-call", label: "Repairing tool call", tone: "warn" });

    const refusedEvent = {
      _tag: "ToolCallCompleted",
      toolName: "file-write",
      callId: "c2",
      durationMs: 4,
      success: false,
      error: "outside working root",
      failureKind: "refused",
    } as UiStreamEvent;
    phase = reduceLivePhase(phase, refusedEvent);
    expect(phase).toEqual({ kind: "refused-by-policy", label: "Refused by policy", tone: "bad" });

    phase = reduceLivePhase(phase, { _tag: "PhaseStarted", phase: "verify", timestamp: 2 });
    expect(phase).toEqual({ kind: "verifying-checks", label: "Verifying checks", tone: "running" });
  });

  test("returns to Thinking when a normal tool call completes", () => {
    let phase = reduceLivePhase(initialLivePhase(), {
      _tag: "ToolCallStarted",
      toolName: "file-read",
      callId: "c1",
    });
    expect(phase.label).toBe("Calling file-read");

    phase = reduceLivePhase(phase, {
      _tag: "ToolCallCompleted",
      toolName: "file-read",
      callId: "c1",
      durationMs: 12,
      success: true,
      result: "ok",
    });
    expect(phase.label).toBe("Thinking");
  });

  test("displayLivePhaseOf prefers concrete phase, then strategy label, then model load, then Thinking", () => {
    expect(displayLivePhaseOf(undefined, undefined).label).toBe("Thinking");
    expect(displayLivePhaseOf(undefined, undefined, true).label).toBe("Loading model");
    expect(displayLivePhaseOf(initialLivePhase(), "Critiquing 1", true).label).toBe("Critiquing 1");
    expect(
      displayLivePhaseOf(
        { kind: "verifying-checks", label: "Verifying checks", tone: "running" },
        "Critiquing 1",
      ).label,
    ).toBe("Verifying checks");
  });
});
