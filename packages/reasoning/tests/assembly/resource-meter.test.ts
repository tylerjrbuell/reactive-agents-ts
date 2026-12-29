// Run: bun run repo test packages/reasoning/tests/assembly/resource-meter.test.ts
//
// GH #329 — the opt-in resource meter (harness switch `resourceMeter`): one
// line of at most 25 tokens (shared estimator) naming what the run has left,
// placed by volatileTailStage as the last line of the harness-status tail.
// These cells pin the pure reading/render/cap module and the tail placement;
// the kernel wiring is pinned in tests/kernel/seam-resource-meter.test.ts.
import { describe, expect, it } from "bun:test";
import type { ResourceMeterReading } from "@reactive-agents/core";
import {
  RESOURCE_METER_TOKEN_CAP,
  capResourceMeterText,
  readResourceMeter,
  renderResourceMeter,
  type ResourceMeterState,
} from "../../src/assembly/resource-meter.js";
import { textTokens, threadTokens } from "../../src/assembly/result-headroom.js";
import { project, type AssemblyInput } from "../../src/assembly/project.js";
import { EventLog } from "../../src/assembly/event-log.js";
import { ResultStore } from "../../src/assembly/result-store.js";
import { resolveCapability } from "../../src/assembly/capability.js";
import { HARNESS_STATUS_LABEL } from "../../src/kernel/state/guidance-channel.js";

const EMPTY_REQUEST = { systemPrompt: "", messages: [], tools: [] } as const;
const state = (over: Partial<ResourceMeterState> = {}, meta: ResourceMeterState["meta"] = {}): ResourceMeterState => ({
  iteration: 0,
  tokens: 0,
  ...over,
  meta,
});

describe("renderResourceMeter / capResourceMeterText", () => {
  it("renders every field in one compact line", () => {
    const line = renderResourceMeter({ contextPct: 42, iterationsLeft: 3, maxIterations: 10, tokensLeft: 12_400, msLeft: 40_500, cache: "hit" });
    expect(line).toBe("Meter: ctx 42%, 3/10 iters left, 12k tok left, 40s left, cache hit");
    expect(textTokens(line!)).toBeLessThanOrEqual(RESOURCE_METER_TOKEN_CAP);
  });

  it("worst case: every field with huge numbers stays within 25 tokens", () => {
    const huge: ResourceMeterReading = {
      contextPct: 100,
      iterationsLeft: Number.MAX_SAFE_INTEGER,
      maxIterations: Number.MAX_SAFE_INTEGER,
      tokensLeft: 987_654_321_987,
      msLeft: Number.MAX_SAFE_INTEGER,
      cache: "miss",
    };
    const line = renderResourceMeter(huge)!;
    expect(textTokens(line)).toBeLessThanOrEqual(RESOURCE_METER_TOKEN_CAP);
    // Rendered whole, not cut by the cap.
    expect(capResourceMeterText(line)).toBe(line);
    expect(line).toContain("cache miss");
  });

  it("leaves unknown fields out and renders null for an empty reading", () => {
    expect(renderResourceMeter({ iterationsLeft: 2, maxIterations: 8 })).toBe("Meter: 2/8 iters left");
    expect(renderResourceMeter({ contextPct: 7 })).toBe("Meter: ctx 7%");
    expect(renderResourceMeter({})).toBeNull();
  });

  it("compacts counts and durations", () => {
    expect(renderResourceMeter({ tokensLeft: 999 })).toBe("Meter: 999 tok left");
    expect(renderResourceMeter({ tokensLeft: 1_000 })).toBe("Meter: 1k tok left");
    expect(renderResourceMeter({ tokensLeft: 3_400_000 })).toBe("Meter: 3M tok left");
    expect(renderResourceMeter({ msLeft: 119_999 })).toBe("Meter: 119s left");
    expect(renderResourceMeter({ msLeft: 125_000 })).toBe("Meter: 2m left");
    expect(renderResourceMeter({ msLeft: 3 * 3_600_000 })).toBe("Meter: 3h left");
    expect(renderResourceMeter({ msLeft: 5 * 86_400_000 })).toBe("Meter: 5d left");
    expect(renderResourceMeter({ msLeft: 0 })).toBe("Meter: 0s left");
  });

  it("truncates hook text over the cap to at most 25 tokens, a prefix of the text", () => {
    const long = "Budget report: ".concat("plenty of context remains for this task and more words follow ".repeat(10));
    expect(textTokens(long)).toBeGreaterThan(RESOURCE_METER_TOKEN_CAP);
    const capped = capResourceMeterText(long);
    expect(textTokens(capped)).toBeLessThanOrEqual(RESOURCE_METER_TOKEN_CAP);
    expect(capped.length).toBeGreaterThan(0);
    expect(long.startsWith(capped)).toBe(true);
    // Code-dense text (fewer chars per token) is cut shorter, still within the cap.
    const dense = "{\"a\":[1,2,3],\"b\":{\"c\":(4)}};".repeat(20);
    expect(textTokens(capResourceMeterText(dense))).toBeLessThanOrEqual(RESOURCE_METER_TOKEN_CAP);
  });

  it("text that fits is only trimmed", () => {
    expect(capResourceMeterText("  ctx 5%  ")).toBe("ctx 5%");
  });
});

