/**
 * Pins the bus -> public-stream projection of `ContextPressure`
 * (engine/context-pressure-stream.ts, wired in engine/execute-stream.ts, density "full").
 */
import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { toContextPressureStreamEvent } from "../src/engine/context-pressure-stream.js";

const bus = {
  _tag: "ContextPressure",
  taskId: "t1",
  tokensUsed: 1000,
  tokensAvailable: 3000,
  utilizationPct: 25,
  level: "low",
};

describe("toContextPressureStreamEvent", () => {
  test("matching taskId projects the gauge fields", () => {
    expect(toContextPressureStreamEvent(bus, "t1")).toEqual({
      _tag: "ContextPressure",
      tokensUsed: 1000,
      tokensAvailable: 3000,
      utilizationPct: 25,
      level: "low",
    });
  });
  test("carries iteration when present", () => {
    expect(toContextPressureStreamEvent({ ...bus, iteration: 2 }, "t1")).toMatchObject({ iteration: 2 });
  });
  test("forwards a known windowSource and drops an unknown one", () => {
    expect(toContextPressureStreamEvent({ ...bus, windowSource: "estimated" }, "t1")).toMatchObject({
      windowSource: "estimated",
    });
    expect(toContextPressureStreamEvent({ ...bus, windowSource: "declared" }, "t1")).toMatchObject({
      windowSource: "declared",
    });
    const unknown = toContextPressureStreamEvent({ ...bus, windowSource: "inferred" }, "t1");
    expect(unknown).toBeDefined();
    expect(unknown).not.toHaveProperty("windowSource");
    expect(toContextPressureStreamEvent({ ...bus, windowSource: "toString" }, "t1")).not.toHaveProperty("windowSource");
  });
  test("other taskId or malformed payload yields nothing", () => {
    expect(toContextPressureStreamEvent(bus, "t2")).toBeUndefined();
    expect(toContextPressureStreamEvent({ ...bus, level: "bogus" }, "t1")).toBeUndefined();
    expect(toContextPressureStreamEvent({ ...bus, tokensUsed: "x" }, "t1")).toBeUndefined();
  });
  test("execute-stream subscribes only under density full", () => {
    const src = readFileSync(new URL("../src/engine/execute-stream.ts", import.meta.url), "utf8");
    // subscription sits inside an open `if (eb && density === "full") {` block (no 6-space block close between)
    const at = src.indexOf('yield* subscribe("ContextPressure"');
    expect(at).toBeGreaterThan(-1);
    const before = src.slice(0, at);
    expect(before.lastIndexOf('if (eb && density === "full") {')).toBeGreaterThan(before.lastIndexOf("\n      }\n"));
  });
});
