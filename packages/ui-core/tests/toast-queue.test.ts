import { describe, expect, it } from "bun:test";
import { TOAST_DURATIONS_MS, addToast, createPauseGate, createToastQueue, visibleToasts,removeToast, removeToastByKey, tipOpenDelay, TIP_SHOW_DELAY_MS, type Toast } from "../src/index.js";

/** A manual clock: timers run when the test advances it. */
function clock() {
  let now = 0;
  let next = 0;
  const pending = new Map<number, { at: number; run: () => void }>();
  return {
    setTimer: (run: () => void, ms: number) => {
      pending.set((next += 1), { at: now + ms, run });
      return next;
    },
    clearTimer: (h: unknown) => void pending.delete(h as number),
    advance(ms: number) {
      now += ms;
      for (const [h, t] of [...pending]) {
        if (t.at <= now) {
          pending.delete(h);
          t.run();
        }
      }
    },
    pendingCount: () => pending.size,
  };
}

const queue = () => {
  const c = clock();
  let n = 0;
  return { c, q: createToastQueue({ setTimer: c.setTimer, clearTimer: c.clearTimer, newId: () => `t${(n += 1)}` }) };
};

describe("toast list transitions", () => {
  const base: Toast = { id: "a", kind: "info", title: "A", durationMs: 0, key: "k" };
  it("addToast replaces an earlier toast with the same key", () => {
    const list = addToast([base], { kind: "info", title: "B", durationMs: 0, key: "k" }, "b");
    expect(list.map((t) => t.id)).toEqual(["b"]);
  });
  it("addToast keeps toasts without a key side by side", () => {
    const list = addToast([{ ...base, key: undefined }], { kind: "info", title: "B", durationMs: 0 }, "b");
    expect(list.map((t) => t.id)).toEqual(["a", "b"]);
  });
  it("removeToast and removeToastByKey drop only the match", () => {
    expect(removeToast([base], "a")).toEqual([]);
    expect(removeToast([base], "zz")).toEqual([base]);
    expect(removeToastByKey([base], "k")).toEqual([]);
  });
});

describe("toast queue", () => {
  it("a toast dismisses itself after its duration, not before", () => {
    const { c, q } = queue();
    q.success("Saved");
    c.advance(TOAST_DURATIONS_MS.success - 1);
    expect(q.get()).toHaveLength(1);
    c.advance(1);
    expect(q.get()).toHaveLength(0);
  });
  it("each kind keeps its own duration; permanent and prompt toasts are sticky", () => {
    const { c, q } = queue();
    q.error("e");
    q.permanent("info", "p");
    q.prompt({ title: "ask", buttons: [] });
    c.advance(TOAST_DURATIONS_MS.error);
    expect(q.get().map((t) => t.title)).toEqual(["p", "ask"]);
    expect(c.pendingCount()).toBe(0);
  });
  it("a prompt is a warning by default and de-dupes by key", () => {
    const { q } = queue();
    q.prompt({ title: "A", buttons: [], key: "dup" });
    q.prompt({ title: "B", buttons: [], key: "dup" });
    expect(q.get()).toHaveLength(1);
    expect(q.get()[0]).toMatchObject({ title: "B", kind: "warning", durationMs: 0 });
  });
  it("removeByKey and remove cancel the pending timeout", () => {
    const { c, q } = queue();
    const id = q.info("a");
    q.success("b", undefined, undefined, "run-1");
    expect(c.pendingCount()).toBe(2);
    q.remove(id);
    q.removeByKey("run-1");
    expect(c.pendingCount()).toBe(0);
    expect(q.get()).toEqual([]);
  });
  it("a replaced toast loses its timeout, so the new one gets its full time", () => {
    const { c, q } = queue();
    q.error("first", undefined, undefined, "k");
    c.advance(5000);
    q.error("second", undefined, undefined, "k");
    c.advance(3000);
    expect(q.get().map((t) => t.title)).toEqual(["second"]);
  });
  it("subscribe follows the store contract: immediate call, every change, unsubscribe", () => {
    const { q } = queue();
    const seen: number[] = [];
    const off = q.subscribe((t) => seen.push(t.length));
    q.permanent("info", "x");
    q.permanent("info", "y");
    off();
    q.permanent("info", "z");
    expect(seen).toEqual([0, 1, 2]);
  });
});

