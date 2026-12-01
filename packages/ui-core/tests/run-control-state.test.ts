import { describe, expect, it } from "bun:test";
import { ackControl, applyControlEvent, beginControl, CONTROL_NOTE_AFTER_MS, controlDisabled, controlIdleLabel, controlLabel, controlNote, settleControl } from "../src/index.js";

describe("beginControl", () => {
  it("starts a control at once and drops a repeat click of the same one", () => {
    const p = beginControl(null, "stop", 100);
    expect(p).toEqual({ kind: "stop", requestedAt: 100 });
    expect(beginControl(p, "stop", 200)).toBeNull();
    expect(beginControl(p, "pause", 200)).toBeNull();
  });

  it("lets Stop escalate a pending Pause and Terminate escalate either; nothing follows a Terminate", () => {
    const pausing = beginControl(null, "pause", 1);
    expect(beginControl(pausing, "stop", 2)?.kind).toBe("stop");
    expect(beginControl(pausing, "terminate", 2)?.kind).toBe("terminate");
    const stopping = beginControl(null, "stop", 1);
    expect(beginControl(stopping, "terminate", 2)?.kind).toBe("terminate");
    const terminating = beginControl(null, "terminate", 1);
    expect(beginControl(terminating, "stop", 2)).toBeNull();
    expect(beginControl(terminating, "terminate", 2)).toBeNull();
  });
});

describe("ackControl / settleControl", () => {
  it("keeps the control pending on an accepted ack, marks a durable end, and clears when nothing was live", () => {
    const p = beginControl(null, "stop", 1);
    expect(ackControl(p, { accepted: true, pending: true, requestedAt: 50 })).toEqual({ kind: "stop", requestedAt: 50, durable: true });
    expect(ackControl(p, { accepted: true, pending: false })).toEqual({ kind: "stop", requestedAt: 1 });
    expect(ackControl(p, { accepted: false, pending: false })).toBeNull();
  });

  it("a settled run has nothing pending; a live one keeps it; a Pause is answered by the paused status", () => {
    const stop = beginControl(null, "stop", 1);
    for (const s of ["completed", "failed", "stopped", "blocked"]) expect(settleControl(stop, s)).toBeNull();
    expect(settleControl(stop, "live")).toBe(stop);
    expect(settleControl(stop, "paused")).toBe(stop);
    const pause = beginControl(null, "pause", 1);
    expect(settleControl(pause, "paused")).toBeNull();
    expect(settleControl(pause, "live")).toBe(pause);
    expect(settleControl(null, "stopped")).toBeNull();
  });
});

describe("applyControlEvent (the framework's RunControlRequested / RunControlApplied)", () => {
  it("Requested shows a control started elsewhere; Applied clears it", () => {
    const shown = applyControlEvent(null, { type: "RunControlRequested", kind: "stop", at: 9 });
    expect(shown).toEqual({ kind: "stop", requestedAt: 9 });
    expect(applyControlEvent(shown, { type: "RunControlRequested", kind: "stop", at: 10 })).toBe(shown);
    expect(applyControlEvent(shown, { type: "RunControlApplied", kind: "stop" })).toBeNull();
  });
});

describe("controlDisabled (which buttons a pending control turns off)", () => {
  it("is off for nothing pending; a pending Pause turns off Pause only; Stop and Terminate are the escalations", () => {
    for (const k of ["pause", "stop", "terminate"] as const) expect(controlDisabled(k, null)).toBe(false);
    expect([controlDisabled("pause", "pause"), controlDisabled("stop", "pause"), controlDisabled("terminate", "pause")]).toEqual([true, false, false]);
    expect([controlDisabled("pause", "stop"), controlDisabled("stop", "stop"), controlDisabled("terminate", "stop")]).toEqual([true, true, false]);
    expect([controlDisabled("pause", "terminate"), controlDisabled("stop", "terminate"), controlDisabled("terminate", "terminate")]).toEqual([true, true, true]);
    expect(controlIdleLabel("terminate")).toBe("Terminate");
  });
});

describe("wording", () => {
  it("labels the pending button and explains a long wait only after the threshold", () => {
    expect(controlLabel("pause")).toBe("Pausing…");
    expect(controlLabel("stop")).toBe("Stopping…");
    expect(controlLabel("terminate")).toBe("Terminating…");
    const p = beginControl(null, "stop", 1_000);
    expect(controlNote(p, 1_000 + CONTROL_NOTE_AFTER_MS - 1)).toBeNull();
    expect(controlNote(p, 1_000 + CONTROL_NOTE_AFTER_MS)).toContain("Terminate ends it now");
    expect(controlNote(beginControl(null, "terminate", 0), CONTROL_NOTE_AFTER_MS)).toContain("Aborting");
    expect(controlNote(null, 99_999)).toBeNull();
  });
});