describe("readResourceMeter", () => {
  it("counts this iteration: the first call reads the full budget, the last reads 1", () => {
    const first = readResourceMeter(state({}, { maxIterations: 10 }), { request: EMPTY_REQUEST, window: 1000 });
    expect(first.iterationsLeft).toBe(10);
    expect(first.maxIterations).toBe(10);
    const last = readResourceMeter(state({ iteration: 9, llmCalls: 9 }, { maxIterations: 10 }), { request: EMPTY_REQUEST, window: 1000 });
    expect(last.iterationsLeft).toBe(1);
  });

  it("boundary: 0 iterations left, never negative", () => {
    const at = readResourceMeter(state({ iteration: 10 }, { maxIterations: 10 }), { request: EMPTY_REQUEST, window: 1000 });
    expect(at.iterationsLeft).toBe(0);
    const past = readResourceMeter(state({ iteration: 4, llmCalls: 13 }, { maxIterations: 10 }), { request: EMPTY_REQUEST, window: 1000 });
    expect(past.iterationsLeft).toBe(0);
  });

  it("a refunded bookkeeping round (meta.maxIterations raised by 1, as the refund writes it) leaves iterationsLeft unchanged", () => {
    const before = readResourceMeter(state({ iteration: 3, llmCalls: 3 }, { maxIterations: 10 }), { request: EMPTY_REQUEST, window: 1000 });
    const after = readResourceMeter(state({ iteration: 4, llmCalls: 4 }, { maxIterations: 11 }), { request: EMPTY_REQUEST, window: 1000 });
    expect(after.iterationsLeft).toBe(before.iterationsLeft);
  });

  it("reads the RUN's iteration budget on a multi-pass run, not the pass's", () => {
    const r = readResourceMeter(
      state({ iteration: 2, llmCalls: 2 }, { maxIterations: 4, runMaxIterations: 20, runIterationsLeft: 9 }),
      { request: EMPTY_REQUEST, window: 1000 },
    );
    expect(r.maxIterations).toBe(20);
    expect(r.iterationsLeft).toBe(7);
  });

  it("contextPct is the projected request over the window, clamped to 0..100", () => {
    const request = { systemPrompt: "x".repeat(400), messages: [{ role: "user", content: "y".repeat(400) }], tools: [] };
    const big = readResourceMeter(state(), { request, window: 10 });
    expect(big.contextPct).toBe(100);
    const small = readResourceMeter(state(), { request, window: 1_000_000 });
    expect(small.contextPct).toBe(0);
    const mid = readResourceMeter(state(), { request, window: 1_000, schemaTokens: 300 });
    // The one estimator the assembly uses (result-headroom.ts), system + thread + tools.
    const expected = Math.round(((textTokens(request.systemPrompt) + threadTokens(request.messages) + 300) * 100) / 1_000);
    expect(mid.contextPct).toBe(expected);
    expect(mid.contextPct).toBeGreaterThan(30);
  });

  it("schemaTokens counts toward contextPct; without it the request's tools are estimated", () => {
    const tools = [{ name: "t", description: "d".repeat(800) }];
    const withEstimate = readResourceMeter(state(), { request: { systemPrompt: "", messages: [], tools }, window: 1_000 });
    expect(withEstimate.contextPct).toBeGreaterThan(0);
    const withSchema = readResourceMeter(state(), { request: EMPTY_REQUEST, window: 1_000, schemaTokens: 500 });
    expect(withSchema.contextPct).toBe(50);
  });

  it("no window: contextPct absent", () => {
    expect("contextPct" in readResourceMeter(state(), { request: EMPTY_REQUEST, window: 0 })).toBe(false);
  });

  it("tokensLeft: run limit minus run meter tokens, floored at 0; absent without a token limit", () => {
    const meter = { tokens: 7_000, cost: 0 };
    const r = readResourceMeter(state({ tokens: 100 }, { runBudgetLimits: { tokenLimit: 10_000 }, budgetLimits: { tokenLimit: 2_000 }, runBudgetMeter: meter }), { request: EMPTY_REQUEST, window: 1000 });
    expect(r.tokensLeft).toBe(3_000);
    const over = readResourceMeter(state({}, { budgetLimits: { tokenLimit: 5_000 }, runBudgetMeter: meter }), { request: EMPTY_REQUEST, window: 1000 });
    expect(over.tokensLeft).toBe(0);
    // No run meter: the pass's own tokens.
    const noMeter = readResourceMeter(state({ tokens: 1_500 }, { budgetLimits: { tokenLimit: 5_000 } }), { request: EMPTY_REQUEST, window: 1000 });
    expect(noMeter.tokensLeft).toBe(3_500);
    expect("tokensLeft" in readResourceMeter(state({}, { runBudgetMeter: meter }), { request: EMPTY_REQUEST, window: 1000 })).toBe(false);
  });

  it("msLeft: meter start + time limit - now, floored at 0; absent without both", () => {
    const meter = { tokens: 0, cost: 0, startedAtMs: 1_000, timeoutMs: 60_000 };
    expect(readResourceMeter(state({}, { runBudgetMeter: meter }), { request: EMPTY_REQUEST, window: 1000 }, 21_000).msLeft).toBe(40_000);
    expect(readResourceMeter(state({}, { runBudgetMeter: meter }), { request: EMPTY_REQUEST, window: 1000 }, 99_000).msLeft).toBe(0);
    const noLimit = readResourceMeter(state({}, { runBudgetMeter: { tokens: 0, cost: 0 } }), { request: EMPTY_REQUEST, window: 1000 }, 5);
    expect("msLeft" in noLimit).toBe(false);
  });

  it("cache: hit when the last reported read > 0, miss at 0, absent when never reported", () => {
    const read = (lastCacheReadTokens?: number) =>
      readResourceMeter(
        state({}, { runBudgetMeter: { tokens: 0, cost: 0, ...(lastCacheReadTokens !== undefined ? { lastCacheReadTokens } : {}) } }),
        { request: EMPTY_REQUEST, window: 1000 },
      );
    expect(read(1200).cache).toBe("hit");
    expect(read(0).cache).toBe("miss");
    expect("cache" in read()).toBe(false);
  });
});

