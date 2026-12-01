import { describe, expect, it } from "bun:test";
import { appliedNote, appliedOf, controlFactsOf, controlRowOf, settleControlRows } from "../src/index.js";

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

describe("control rows (pure)", () => {
  const ev = (type: string, payload: Record<string, unknown>, ts: number) => ({ type, payload, ts });

  it("builds requested and applied rows with the latency", () => {
    const req = controlRowOf(ev("RunControlRequested", REQ, 1_000), 0, 1)!;
    const app = controlRowOf(ev("RunControlApplied", APP, 1_230), 1, 1)!;
    expect(req.title).toBe("Stop requested");
    expect(app.title).toBe("Stop applied · 230 ms after the request");
    expect(app.control).toMatchObject({ requestedAt: 1_000, appliedAt: 1_230, latencyMs: 230 });
  });

  it("controlRowOf ignores other events; settleControlRows words an unanswered request", () => {
    expect(controlRowOf({ type: "ToolCallStarted", payload: {}, ts: 1 }, 0, 1)).toBeNull();
    const req = controlRowOf(ev("RunControlRequested", REQ, 1), 0, 1)!;
    const app = controlRowOf(ev("RunControlApplied", APP, 2), 1, 1)!;
    expect(settleControlRows([req, app], true)[0]!.title).toBe("Stop requested");
    expect(settleControlRows([req], true)[0]!.title).toBe("Stop requested · not applied");
    expect(settleControlRows([req], false)[0]!.title).toBe("Stop requested · waiting to apply");
  });
});
