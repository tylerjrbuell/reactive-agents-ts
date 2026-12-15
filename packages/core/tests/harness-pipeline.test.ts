// Run: bun test packages/core/tests/harness-pipeline.test.ts
//
// Zero test coverage existed for HarnessPipeline before this file — the
// entire `.compose(h => ...)` public API (the framework's "no black-box
// agents" escape hatch) had never been directly tested. Added alongside the
// `prompt.guidance` tag (2026-08-16): a live-QA audit found that 8 of 9
// harness-authored "Guidance:" text channels (required-tools reminders,
// oracle/ICS nudges, error-recovery, the finish-nudge, etc.) had NO
// override point at all, contradicting the framework's own design goal.
import { describe, expect, it } from "bun:test";
import { HarnessPipeline, RegistrationHarness, ALL_TAGS } from "../src/services/harness-pipeline.js";
import type { BaseCtx, MeterCtx, ResourceMeterReading } from "../src/services/harness-types.js";

const baseCtx: BaseCtx = {
  iteration: 0,
  phase: "think",
  state: {
    taskId: "t1",
    strategy: "reactive",
    kernelType: "react",
    steps: [],
    toolsUsed: new Set<string>(),
    iteration: 0,
    tokens: 0,
    status: "thinking",
    output: null,
    error: null,
    meta: {},
  },
  strategy: "reactive",
};

describe("HarnessPipeline — tag catalog", () => {
  it("includes prompt.guidance", () => {
    expect(ALL_TAGS).toContain("prompt.guidance");
  });
});

describe("HarnessPipeline — transform()", () => {
  it("pass-through: returns defaultValue unchanged when no transform is registered", async () => {
    const pipeline = new HarnessPipeline([]);
    const result = await pipeline.transform("prompt.guidance", "default guidance", baseCtx);
    expect(result).toBe("default guidance");
  });

  it("pass-through: a null default (no guidance active) survives with no transforms registered", async () => {
    const pipeline = new HarnessPipeline([]);
    const result = await pipeline.transform("prompt.guidance", null, baseCtx);
    expect(result).toBeNull();
  });

  it("replaces the value when a transform returns a concrete value", async () => {
    const h = new RegistrationHarness();
    h.on("prompt.guidance", () => "custom guidance text");
    const pipeline = new HarnessPipeline(h._collected);

    const result = await pipeline.transform("prompt.guidance", "default guidance", baseCtx);
    expect(result).toBe("custom guidance text");
  });

  it("suppresses the value when a transform returns null", async () => {
    const h = new RegistrationHarness();
    h.on("prompt.guidance", () => null);
    const pipeline = new HarnessPipeline(h._collected);

    const result = await pipeline.transform("prompt.guidance", "default guidance", baseCtx);
    expect(result).toBeNull();
  });

  it("passes the default through unchanged when a transform returns undefined", async () => {
    const h = new RegistrationHarness();
    h.on("prompt.guidance", () => undefined);
    const pipeline = new HarnessPipeline(h._collected);

    const result = await pipeline.transform("prompt.guidance", "default guidance", baseCtx);
    expect(result).toBe("default guidance");
  });

  it("chains multiple transforms in registration order, most-specific-last semantics", async () => {
    const h = new RegistrationHarness();
    h.on("prompt.*", (v) => `${v ?? ""} [wildcard]`);
    h.on("prompt.guidance", (v) => `${v ?? ""} [exact]`);
    const pipeline = new HarnessPipeline(h._collected);

    const result = await pipeline.transform("prompt.guidance", "base", baseCtx);
    // Wildcard registered first but exact-tag runs LAST (most-specific wins),
    // so its output is what the final string ends with.
    expect(result).toBe("base [wildcard] [exact]");
  });

  it("a wildcard pattern does not affect an unrelated tag", async () => {
    const h = new RegistrationHarness();
    h.on("nudge.*", () => "should not apply");
    const pipeline = new HarnessPipeline(h._collected);

    const result = await pipeline.transform("prompt.guidance", "untouched", baseCtx);
    expect(result).toBe("untouched");
  });

  it("gives the caller the receiving context (iteration, phase, strategy)", async () => {
    let seenCtx: BaseCtx | undefined;
    const h = new RegistrationHarness();
    h.on("prompt.guidance", (_v, ctx) => {
      seenCtx = ctx;
      return undefined;
    });
    const pipeline = new HarnessPipeline(h._collected);

    await pipeline.transform("prompt.guidance", "x", { ...baseCtx, iteration: 3, strategy: "plan-execute" });
    expect(seenCtx?.iteration).toBe(3);
    expect(seenCtx?.strategy).toBe("plan-execute");
  });
});

