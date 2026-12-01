import { describe, expect, it } from "bun:test";
import { controlAckOf, interruptToast } from "../src/index.js";

const ENABLE = "Turn on durable runs";

describe("interruptToast", () => {
  it("promises Continue only when the run was saved", () => {
    const saved = interruptToast("stop", { ok: true, persisted: true }, "on the Runs page", ENABLE);
    expect(saved).toMatchObject({ tone: "success", title: "Stopped" });
    expect(saved.detail).toContain("on the Runs page");
    const paused = interruptToast("pause", { ok: true, persisted: true }, "on the Runs page", ENABLE);
    expect(paused.title).toBe("Paused");
  });

  it("says plainly that a run without Durable runs cannot continue, with the host's enable hint", () => {
    const t = interruptToast("pause", { ok: true, persisted: false }, "x", ENABLE);
    expect(t.tone).toBe("warning");
    expect(t.detail).toContain("Durable runs");
    expect(t.detail).toContain(ENABLE);
    expect(t.title).toBe("Stopped");
  });

  it("reports a run that was not running and a server that did not answer", () => {
    expect(interruptToast("stop", { ok: true, persisted: false, stopped: false }, "x", ENABLE).title).toBe("Nothing was running");
    expect(interruptToast("stop", { ok: false }, "x", ENABLE).title).toBe("Could not stop the run");
  });
});

describe("controlAckOf", () => {
  it("reads the immediate ack: accepted, pending (a durable run is ending) and the server's requestedAt", async () => {
    expect(await controlAckOf(new Response(JSON.stringify({ ok: true, accepted: true, outcome: "pending", requestedAt: 5 })))).toEqual({ ok: true, accepted: true, pending: true, requestedAt: 5 });
    expect(await controlAckOf(new Response(JSON.stringify({ ok: true, accepted: false, outcome: "not-live" })))).toEqual({ ok: true, accepted: false, pending: false });
    expect(await controlAckOf(new Response(JSON.stringify({ ok: true })))).toEqual({ ok: true, accepted: true, pending: false });
    expect(await controlAckOf(new Response("nope", { status: 500 }))).toEqual({ ok: false });
    expect(await controlAckOf(new Response("not json"))).toEqual({ ok: true, accepted: true, pending: false });
  });
});
