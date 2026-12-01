import { describe, expect, test } from "bun:test";
import { eventDedupeKey } from "./event-key.js";

const msg = (payload: Record<string, unknown>, ts = 1, type = "X") => ({ ts, type, payload });

describe("eventDedupeKey", () => {
  test("identical events share a key (replay vs live dedupe)", () => {
    expect(eventDedupeKey(msg({ a: 1, b: "x" }))).toBe(eventDedupeKey(msg({ a: 1, b: "x" })));
  });
  test("any difference in ts, type or payload changes the key", () => {
    const base = eventDedupeKey(msg({ a: 1 }));
    expect(eventDedupeKey(msg({ a: 2 }))).not.toBe(base);
    expect(eventDedupeKey(msg({ a: 1 }, 2))).not.toBe(base);
    expect(eventDedupeKey(msg({ a: 1 }, 1, "Y"))).not.toBe(base);
  });
  test("the key stays small however large the payload is (bounded client memory)", () => {
    expect(eventDedupeKey(msg({ big: "x".repeat(500_000) })).length).toBeLessThan(64);
  });
  test("large payloads that differ by one character still differ", () => {
    const a = "x".repeat(100_000);
    expect(eventDedupeKey(msg({ big: `${a}a` }))).not.toBe(eventDedupeKey(msg({ big: `${a}b` })));
  });
});
