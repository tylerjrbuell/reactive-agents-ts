import { describe, expect, it } from "bun:test";
import { get } from "svelte/store";
import { createRunControls } from "./run-control.js";

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });

/** A fetch the test settles by hand, so what the UI shows while the request is in flight can be read. */
function gatedFetch() {
  const calls: string[] = [];
  let release: (r: Response | Error) => void = () => {};
  const fetchFn = ((url: string) => {
    calls.push(url);
    return new Promise<Response>((resolve, reject) => {
      release = (r) => (r instanceof Error ? reject(r) : resolve(r));
    });
  }) as unknown as typeof fetch;
  return { fetchFn, calls, answer: (r: Response | Error) => release(r) };
}

const make = (fetchFn: typeof fetch) => {
  const paused: string[] = [];
  const controls = createRunControls({ runId: "r1", fetchFn, now: () => 100, onPausedInProcess: () => paused.push("paused") });
  return { controls, paused };
};

describe("run controls: pending state", () => {
  it("shows Stopping… synchronously on click, before the request has answered; a repeat click sends nothing", async () => {
    const g = gatedFetch();
    const { controls } = make(g.fetchFn);
    const first = controls.stop();
    expect(get(controls.pending)).toEqual({ kind: "stop", requestedAt: 100 });
    void controls.stop();
    expect(g.calls).toHaveLength(1);
    g.answer(json({ ok: true, accepted: true, outcome: "pending", requestedAt: 105 }));
    await first;
    expect(get(controls.pending)).toEqual({ kind: "stop", requestedAt: 105, durable: true });
    controls.onStatus("live");
    expect(get(controls.pending)?.kind).toBe("stop");
    controls.onStatus("stopped"); // the run's own event answers it
    expect(get(controls.pending)).toBeNull();
  });

  it("Terminate goes through while a Stop is pending (the escalation)", async () => {
    const g = gatedFetch();
    const { controls } = make(g.fetchFn);
    void controls.stop();
    void controls.terminate();
    expect(get(controls.pending)?.kind).toBe("terminate");
    expect(g.calls.map((u) => u.split("/").pop())).toEqual(["stop", "terminate"]);
  });

  it("rolls the pending state back when the request fails (server refusal)", async () => {
    const g = gatedFetch();
    const { controls } = make(g.fetchFn);
    const p = controls.pause();
    expect(get(controls.pending)?.kind).toBe("pause");
    g.answer(json({ error: "boom" }, 500));
    await p;
    expect(get(controls.pending)).toBeNull();
  });

  it("rolls back to the earlier pending control when an escalation fails, and when the network throws", async () => {
    const g = gatedFetch();
    const { controls } = make(g.fetchFn);
    const pausing = controls.pause();
    g.answer(json({ ok: true, accepted: true, outcome: "pending" }));
    await pausing;
    const stopping = controls.stop();
    expect(get(controls.pending)?.kind).toBe("stop");
    g.answer(new Error("network down"));
    await stopping;
    expect(get(controls.pending)?.kind).toBe("pause");
  });

  it("a Pause the server could only hold in process reads paused at once and clears the pending state", async () => {
    const g = gatedFetch();
    const { controls, paused } = make(g.fetchFn);
    const p = controls.pause();
    g.answer(json({ ok: true, accepted: true, outcome: "not-live" }));
    await p;
    expect(get(controls.pending)).toBeNull();
    expect(paused).toEqual(["paused"]);
  });

  it("an ack for a run that was not live clears the pending state", async () => {
    const g = gatedFetch();
    const { controls } = make(g.fetchFn);
    const p = controls.terminate();
    g.answer(json({ ok: true, accepted: false, outcome: "not-live" }));
    await p;
    expect(get(controls.pending)).toBeNull();
  });

  it("a framework control event drives the same state", () => {
    const { controls } = make((() => new Promise(() => {})) as unknown as typeof fetch);
    controls.onControlEvent({ type: "RunControlRequested", kind: "stop", at: 7 });
    expect(get(controls.pending)).toEqual({ kind: "stop", requestedAt: 7 });
    controls.onControlEvent({ type: "RunControlApplied", kind: "stop" });
    expect(get(controls.pending)).toBeNull();
  });
});
