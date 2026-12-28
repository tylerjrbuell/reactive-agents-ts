/**
 * repetitionGuard allows distinct arguments without blocking on tool-name counts,
 * while resolveHarnessConfig clamps repetitionBackstop config values.
 */
import { describe, it, expect } from "bun:test";
import type { ToolCallSpec } from "@reactive-agents/tools";
import { repetitionGuard } from "../../../../src/kernel/capabilities/act/guard.js";
import { makeStep } from "../../../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../../../src/kernel/utils/observation-helpers.js";
import { initialKernelState, type KernelState, type KernelInput } from "../../../../src/kernel/state/kernel-state.js";
import type { ReasoningStep } from "../../../../src/types/index.js";
import { withEvidence } from "../../tool-evidence-fixture.js";
import { resolveHarnessConfig, repetitionBackstopCalls } from "../../../../src/harness-config.js";

const METRICS = "umami/get_website_metrics";

let seq = 0;
function call(name: string, args: Record<string, unknown>): ToolCallSpec {
  seq += 1;
  return { id: `c${seq}`, name, arguments: args };
}

function ran(tc: ToolCallSpec, result: string, opts: { success?: boolean; storedKey?: string } = {}): ReasoningStep[] {
  const success = opts.success ?? true;
  return [
    makeStep("action", `${tc.name}(${JSON.stringify(tc.arguments)})`, { toolCall: tc }),
    makeStep("observation", result, {
      toolCallId: tc.id,
      ...(opts.storedKey !== undefined ? { storedKey: opts.storedKey } : {}),
      observationResult: makeObservationResult(tc.name, success, result),
    }),
  ];
}

function stateOf(steps: ReasoningStep[], meta: Record<string, unknown> = {}): KernelState {
  const base = initialKernelState({ maxIterations: 20, strategy: "react-kernel", kernelType: "react", taskId: "yield" });
  return withEvidence({ ...base, steps, meta: { ...base.meta, ...meta } } as KernelState);
}

const input = { requiredToolQuantities: {}, nextMovesPlanning: { maxBatchSize: 4 } } as KernelInput;
const metricTypes = ["url", "referrer", "country", "browser", "os", "device", "event", "language"];

describe("repetitionGuard — distinct arguments are never blocked", () => {
  it("lets 8 get_* metrics queries with distinct args all pass", () => {
    const steps: ReasoningStep[] = [];
    for (const type of metricTypes) {
      const tc = call(METRICS, { websiteId: "w1", type, startAt: "2026-10-01" });
      expect(repetitionGuard(tc, stateOf(steps), input)).toEqual({ pass: true });
      steps.push(...ran(tc, JSON.stringify([{ x: `${type}-top`, y: type.length * 7 }])));
    }
  });

  it("lets a read-only tool with the same url target but different query args pass", () => {
    const steps: ReasoningStep[] = [];
    for (const section of ["intro", "pricing", "faq", "team", "careers", "blog"]) {
      const tc = call("page-get", { url: "https://example.com", section });
      expect(repetitionGuard(tc, stateOf(steps), input)).toEqual({ pass: true });
      steps.push(...ran(tc, `section ${section}: body of ${section}`));
    }
  });

  it("lets varied web-search queries pass without artificial backstop blocking", () => {
    const steps: ReasoningStep[] = ["axum", "actix", "rocket", "warp", "poem"]
      .flatMap((query) => ran(call("web-search", { query }), `1. ${query} docs - https://${query}.rs`));
    expect(repetitionGuard(call("web-search", { query: "salvo" }), stateOf(steps), input)).toEqual({ pass: true });
  });
});

describe("resolveHarnessConfig — repetitionBackstop clamping", () => {
  it("absent when unset or when every field is invalid", () => {
    expect("repetitionBackstop" in resolveHarnessConfig()).toBe(false);
    expect("repetitionBackstop" in resolveHarnessConfig({ repetitionBackstop: {} })).toBe(false);
    expect("repetitionBackstop" in resolveHarnessConfig({ repetitionBackstop: { iterationFraction: Number.NaN, maxCalls: Number.POSITIVE_INFINITY } })).toBe(false);
  });

  it("clamps iterationFraction to 0..1 and floors maxCalls to a whole number >= 0", () => {
    expect(resolveHarnessConfig({ repetitionBackstop: { iterationFraction: 1.5 } }).repetitionBackstop).toEqual({ iterationFraction: 1 });
    expect(resolveHarnessConfig({ repetitionBackstop: { iterationFraction: -0.2 } }).repetitionBackstop).toEqual({ iterationFraction: 0 });
    expect(resolveHarnessConfig({ repetitionBackstop: { maxCalls: 6.9 } }).repetitionBackstop).toEqual({ maxCalls: 6 });
    expect(resolveHarnessConfig({ repetitionBackstop: { maxCalls: -3 } }).repetitionBackstop).toEqual({ maxCalls: 0 });
  });

  it("repetitionBackstopCalls: default ceil(maxIterations * 0.75); maxCalls wins over the fraction", () => {
    expect(repetitionBackstopCalls(undefined, 10)).toBe(8);
    expect(repetitionBackstopCalls(resolveHarnessConfig(), 8)).toBe(6);
    expect(repetitionBackstopCalls(resolveHarnessConfig({ repetitionBackstop: { iterationFraction: 0.5 } }), 10)).toBe(5);
    expect(repetitionBackstopCalls(resolveHarnessConfig({ repetitionBackstop: { iterationFraction: 0.5, maxCalls: 12 } }), 10)).toBe(12);
  });
});