/** A manual clock with a readable `now`, so pause and resume can be measured. */
function timedQueue(maxVisible?: number) {
  let now = 0;
  let next = 0;
  let n = 0;
  const pending = new Map<number, { at: number; run: () => void }>();
  const q = createToastQueue({
    setTimer: (run, ms) => {
      pending.set((next += 1), { at: now + ms, run });
      return next;
    },
    clearTimer: (h) => void pending.delete(h as number),
    newId: () => `t${(n += 1)}`,
    now: () => now,
    ...(maxVisible === undefined ? {} : { maxVisible }),
  });
  const advance = (ms: number): void => {
    now += ms;
    for (const [h, t] of [...pending]) {
      if (t.at <= now) {
        pending.delete(h);
        t.run();
      }
    }
  };
  return { q, advance, pendingCount: () => pending.size };
}

describe("toast queue: pause while hovered or focused", () => {
  it("pause stops the countdown and resume continues with the time that was left", () => {
    const { q, advance } = timedQueue();
    q.info("a"); // 4000 ms
    advance(3000);
    q.pause();
    advance(60_000);
    expect(q.get()).toHaveLength(1);
    q.resume();
    advance(999);
    expect(q.get()).toHaveLength(1);
    advance(1);
    expect(q.get()).toHaveLength(0);
  });
  it("a toast added while paused starts its countdown only on resume", () => {
    const { q, advance, pendingCount } = timedQueue();
    q.pause();
    q.success("late");
    expect(pendingCount()).toBe(0);
    q.resume();
    advance(TOAST_DURATIONS_MS.success);
    expect(q.get()).toHaveLength(0);
  });
  it("pause and resume are idempotent", () => {
    const { q, advance } = timedQueue();
    q.info("a");
    q.pause();
    q.pause();
    q.resume();
    q.resume();
    advance(TOAST_DURATIONS_MS.info);
    expect(q.get()).toHaveLength(0);
  });
});

describe("toast queue: at most maxVisible show, the rest wait", () => {
  it("defaults to 3; extras wait, keep order, and only count down once visible", () => {
    const { q, advance } = timedQueue();
    expect(q.maxVisible).toBe(3);
    for (const t of ["1", "2", "3", "4"]) q.info(t);
    expect(visibleToasts(q.get(), q.maxVisible).map((t) => t.title)).toEqual(["1", "2", "3"]);
    advance(TOAST_DURATIONS_MS.info);
    // 1-3 timed out; 4 became visible only now and still has its full time.
    expect(q.get().map((t) => t.title)).toEqual(["4"]);
    advance(TOAST_DURATIONS_MS.info - 1);
    expect(q.get()).toHaveLength(1);
    advance(1);
    expect(q.get()).toHaveLength(0);
  });
  it("a sticky prompt waiting behind visible toasts is not lost", () => {
    const { q, advance } = timedQueue(1);
    q.info("busy");
    q.prompt({ title: "approve?", buttons: [] });
    advance(TOAST_DURATIONS_MS.info);
    expect(visibleToasts(q.get(), q.maxVisible).map((t) => t.title)).toEqual(["approve?"]);
  });
});

describe("toast queue: sticky toasts and errors skip the wait", () => {
  it("a sticky prompt shows at once past a full set of timed toasts and does not use a slot", () => {
    const { q } = timedQueue(3);
    for (const t of ["1", "2", "3", "4"]) q.info(t);
    q.prompt({ title: "approve?", buttons: [] });
    expect(visibleToasts(q.get(), q.maxVisible).map((t) => t.title)).toEqual(["1", "2", "3", "approve?"]);
  });
  it("an error shows at once even when the timed slots are full", () => {
    const { q } = timedQueue(1);
    q.info("a");
    q.info("b");
    q.error("boom");
    expect(visibleToasts(q.get(), q.maxVisible).map((t) => t.title)).toEqual(["a", "boom"]);
  });
  it("an error counts down from the moment it shows", () => {
    const { q, advance } = timedQueue(1);
    q.info("a");
    q.error("boom");
    advance(TOAST_DURATIONS_MS.error);
    expect(q.get().map((t) => t.title)).toEqual([]);
  });
});

describe("pause gate", () => {
  it("pauses while hovered or focused and resumes only when neither holds", () => {
    const calls: string[] = [];
    const gate = createPauseGate({ pause: () => calls.push("pause"), resume: () => calls.push("resume") });
    gate.set("hover", true);
    gate.set("focus", true);
    gate.set("hover", false);
    expect(calls).toEqual(["pause"]);
    gate.set("focus", false);
    expect(calls).toEqual(["pause", "resume"]);
  });
});

describe("tipOpenDelay", () => {
  it("waits the full delay cold, opens at once when warm or when another tip is open", () => {
    expect(tipOpenDelay(10_000, 0, false)).toBe(TIP_SHOW_DELAY_MS);
    expect(tipOpenDelay(10_000, 9_800, false)).toBe(0);
    expect(tipOpenDelay(10_000, 0, true)).toBe(0);
  });
});
