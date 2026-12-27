import { describe, expect, it } from "bun:test";
import {
  continueBody,
  continueKindOf,
  continueTarget,
  DEFAULT_EXTRA_ITERATIONS,
  endingSupersededByContinue,
  MAX_EXTRA_ITERATIONS,
  parseExtraIterations,
  type ContinueTurn,
  type ResumableRunWire,
  type StopWire,
} from "../src/index.js";

const stop = (over: Partial<StopWire> = {}): StopWire => ({
  reason: "loop_detected:repeat",
  repeatedTool: "web-search",
  toolsDone: [{ tool: "web-search", calls: 3 }, { tool: "file-read", calls: 1 }],
  unfinished: ["write report", "send summary"],
  iteration: 7,
  ...over,
});
const run = (over: Partial<ResumableRunWire> = {}): ResumableRunWire => ({ runId: "d1", task: "t", updatedAt: 1, status: "stopped", kind: "loop", stop: stop(), ...over });

describe("iteration grant and request body", () => {
  it("reads empty as the default and refuses anything but a whole number in range", () => {
    expect(parseExtraIterations("")).toEqual({ ok: true, value: DEFAULT_EXTRA_ITERATIONS });
    expect(parseExtraIterations(" 25 ")).toEqual({ ok: true, value: 25 });
    for (const bad of ["0", "-3", "2.5", "abc", String(MAX_EXTRA_ITERATIONS + 1)]) expect(parseExtraIterations(bad).ok).toBe(false);
  });

  it("sends only what differs from the framework default", () => {
    expect(continueBody("", "10")).toEqual({ ok: true, body: {} });
    expect(continueBody("  use the cache ", "20")).toEqual({ ok: true, body: { note: "use the cache", extraIterations: 20 } });
    expect(continueBody("x", "0").ok).toBe(false);
  });
});

describe("endingSupersededByContinue (one card per stop)", () => {
  it("drops the generic failed note when the Continue card names the same step limit", () => {
    expect(endingSupersededByContinue({ ending: "failed", terminatedBy: "max_iterations", error: "max_iterations" }, "budget")).toBe(true);
    expect(endingSupersededByContinue({ ending: "partial", terminatedBy: "max_iterations" }, "budget")).toBe(true);
    expect(endingSupersededByContinue({ ending: "failed", error: "Run did not finish (max_iterations)" }, "budget")).toBe(true);
    expect(endingSupersededByContinue({ ending: "failed", terminatedBy: "loop_detected:repeat" }, "loop")).toBe(true);
    expect(endingSupersededByContinue({ ending: "failed", terminatedBy: "timeout" }, "timeout")).toBe(true);
  });

  it("drops the note of a stop or pause by the person when the Continue card is offered for it", () => {
    expect(endingSupersededByContinue({ ending: "partial", interruptedBy: "user" }, "user-stopped")).toBe(true);
    expect(endingSupersededByContinue({ ending: "interrupted", interruptedBy: "user" }, "user-paused")).toBe(true);
    // Not offered (non-durable chat): the inline note and Retry stay.
    expect(endingSupersededByContinue({ ending: "partial", interruptedBy: "user" }, undefined)).toBe(false);
    // A user-stop card does not replace a note about something else.
    expect(endingSupersededByContinue({ ending: "interrupted", interruptedBy: "disconnect" }, "user-stopped")).toBe(false);
    expect(endingSupersededByContinue({ ending: "failed", terminatedBy: "max_iterations" }, "user-stopped")).toBe(false);
  });

  it("collapses duplicate stacked error cards when the Continue card is offered for an error or crash", () => {
    expect(endingSupersededByContinue({ ending: "failed", terminatedBy: "llm_error" }, "error")).toBe(true);
    expect(endingSupersededByContinue({ ending: "failed", error: "Provider 500" }, "error")).toBe(true);
    expect(endingSupersededByContinue({ ending: "failed" }, "crash")).toBe(true);
  });

  it("keeps the note when nothing is offered or the stop reason differs", () => {
    expect(endingSupersededByContinue({ ending: "failed", terminatedBy: "max_iterations" }, undefined)).toBe(false);
    expect(endingSupersededByContinue({ ending: "failed", terminatedBy: "max_iterations" }, "loop")).toBe(false);
    expect(endingSupersededByContinue({ ending: "failed", terminatedBy: "max_iterations" }, "error")).toBe(false);
    expect(endingSupersededByContinue({ ending: "failed", terminatedBy: "max_iterations" }, "crash")).toBe(false);
    expect(endingSupersededByContinue({ ending: "interrupted", terminatedBy: "max_iterations" }, "budget")).toBe(false);
    expect(endingSupersededByContinue({ ending: "abstained", terminatedBy: "max_iterations" }, "budget")).toBe(false);
  });
});

