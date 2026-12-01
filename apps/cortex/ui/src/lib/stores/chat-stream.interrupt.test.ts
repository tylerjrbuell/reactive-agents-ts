import { afterEach, describe, expect, it } from "bun:test";
import { requestTurnPause, requestTurnStop, requestTurnStopAnswer } from "./chat-stream.js";

const originalFetch = globalThis.fetch;
const answer = (body: unknown, status = 200) => {
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
};

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("Stop / Pause answers carry whether a durable run is still ending", () => {
  it("Stop: outcome pending = the stream closing will say when; anything else = the turn was ended already", async () => {
    answer({ ok: true, stopped: true, outcome: "pending" });
    expect(await requestTurnStopAnswer("s1")).toEqual({ ok: true, stopped: true, pending: true });
    answer({ ok: true, stopped: true, outcome: "not-live" });
    expect(await requestTurnStopAnswer("s1")).toEqual({ ok: true, stopped: true, pending: false });
    answer({ stopped: true });
    expect(await requestTurnStopAnswer("s1")).toEqual({ ok: true, stopped: true, pending: false });
  });

  it("Stop: a refusal or a network failure is not ok; the boolean wrapper stays false", async () => {
    answer({ error: "x" }, 500);
    expect(await requestTurnStopAnswer("s1")).toEqual({ ok: false });
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await requestTurnStop("s1")).toBe(false);
  });

  it("Pause: a pending durable run counts as being saved (Continue follows); a not-live one saved nothing", async () => {
    answer({ stopped: true, persisted: false, outcome: "pending" });
    expect(await requestTurnPause("s1")).toEqual({ ok: true, stopped: true, persisted: true, pending: true });
    answer({ stopped: true, persisted: false, outcome: "not-live" });
    expect(await requestTurnPause("s1")).toEqual({ ok: true, stopped: true, persisted: false, pending: false });
  });
});
