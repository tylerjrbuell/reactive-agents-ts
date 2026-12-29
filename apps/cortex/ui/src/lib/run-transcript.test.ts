// Run: bun run repo test apps/cortex/ui/src/lib/run-transcript.test.ts
import { describe, expect, it } from "bun:test";
import {
  addOptimisticSteer,
  dropOptimisticSteers,
  foldRunTranscriptEvent,
  hydrateRunTranscript,
  initialRunTranscript,
  isRunTranscriptEnded,
  parseRunEventRow,
  runTranscriptTurn,
  type RunTranscriptEvent,
} from "./run-transcript.js";

const ev = (ts: number, type: string, payload: Record<string, unknown> = {}): RunTranscriptEvent => ({ ts, type, payload });

const MID_RUN: RunTranscriptEvent[] = [
  ev(1, "AgentStarted", { task: "Check the deploy", provider: "x" }),
  ev(2, "ReasoningIterationProgress", { iteration: 1, maxIterations: 8 }),
  ev(3, "ThoughtEmitted", { content: "I will list files", iteration: 1 }),
  ev(4, "ToolCallStarted", { toolName: "file-read", callId: "c1", args: { path: "a.md" } }),
  ev(5, "LLMRequestCompleted", { tokensIn: 100, tokensOut: 20 }),
];

describe("run transcript reducer", () => {
  it("hydrates a mid-run transcript with a running tool call and live streaming", () => {
    const s = hydrateRunTranscript("r1", MID_RUN);
    expect(s.task).toBe("Check the deploy");
    expect(s.tokensUsed).toBe(120);
    expect(isRunTranscriptEnded(s)).toBe(false);
    const turn = runTranscriptTurn(s, { live: true });
    expect(turn.streaming).toBe(true);
    expect(turn.toolCalls?.[0]).toMatchObject({ id: "c1", name: "file-read", status: "running", args: { path: "a.md" } });
    expect(turn.reasoningSteps?.[0]?.thought).toBe("I will list files");
    expect(turn.runId).toBe("r1");
  });

  it("completes tool calls with args, duration, output and error", () => {
    let s = hydrateRunTranscript("r1", MID_RUN);
    s = foldRunTranscriptEvent(s, ev(6, "ToolCallCompleted", { toolName: "file-read", callId: "c1", success: true, durationMs: 42, result: "hello" }));
    s = foldRunTranscriptEvent(s, ev(7, "ToolCallStarted", { toolName: "shell", callId: "c2" }));
    s = foldRunTranscriptEvent(s, ev(8, "ToolCallCompleted", { toolName: "shell", callId: "c2", success: false, error: "exit 1" }));
    const calls = runTranscriptTurn(s, { live: true }).toolCalls!;
    expect(calls[0]).toMatchObject({ status: "done", durationMs: 42, result: "hello" });
    expect(calls[1]).toMatchObject({ status: "failed", error: "exit 1" });
  });

  it("streams text and finishes with the final output", () => {
    let s = hydrateRunTranscript("r1", MID_RUN);
    s = foldRunTranscriptEvent(s, ev(6, "TextDelta", { text: "Almost " }));
    expect(runTranscriptTurn(s, { live: true }).liveText).toBe("Almost ");
    s = foldRunTranscriptEvent(s, ev(9, "AgentCompleted", { success: true, output: "All good", durationMs: 8000, totalTokens: 500 }));
    const turn = runTranscriptTurn(s, { live: false });
    expect(isRunTranscriptEnded(s)).toBe(true);
    expect(turn.content).toBe("All good");
    expect(turn.streaming).toBe(false);
    expect(turn.liveText).toBeUndefined();
    expect(turn.runFailed).toBeUndefined();
  });

  it("reports a failed run with its cause", () => {
    const s = hydrateRunTranscript("r1", [...MID_RUN, ev(9, "TaskFailed", { error: "provider down" })]);
    const turn = runTranscriptTurn(s);
    expect(turn.runFailed).toMatchObject({ ending: "failed", error: "provider down" });
    expect(turn.streaming).toBe(false);
  });

  it("marks stopped runs cancelled", () => {
    const s = hydrateRunTranscript("r1", [...MID_RUN, ev(9, "AgentStopped", {})]);
    expect(runTranscriptTurn(s).cancelled).toBe(true);
  });

  it("P2-1: maps user-stop on AgentCompleted and AgentAborted to cancelled (Stopped), distinct from failed and completed", () => {
    const completedByUserStop = hydrateRunTranscript("r-stop-1", [
      ...MID_RUN,
      ev(9, "AgentCompleted", { success: false, terminatedBy: "user-stop", totalIterations: 2 }),
    ]);
    const stopTurn1 = runTranscriptTurn(completedByUserStop);
    expect(stopTurn1.cancelled).toBe(true);
    expect(stopTurn1.runFailed).toBeUndefined();
    expect(stopTurn1.streaming).toBe(false);

    const abortedByUserStop = hydrateRunTranscript("r-stop-2", [
      ...MID_RUN,
      ev(9, "AgentAborted", { reason: "user-stop", iteration: 2 }),
    ]);
    const stopTurn2 = runTranscriptTurn(abortedByUserStop);
    expect(stopTurn2.cancelled).toBe(true);
    expect(stopTurn2.runFailed).toBeUndefined();

    const abortedByError = hydrateRunTranscript("r-fail-1", [
      ...MID_RUN,
      ev(9, "AgentAborted", { reason: "timeout" }),
    ]);
    const failTurn = runTranscriptTurn(abortedByError);
    expect(failTurn.cancelled).toBeUndefined();
    expect(failTurn.runFailed).toMatchObject({ ending: "failed", error: "timeout" });

    const completedOk = hydrateRunTranscript("r-ok-1", [
      ...MID_RUN,
      ev(9, "AgentCompleted", { success: true, output: "Done" }),
    ]);
    const okTurn = runTranscriptTurn(completedOk);
    expect(okTurn.cancelled).toBeUndefined();
    expect(okTurn.runFailed).toBeUndefined();
    expect(okTurn.content).toBe("Done");
  });

  it("shows steers visibly, replacing the optimistic row when the server event lands", () => {
    let s = hydrateRunTranscript("r1", MID_RUN);
    s = addOptimisticSteer(s, "  focus on tests ", 10);
    expect(runTranscriptTurn(s, { live: true }).steering?.[0]?.text).toBe("focus on tests");
    s = foldRunTranscriptEvent(s, ev(11, "UserSteeringQueued", { id: "st1", text: "focus on tests" }));
    expect(s.steers).toHaveLength(1);
    expect(s.steers[0]).toMatchObject({ id: "st1" });
    s = foldRunTranscriptEvent(s, ev(12, "SteeringApplied", { id: "st1", iteration: 2 }));
    expect(runTranscriptTurn(s, { live: true }).steering?.[0]).toMatchObject({ id: "st1", iteration: 2 });
    expect(dropOptimisticSteers(addOptimisticSteer(s, "x", 13)).steers).toHaveLength(1);
  });

  it("ignores unknown events and malformed payload rows", () => {
    const s0 = initialRunTranscript("r9");
    expect(foldRunTranscriptEvent(s0, ev(1, "EntropyScored", { composite: 0.2 }))).toMatchObject({ trace: s0.trace });
    expect(parseRunEventRow({ ts: 1, type: "X", payload: "{not json" }).payload).toEqual({});
    expect(parseRunEventRow({ ts: 1, type: "X", payload: '{"a":1}' }).payload).toEqual({ a: 1 });
  });
});