// `prompt.meter` tag (GH #329): the opt-in resource meter line in the message
// tail. Same override contract as `prompt.guidance`, plus `ctx.reading`.
describe("HarnessPipeline — prompt.meter", () => {
  const reading: ResourceMeterReading = {
    contextPct: 42,
    iterationsLeft: 7,
    maxIterations: 10,
    tokensLeft: 12_000,
    msLeft: 30_000,
    cache: "hit",
  };
  const meterCtx: MeterCtx = { ...baseCtx, reading };
  const defaultMeter = "ctx 42% | iter 7/10 | tok 12k | 30s | cache hit";

  it("is in the tag catalog", () => {
    expect(ALL_TAGS).toContain("prompt.meter");
  });

  it("pass-through: returns the default text when no transform is registered", async () => {
    const pipeline = new HarnessPipeline([]);
    expect(await pipeline.transform("prompt.meter", defaultMeter, meterCtx)).toBe(defaultMeter);
  });

  it("replaces the text when a transform returns a string", async () => {
    const h = new RegistrationHarness();
    h.on("prompt.meter", () => "ctx 42%");
    const pipeline = new HarnessPipeline(h._collected);
    expect(await pipeline.transform("prompt.meter", defaultMeter, meterCtx)).toBe("ctx 42%");
  });

  it("suppresses the text when a transform returns null", async () => {
    const h = new RegistrationHarness();
    h.on("prompt.meter", () => null);
    const pipeline = new HarnessPipeline(h._collected);
    expect(await pipeline.transform("prompt.meter", defaultMeter, meterCtx)).toBeNull();
  });

  it("keeps the default when a transform returns undefined", async () => {
    const h = new RegistrationHarness();
    h.on("prompt.meter", () => undefined);
    const pipeline = new HarnessPipeline(h._collected);
    expect(await pipeline.transform("prompt.meter", defaultMeter, meterCtx)).toBe(defaultMeter);
  });

  it("gives the transform the reading in ctx (typed as MeterCtx)", async () => {
    let seenCtx: MeterCtx | undefined;
    const h = new RegistrationHarness();
    h.on("prompt.meter", (_v, ctx) => {
      seenCtx = ctx;
      return `ctx ${ctx.reading.contextPct ?? "?"}%`;
    });
    const pipeline = new HarnessPipeline(h._collected);

    const result = await pipeline.transform("prompt.meter", defaultMeter, meterCtx);
    expect(result).toBe("ctx 42%");
    expect(seenCtx?.reading).toEqual(reading);
    expect(seenCtx?.iteration).toBe(0);
  });

  it("accepts a reading with unknown fields absent", async () => {
    let seenReading: ResourceMeterReading | undefined;
    const h = new RegistrationHarness();
    h.on("prompt.meter", (_v, ctx) => {
      seenReading = ctx.reading;
      return undefined;
    });
    const pipeline = new HarnessPipeline(h._collected);

    await pipeline.transform("prompt.meter", "ctx 5%", { ...baseCtx, reading: { contextPct: 5 } });
    expect(seenReading).toEqual({ contextPct: 5 });
    expect(seenReading?.tokensLeft).toBeUndefined();
  });

  it("a prompt.* wildcard transform also runs on prompt.meter", async () => {
    const h = new RegistrationHarness();
    h.on("prompt.*", (v) => `${v ?? ""} [wildcard]`);
    const pipeline = new HarnessPipeline(h._collected);
    expect(await pipeline.transform("prompt.meter", "m", meterCtx)).toBe("m [wildcard]");
  });
});