describe("continueTarget", () => {
  const failed: ContinueTurn = { role: "assistant", runFailed: { ending: "failed" } };
  const resumable = [run({ runId: "old", updatedAt: 1 }), run({ runId: "new", updatedAt: 9 })];

  it("offers the newest stopped run on the latest failed assistant turn", () => {
    expect(continueTarget([{ role: "user" }, failed], false, resumable)?.runId).toBe("new");
    expect(continueTarget([{ role: "user" }, { role: "assistant", runFailed: { ending: "partial" } }], false, resumable)?.runId).toBe("new");
  });

  it("offers nothing while a turn is in flight, with no stopped run, or when the turn did not fail", () => {
    expect(continueTarget([failed], true, resumable)).toBeUndefined();
    expect(continueTarget([failed], false, [])).toBeUndefined();
    expect(continueTarget([{ role: "assistant" }], false, resumable)).toBeUndefined();
    expect(continueTarget([failed, { role: "user" }], false, resumable)).toBeUndefined();
    expect(continueTarget([{ role: "assistant", streaming: true, runFailed: { ending: "failed" } }], false, resumable)).toBeUndefined();
  });

  it("never offers it for an abstention", () => {
    expect(continueTarget([{ role: "assistant", runFailed: { ending: "abstained" } }], false, resumable)).toBeUndefined();
  });

  it("offers it on a turn the person stopped: the framework keeps that run resumable (needs the stored run)", () => {
    const stopped: ContinueTurn = { role: "assistant", runFailed: { ending: "interrupted" } };
    const mine = [run({ runId: "by-user", kind: "user-stopped", status: "stopped", updatedAt: 3 })];
    expect(continueTarget([{ role: "user" }, stopped], false, mine)?.runId).toBe("by-user");
    expect(continueTarget([{ role: "user" }, stopped], false, [])).toBeUndefined();
  });
});

describe("continueTarget: only a run that belongs to the latest reply", () => {
  const stoppedByUser: ContinueTurn = { role: "assistant", ts: 500, runFailed: { ending: "partial", interruptedBy: "user" } };
  const earlier: ContinueTurn[] = [{ role: "user", ts: 100 }, { role: "assistant", ts: 200 }, { role: "user", ts: 480 }];

  it("ignores an interrupted run stored before the previous exchange ended (the live 'nothing to continue from' contradiction)", () => {
    const stale = [run({ runId: "stale", kind: "user-paused", status: "paused", updatedAt: 150 })];
    expect(continueTarget([...earlier, stoppedByUser], false, stale)).toBeUndefined();
    const fresh = [...stale, run({ runId: "fresh", kind: "user-stopped", status: "stopped", updatedAt: 495 })];
    expect(continueTarget([...earlier, stoppedByUser], false, fresh)?.runId).toBe("fresh");
  });

  it("for a reply the person stopped, offers only a run the person stopped", () => {
    const loop = [run({ runId: "loop", kind: "loop", updatedAt: 495 })];
    expect(continueTarget([...earlier, stoppedByUser], false, loop)).toBeUndefined();
    expect(continueTarget([...earlier, { role: "assistant", ts: 500, runFailed: { ending: "failed" } }], false, loop)?.runId).toBe("loop");
  });
});

describe("continueKindOf: a Paused reply reads as paused, not stopped", () => {
  const paused: ContinueTurn = { role: "assistant", runFailed: { ending: "interrupted", interruptedBy: "user", userInterrupt: "pause" } };
  const stopped: ContinueTurn = { role: "assistant", runFailed: { ending: "interrupted", interruptedBy: "user" } };
  it("maps a stored user-stopped kind to user-paused for a Paused turn only", () => {
    expect(continueKindOf("user-stopped", paused)).toBe("user-paused");
    expect(continueKindOf("user-stopped", stopped)).toBe("user-stopped");
    expect(continueKindOf("user-paused", stopped)).toBe("user-paused");
  });
  it("leaves every other kind alone, even on a Paused turn", () => {
    expect(continueKindOf("loop", paused)).toBe("loop");
    expect(continueKindOf("user-stopped", undefined)).toBe("user-stopped");
  });
});