describe("volatileTailStage places the meter line", () => {
  const capability = resolveCapability({ window: 200_000, outputBudget: 4096, dialect: "native-fc", tier: "frontier" });
  const input = (over: Partial<AssemblyInput> = {}): AssemblyInput => ({
    log: new EventLog()
      .append({ kind: "goal", text: "Count the lines in ./input.txt." })
      .append({ kind: "goal_state", remaining: ["read the file", "write the count"] }),
    capability,
    store: new ResultStore(),
    persona: { system: "You are a careful assistant." },
    tools: { schemas: [{ name: "file-read", description: "Read a file", parameters: [] }] },
    ...over,
  });
  const lastText = (input: AssemblyInput): string => {
    const last = project(input).request.messages.at(-1)!;
    return typeof last.content === "string" ? last.content : JSON.stringify(last.content);
  };
  const METER = "Meter: ctx 3%, 9/10 iters left";

  it("no meter input: the request is byte-identical to an input without the field", () => {
    const plain = project(input());
    const withUndefined = project({ ...input(), resourceMeter: undefined });
    const withEmpty = project({ ...input(), resourceMeter: "" });
    expect(JSON.stringify(withUndefined.request)).toBe(JSON.stringify(plain.request));
    expect(JSON.stringify(withEmpty.request)).toBe(JSON.stringify(plain.request));
    expect(JSON.stringify(withEmpty.trace.stages)).toBe(JSON.stringify(plain.trace.stages));
  });

  it("the meter is the last line of the one harness-status block, after Remaining steps", () => {
    const text = lastText(input({ resourceMeter: METER }));
    expect(text.endsWith(`Remaining steps: read the file, write the count\n${METER}`)).toBe(true);
    expect(text.split(HARNESS_STATUS_LABEL).length - 1).toBe(1);
  });

  it("a meter alone (no frame, no plan) still renders as a labelled tail", () => {
    const bare: AssemblyInput = { ...input(), log: new EventLog().append({ kind: "goal", text: "Say hi." }), resourceMeter: METER };
    const plain = project({ ...bare, resourceMeter: undefined });
    const metered = project(bare);
    expect(metered.request.messages.length).toBe(plain.request.messages.length);
    // The goal line (G7) opens the tail; the meter is its last line.
    expect(lastText(bare)).toBe(`${HARNESS_STATUS_LABEL}\nGoal: Say hi.\n${METER}`);
  });

  it("never touches the system prompt (cache prefix) and is recorded inside the standing-frame part", () => {
    const plain = project(input());
    const metered = project(input({ resourceMeter: METER }));
    expect(metered.request.systemPrompt).toBe(plain.request.systemPrompt);
    expect(metered.request.systemPrompt.includes("Meter:")).toBe(false);
    const parts = (metered.trace.contextParts ?? []).filter((p) => p.section === "standing-frame");
    expect(parts.length).toBe(1);
    expect(parts[0]!.text.endsWith(METER)).toBe(true);
  });
});
