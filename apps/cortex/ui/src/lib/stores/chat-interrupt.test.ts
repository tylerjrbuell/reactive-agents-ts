import { describe, expect, it } from "bun:test";
import { get } from "svelte/store";
import { beginInterrupt, friendlyChatError, interruptPhase, interruptTurn, notAcceptedNotice, releaseHeldInterrupt, whenInterruptIdle } from "./chat-interrupt.js";

describe("interrupt phase (pending Stop / Pause)", () => {
  it("enters the phase at once, drops a second press, and settles back to idle", () => {
    expect(get(interruptPhase)).toBe("idle");
    const done = beginInterrupt("stopping");
    expect(get(interruptPhase)).toBe("stopping");
    expect(beginInterrupt("stopping")).toBeNull();
    expect(beginInterrupt("pausing")).toBeNull();
    expect(get(interruptPhase)).toBe("stopping");
    done?.();
    expect(get(interruptPhase)).toBe("idle");
    const again = beginInterrupt("pausing");
    expect(get(interruptPhase)).toBe("pausing");
    again?.();
  });

  it("whenInterruptIdle resolves at once when idle, after the settle when pending, and after the bound if never settled", async () => {
    await whenInterruptIdle();
    const done = beginInterrupt("stopping")!;
    let resolved = false;
    const waiting = whenInterruptIdle(1000).then(() => (resolved = true));
    await Promise.resolve();
    expect(resolved).toBe(false);
    done();
    await waiting;
    expect(resolved).toBe(true);

    const stuck = beginInterrupt("stopping")!;
    const t0 = Date.now();
    await whenInterruptIdle(30);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
    stuck();
  });
});

describe("interruptTurn (pending, held until the stream ends, not accepted)", () => {
  it("is pending for the whole request, then idle; a press while pending is dropped without a second request", async () => {
    let finish: (a: { ok: true; pending: boolean }) => void = () => {};
    let calls = 0;
    const request = () => {
      calls += 1;
      return new Promise<{ ok: true; pending: boolean }>((r) => (finish = r));
    };
    const first = interruptTurn("stopping", request);
    expect(get(interruptPhase)).toBe("stopping");
    expect(await interruptTurn("stopping", request)).toBeUndefined();
    expect(calls).toBe(1);
    finish({ ok: true, pending: false });
    expect(await first).toEqual({ ok: true, pending: false });
    expect(get(interruptPhase)).toBe("idle");
  });

  it("a pending answer (a durable run still ending) keeps the phase until the stream ends, then runs `landed`", async () => {
    const landed: unknown[] = [];
    const answer = await interruptTurn("pausing", async () => ({ ok: true as const, pending: true }), (a) => landed.push(a));
    expect(answer).toEqual({ ok: true, pending: true });
    expect(get(interruptPhase)).toBe("pausing");
    expect(landed).toEqual([]);
    expect(await interruptTurn("pausing", async () => ({ ok: true as const, pending: false }))).toBeUndefined(); // repeat press dropped
    releaseHeldInterrupt();
    expect(get(interruptPhase)).toBe("idle");
    expect(landed).toEqual([{ ok: true, pending: true }]);
    releaseHeldInterrupt(); // nothing held: a no-op
  });

  it("clears the phase when the request fails (never stuck on Stopping…)", async () => {
    expect(await interruptTurn("pausing", async () => ({ ok: false as const }))).toEqual({ ok: false });
    expect(get(interruptPhase)).toBe("idle");
    await expect(interruptTurn("stopping", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(get(interruptPhase)).toBe("idle");
  });
});

describe("wording", () => {
  it("maps the raw busy sentence to words a person can act on, and passes other messages through", () => {
    expect(friendlyChatError("Chat session 01ABC is busy: a turn is already in flight")).toBe(
      "The previous reply is still stopping. Try again in a moment.",
    );
    expect(friendlyChatError("Turn 4 not found in session x")).toBe("Turn 4 not found in session x");
  });

  it("names Stop or Pause in the not-accepted notice", () => {
    expect(notAcceptedNotice("stop").title).toContain("stop");
    expect(notAcceptedNotice("pause").title).toContain("pause");
  });
});
