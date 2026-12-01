import { describe, expect, it } from "bun:test";
import { get, writable } from "svelte/store";
import { appliedNote, appliedOf, controlDetailLines, controlFactsOf, controlRowOf, settleControlRows } from "./run-control-events.js";
import { createRunControls } from "./stores/run-control.js";
import { createTimelineStore } from "./stores/timeline-store.js";
import { eventPreview } from "./run-event-log.js";
import type { RunState } from "./stores/run-store.js";

const REQ = { taskId: "t", kind: "stop", requestedAt: 1_000 };
const APP = { taskId: "t", kind: "stop", requestedAt: 1_000, appliedAt: 1_230, latencyMs: 230 };

describe("controlFactsOf (the one mapping from the framework's wire shape)", () => {
  it("reads Requested and Applied; derives latency when the event lacks it; ignores other events and unknown verbs", () => {
    expect(controlFactsOf("RunControlRequested", REQ)).toEqual({ type: "RunControlRequested", kind: "stop", at: 1_000 });
    expect(controlFactsOf("RunControlApplied", APP)).toEqual({ type: "RunControlApplied", kind: "stop", at: 1_230, latencyMs: 230 });
    expect(controlFactsOf("RunControlApplied", { kind: "pause", requestedAt: 10, appliedAt: 25 })?.latencyMs).toBe(15);
    expect(controlFactsOf("ToolCallStarted", REQ)).toBeNull();
    expect(controlFactsOf("RunControlRequested", { kind: "freeze" })).toBeNull();
  });

  it("words the applied state", () => {
    expect(appliedNote(appliedOf(controlFactsOf("RunControlApplied", APP)!)!)).toBe("Stopped in 230 ms");
    expect(appliedNote({ kind: "pause" })).toBe("Paused");
    expect(appliedOf({ type: "RunControlRequested", kind: "stop" })).toBeNull();
  });
});

describe("run controls: the framework's events end the pending state", () => {
  const gated = () => {
    let release: (r: Response) => void = () => {};
    const fetchFn = (() => new Promise<Response>((resolve) => (release = resolve))) as unknown as typeof fetch;
    return { fetchFn, answer: (r: Response) => release(r) };
  };

  it("RunControlApplied ends a pending Stop (before any status) and records the latency; a click clears it", async () => {
    const g = gated();
    const controls = createRunControls({ runId: "r1", fetchFn: g.fetchFn, now: () => 100, onPausedInProcess: () => {} });
    const p = controls.stop();
    g.answer(new Response(JSON.stringify({ ok: true, accepted: true, outcome: "pending", requestedAt: 105 })));
    await p;
    expect(get(controls.pending)?.kind).toBe("stop");
    controls.onControlEvent(controlFactsOf("RunControlApplied", APP)!);
    expect(get(controls.pending)).toBeNull();
    expect(get(controls.applied)).toEqual({ kind: "stop", latencyMs: 230 });
    void controls.terminate();
    expect(get(controls.applied)).toBeNull();
  });

  it("with no event the optimistic path still settles on the run status", async () => {
    const g = gated();
    const controls = createRunControls({ runId: "r1", fetchFn: g.fetchFn, now: () => 100, onPausedInProcess: () => {} });
    void controls.stop();
    controls.onStatus("live");
    expect(get(controls.pending)?.kind).toBe("stop");
    controls.onStatus("stopped");
    expect(get(controls.pending)).toBeNull();
    expect(get(controls.applied)).toBeNull();
  });

  it("a Requested event from another client shows the pending state", () => {
    const controls = createRunControls({ runId: "r1", fetchFn: (() => Promise.reject(new Error("x"))) as unknown as typeof fetch, onPausedInProcess: () => {} });
    controls.onControlEvent(controlFactsOf("RunControlRequested", { kind: "pause", requestedAt: 7 })!);
    expect(get(controls.pending)).toEqual({ kind: "pause", requestedAt: 7 });
  });
});

describe("timeline rows", () => {
  const ev = (type: string, payload: Record<string, unknown>, ts: number) => ({ type, payload, ts, agentId: "a", runId: "r" });
  const stateOf = (events: unknown[], status: string): RunState => ({ events, status } as unknown as RunState);
  const rowsOf = (events: unknown[], status: string) => {
    const store = createTimelineStore(writable(stateOf(events, status)));
    return get(store).flatMap((g) => g.rows).filter((r) => r.category === "control");
  };

  it("renders requested and applied rows with timestamps and the latency", () => {
    const rows = rowsOf([ev("RunControlRequested", REQ, 1_000), ev("RunControlApplied", APP, 1_230)], "stopped");
    expect(rows.map((r) => r.kind)).toEqual(["run-control-requested", "run-control-applied"]);
    expect(rows[0]!.title).toBe("Stop requested");
    expect(rows[1]!.title).toBe("Stop applied · 230 ms after the request");
    expect(rows[1]!.control).toMatchObject({ requestedAt: 1_000, appliedAt: 1_230, latencyMs: 230 });
    expect(controlDetailLines(rows[1]!.control!).map((l) => l.split(" ")[0])).toEqual(["Requested", "Applied", "Latency"]);
  });

  it("says plainly when a requested control was never applied, or is still waiting", () => {
    const ended = rowsOf([ev("RunControlRequested", REQ, 1_000)], "completed");
    expect(ended[0]!.title).toBe("Stop requested · not applied");
    expect(ended[0]!.control?.unapplied).toBe(true);
    const live = rowsOf([ev("RunControlRequested", REQ, 1_000)], "live");
    expect(live[0]!.title).toBe("Stop requested · waiting to apply");
  });

  it("controlRowOf ignores other events; settleControlRows keeps an answered request as is", () => {
    expect(controlRowOf({ type: "ToolCallStarted", payload: {}, ts: 1 }, 0, 1)).toBeNull();
    const rows = [controlRowOf(ev("RunControlRequested", REQ, 1), 0, 1)!, controlRowOf(ev("RunControlApplied", APP, 2), 1, 1)!];
    expect(settleControlRows(rows, true)[0]!.title).toBe("Stop requested");
  });

  it("the Events tab previews both", () => {
    expect(eventPreview({ type: "RunControlApplied", payload: APP })).toBe("Stop applied · 230 ms after the request");
  });
});
