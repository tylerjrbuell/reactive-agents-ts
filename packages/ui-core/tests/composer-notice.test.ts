import { describe, expect, it } from "bun:test";
import { COMPOSER_NOTICE_TTL_MS, createComposerNotice } from "../src/index.js";

function timed() {
  let now = 0;
  let next = 0;
  let n = 0;
  const pending = new Map<number, { at: number; run: () => void }>();
  const notice = createComposerNotice({
    setTimer: (run, ms) => {
      pending.set((next += 1), { at: now + ms, run });
      return next;
    },
    clearTimer: (h) => void pending.delete(h as number),
    newId: () => `n${(n += 1)}`,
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
  return { notice, advance };
}

describe("composer notice: one slim message tied to the composer", () => {
  it("starts empty, shows a message with an id and clears itself after its time", () => {
    const { notice, advance } = timed();
    expect(notice.get()).toBeNull();
    const id = notice.show({ message: "Prompt saved" });
    expect(notice.get()).toMatchObject({ id, message: "Prompt saved" });
    advance(COMPOSER_NOTICE_TTL_MS - 1);
    expect(notice.get()).not.toBeNull();
    advance(1);
    expect(notice.get()).toBeNull();
  });

  it("the newest notice replaces the older one and restarts the clock", () => {
    const { notice, advance } = timed();
    notice.show({ message: "a" });
    advance(COMPOSER_NOTICE_TTL_MS - 10);
    notice.show({ message: "b" });
    advance(20);
    expect(notice.get()?.message).toBe("b");
    advance(COMPOSER_NOTICE_TTL_MS);
    expect(notice.get()).toBeNull();
  });

  it("dismiss clears it; dismissing a stale id leaves the newer notice", () => {
    const { notice } = timed();
    const old = notice.show({ message: "a" });
    notice.show({ message: "b" });
    notice.dismiss(old);
    expect(notice.get()?.message).toBe("b");
    notice.dismiss();
    expect(notice.get()).toBeNull();
  });

  it("runAction runs the action once, then dismisses unless the action raised a replacement", () => {
    const { notice } = timed();
    const calls: string[] = [];
    const id = notice.show({ message: "Draft replaced", action: { label: "Restore", onClick: () => void calls.push("restore") } });
    notice.runAction(id);
    expect(calls).toEqual(["restore"]);
    expect(notice.get()).toBeNull();

    const id2 = notice.show({
      message: "Draft replaced",
      action: { label: "Restore", onClick: () => void notice.show({ message: "Swapped" }) },
    });
    notice.runAction(id2);
    expect(notice.get()?.message).toBe("Swapped");
  });

  it("ttlMs 0 keeps the notice until dismissed; subscribers see every change", () => {
    const { notice, advance } = timed();
    const seen: (string | null)[] = [];
    const off = notice.subscribe((n) => seen.push(n?.message ?? null));
    notice.show({ message: "stay", ttlMs: 0 });
    advance(60_000);
    expect(notice.get()?.message).toBe("stay");
    notice.dismiss();
    off();
    notice.show({ message: "unheard" });
    expect(seen).toEqual([null, "stay", null]);
  });
});
