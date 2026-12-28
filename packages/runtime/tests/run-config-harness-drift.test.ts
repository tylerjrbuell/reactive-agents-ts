/**
 * Drift pin: `run-started.config.mechanisms` records every key of the
 * reasoning package's `ResolvedHarness` (AGENTS.md pitfall 12 — the trace must
 * name every mechanism a run ran with; rax-diagnose reads it).
 *
 * The key list comes from the resolver, not a hand list: the harness config
 * below sets every `HarnessConfig` field (`Required<>` makes a new field a
 * compile error here) and every env-only switch is turned on, so the resolved
 * object carries every key `resolveHarnessConfig` can emit. A key the resolver
 * gains without a matching snapshot entry fails this test.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { resolveHarnessConfig, type HarnessConfig } from "@reactive-agents/reasoning";
import { buildRunConfigSnapshot } from "../src/engine/execute-run-config";
import type { ReactiveAgentsConfig } from "../src/types";
import { makeRuntimeConfig } from "../src/testing/index";

/** Env-only harness switches (no `HarnessConfig` field yet). */
const ENV_ONLY: Readonly<Record<string, string>> = { RA_TODO_WRAPUP: "1" };

const EVERY_FIELD: Required<HarnessConfig> = {
  lazyDisclosure: true,
  toolDiscovery: true,
  toolIndex: true,
  toolIndexMaxEntries: 7,
  disclosureMode: "discover",
  toolSchemaBudget: 3000,
  verboseRules: true,
  recencyBudgetChars: 4000,
  toolResultBudgetChars: 3000,
  auditRationale: true,
  treeOfThoughtExploreBudgetMs: 1234,
  assemblyDebug: true,
  promptDumpPathPrefix: "/tmp/ra-drift-dump",
  numCtxPolicy: "demand",
  actOrAnswer: "proactive",
  inputCoverage: true,
  writeCoverage: true,
  actionGrounding: true,
  verifyCommand: "bun test",
  stableToolList: true,
  compactCallConstraints: true,
  budgetAnswerTurn: true,
  wrapUpReserve: true,
  leanThinking: true,
  computeOffload: true,
  planToolCatalog: true,
  planBudget: true,
  autoTick: false,
  bookkeepingRefund: false,
  planRecon: true,
  parallelToolHint: "always",
  leanFinalTurn: true,
  resourceMeter: true,
  observationMasking: { enabled: true },
  finalTurnThinking: "adaptive",
  fullToolSchemaFill: "adaptive",
  inputPrefetch: true,
  recallFromStart: true,
  llmRecoveryBudget: 3,
  repetitionBackstop: { maxCalls: 12 },
  disabledGuards: ["repetition_guard", "not_a_guard"],
};

const prior: Record<string, string | undefined> = {};
afterEach(() => {
  for (const [k, v] of Object.entries(prior)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("run-started.config harness drift", () => {
  test("every ResolvedHarness key is recorded in mechanisms", () => {
    for (const [k, v] of Object.entries(ENV_ONLY)) {
      prior[k] = process.env[k];
      process.env[k] = v;
    }
    const resolvedKeys = Object.keys(resolveHarnessConfig(EVERY_FIELD));
    // Guard the guard: the env-only switch must have reached the resolver.
    expect(resolvedKeys).toContain("todoWrapUp");

    const config: ReactiveAgentsConfig = makeRuntimeConfig({
      reasoningOptions: { harness: EVERY_FIELD },
    } as Partial<ReactiveAgentsConfig>);
    const snap = buildRunConfigSnapshot({ config, provider: "test", model: "m", lean: false, env: {} });
    const recorded = new Set(Object.keys(snap.mechanisms));
    const missing = resolvedKeys.filter((k) => !recorded.has(k));
    expect(missing).toEqual([]);
    // Known ids are switched off; an id that names no guard is recorded as ignored.
    expect(snap.mechanisms.disabledGuards).toEqual(["repetition_guard"]);
    expect(snap.mechanisms.ignoredGuardIds).toEqual(["not_a_guard"]);
  });

  test("disabledGuards and ignoredGuardIds record [] by default", () => {
    const snap = buildRunConfigSnapshot({ config: makeRuntimeConfig(), provider: "test", model: "m", lean: false, env: {} });
    expect(snap.mechanisms.disabledGuards).toEqual([]);
    expect(snap.mechanisms.ignoredGuardIds).toEqual([]);
  });

  test("finalTurnThinking, inputPrefetch, recallFromStart and adaptive actOrAnswer record their resolved state", () => {
    for (const k of ["RA_FINAL_TURN_THINKING", "RA_INPUT_PREFETCH", "RA_RECALL_FROM_START", "RA_ACT_OR_ANSWER"]) {
      prior[k] = process.env[k];
      delete process.env[k];
    }
    // No config, no env: final-turn thinking and input prefetch are on by
    // default (adaptive gate 2026-12-02); recall-from-start stays opt-in.
    const byDefault = buildRunConfigSnapshot({ config: makeRuntimeConfig(), provider: "test", model: "m", lean: false, env: {} });
    expect(byDefault.mechanisms.finalTurnThinking).toBe("adaptive");
    expect(byDefault.mechanisms.inputPrefetch).toBe(true);
    expect(byDefault.mechanisms.recallFromStart).toBe(false);
    // The env switches turn both off.
    process.env.RA_FINAL_TURN_THINKING = "off";
    process.env.RA_INPUT_PREFETCH = "0";
    const envOff = buildRunConfigSnapshot({ config: makeRuntimeConfig(), provider: "test", model: "m", lean: false, env: {} });
    expect(envOff.mechanisms.finalTurnThinking).toBe("off");
    expect(envOff.mechanisms.inputPrefetch).toBe(false);
    delete process.env.RA_FINAL_TURN_THINKING;
    delete process.env.RA_INPUT_PREFETCH;
    // Explicit config turns both off without env.
    const configOff = buildRunConfigSnapshot({
      config: makeRuntimeConfig({
        reasoningOptions: { harness: { finalTurnThinking: "off", inputPrefetch: false } },
      } as Partial<ReactiveAgentsConfig>),
      provider: "test", model: "m", lean: false, env: {},
    });
    expect(configOff.mechanisms.finalTurnThinking).toBe("off");
    expect(configOff.mechanisms.inputPrefetch).toBe(false);
    const config: ReactiveAgentsConfig = makeRuntimeConfig({
      reasoningOptions: {
        harness: { actOrAnswer: "adaptive", finalTurnThinking: "adaptive", inputPrefetch: true, recallFromStart: true },
      },
    } as Partial<ReactiveAgentsConfig>);
    const on = buildRunConfigSnapshot({ config, provider: "test", model: "m", lean: false, env: {} });
    expect(on.mechanisms.actOrAnswer).toBe("adaptive");
    expect(on.mechanisms.finalTurnThinking).toBe("adaptive");
    expect(on.mechanisms.inputPrefetch).toBe(true);
    expect(on.mechanisms.recallFromStart).toBe(true);
  });

  test("fullToolSchemaFill records false by default and adaptive when configured", () => {
    prior.RA_FULL_TOOL_SCHEMA_FILL = process.env.RA_FULL_TOOL_SCHEMA_FILL;
    delete process.env.RA_FULL_TOOL_SCHEMA_FILL;
    const byDefault = buildRunConfigSnapshot({ config: makeRuntimeConfig(), provider: "test", model: "m", lean: false, env: {} });
    expect(byDefault.mechanisms.fullToolSchemaFill).toBe(false);
    const on = buildRunConfigSnapshot({
      config: makeRuntimeConfig({
        reasoningOptions: { harness: { fullToolSchemaFill: "adaptive" } },
      } as Partial<ReactiveAgentsConfig>),
      provider: "test", model: "m", lean: false, env: {},
    });
    expect(on.mechanisms.fullToolSchemaFill).toBe("adaptive");
  });

  test("todoWrapUp and writeCoverage record their resolved on-state", () => {
    prior.RA_TODO_WRAPUP = process.env.RA_TODO_WRAPUP;
    prior.RA_WRITE_COVERAGE = process.env.RA_WRITE_COVERAGE;
    process.env.RA_TODO_WRAPUP = "1";
    process.env.RA_WRITE_COVERAGE = "1";
    const on = buildRunConfigSnapshot({ config: makeRuntimeConfig(), provider: "test", model: "m", lean: false, env: {} });
    expect(on.mechanisms.todoWrapUp).toBe(true);
    expect(on.mechanisms.writeCoverage).toBe(true);
    delete process.env.RA_TODO_WRAPUP;
    delete process.env.RA_WRITE_COVERAGE;
    const off = buildRunConfigSnapshot({ config: makeRuntimeConfig(), provider: "test", model: "m", lean: false, env: {} });
    expect(off.mechanisms.todoWrapUp).toBe(false);
    expect(off.mechanisms.writeCoverage).toBe(false);
  });

  // The resource meter is opt-in (GH #329): off unless config or env turns it on.
  test("resourceMeter records false by default and true when configured or set by env", () => {
    prior.RA_RESOURCE_METER = process.env.RA_RESOURCE_METER;
    delete process.env.RA_RESOURCE_METER;
    const byDefault = buildRunConfigSnapshot({ config: makeRuntimeConfig(), provider: "test", model: "m", lean: false, env: {} });
    expect(byDefault.mechanisms.resourceMeter).toBe(false);
    const on = buildRunConfigSnapshot({
      config: makeRuntimeConfig({
        reasoningOptions: { harness: { resourceMeter: true } },
      } as Partial<ReactiveAgentsConfig>),
      provider: "test", model: "m", lean: false, env: {},
    });
    expect(on.mechanisms.resourceMeter).toBe(true);
    process.env.RA_RESOURCE_METER = "1";
    const envOn = buildRunConfigSnapshot({ config: makeRuntimeConfig(), provider: "test", model: "m", lean: false, env: {} });
    expect(envOn.mechanisms.resourceMeter).toBe(true);
  });

  test("observationMasking records default batched stride-6 switch, false when disabled, and overrides when configured", () => {
    const byDefault = buildRunConfigSnapshot({ config: makeRuntimeConfig(), provider: "test", model: "m", lean: false, env: {} });
    expect(byDefault.mechanisms.observationMasking).toEqual({
      enabled: true,
      keepRecentToolResults: 4,
      minCharsToMask: 400,
      cadence: "batched",
      batchStride: 6,
    });
    const disabled = buildRunConfigSnapshot({
      config: makeRuntimeConfig({
        reasoningOptions: { harness: { observationMasking: { enabled: false } } },
      } as Partial<ReactiveAgentsConfig>),
      provider: "test", model: "m", lean: false, env: {},
    });
    expect(disabled.mechanisms.observationMasking).toBe(false);
    const on = buildRunConfigSnapshot({
      config: makeRuntimeConfig({
        reasoningOptions: {
          harness: { observationMasking: { enabled: true, keepRecentToolResults: 2, minPromptTokensToMask: 8_000 } },
        },
      } as Partial<ReactiveAgentsConfig>),
      provider: "test", model: "m", lean: false, env: {},
    });
    expect(on.mechanisms.observationMasking).toEqual({
      enabled: true,
      keepRecentToolResults: 2,
      minCharsToMask: 400,
      cadence: "batched",
      batchStride: 6,
      minPromptTokensToMask: 8_000,
    });
    const spill = buildRunConfigSnapshot({
      config: makeRuntimeConfig({
        reasoningOptions: { harness: { observationMasking: { enabled: true, spillover: { enabled: true } } } },
      } as Partial<ReactiveAgentsConfig>),
      provider: "test", model: "m", lean: false, env: {},
    });
    expect(spill.mechanisms.observationMasking).toMatchObject({
      spillover: { enabled: true, minChars: 2000, previewChars: 300 },
    });
  });

  // parallelToolHint is default ON (calibration-gated) since v0.19.0; the
  // record must name the resolved state, not the raw config field.
  test("parallelToolHint records its resolved state (default on)", () => {
    prior.RA_PARALLEL_TOOL_HINT = process.env.RA_PARALLEL_TOOL_HINT;
    delete process.env.RA_PARALLEL_TOOL_HINT;
    const snap = (harness?: HarnessConfig) =>
      buildRunConfigSnapshot({
        config: makeRuntimeConfig(
          (harness ? { reasoningOptions: { harness } } : {}) as Partial<ReactiveAgentsConfig>,
        ),
        provider: "test",
        model: "m",
        lean: false,
        env: {},
      }).mechanisms.parallelToolHint;
    expect(snap()).toBe(true);
    expect(snap({ parallelToolHint: false })).toBe(false);
    expect(snap({ parallelToolHint: "always" })).toBe("always");
    process.env.RA_PARALLEL_TOOL_HINT = "off";
    expect(snap()).toBe(false);
    process.env.RA_PARALLEL_TOOL_HINT = "0";
    expect(snap()).toBe(false);
    process.env.RA_PARALLEL_TOOL_HINT = "always";
    expect(snap()).toBe("always");
    // Explicit config beats the env.
    expect(snap({ parallelToolHint: false })).toBe(false);
  });
});

// The stall threshold and reactive-controller flags the run uses, so a trace
// reader does not have to re-derive them from builder fields.
describe("run-started.config stall threshold and reactive controller", () => {
  const snapOf = (over: Partial<ReactiveAgentsConfig>) =>
    buildRunConfigSnapshot({ config: makeRuntimeConfig(over), provider: "test", model: "m", lean: false, env: {} })
      .mechanisms;

  test("RI off: threshold 2, no controller record", () => {
    const m = snapOf({ enableReactiveIntelligence: false });
    expect(m.stallThreshold).toBe(2);
    expect(m.reactiveController).toBeUndefined();
  });

  test("RI on with default controller: threshold 4 and the resolved flags", () => {
    const m = snapOf({ enableReactiveIntelligence: true });
    expect(m.stallThreshold).toBe(4);
    expect(m.reactiveController).toEqual({ composed: true, earlyStop: false, strategySwitch: false, toolFailureRedirect: true });
  });

  test("controller flags merge per key over the defaults", () => {
    const m = snapOf({
      enableReactiveIntelligence: true,
      reactiveIntelligenceOptions: { controller: { earlyStop: true, toolFailureRedirect: false } },
    });
    expect(m.reactiveController).toEqual({ composed: true, earlyStop: true, strategySwitch: false, toolFailureRedirect: false });
    expect(m.stallThreshold).toBe(4);
  });

  test("every controller decision off: no controller composed, threshold 2", () => {
    const m = snapOf({
      enableReactiveIntelligence: true,
      reactiveIntelligenceOptions: {
        controller: { earlyStop: false, contextCompression: false, strategySwitch: false, toolFailureRedirect: false },
      },
    });
    expect(m.reactiveController).toEqual({ composed: false, earlyStop: false, strategySwitch: false, toolFailureRedirect: false });
    expect(m.stallThreshold).toBe(2);
  });

  test("an explicit stallThreshold wins with or without a controller", () => {
    expect(snapOf({ enableReactiveIntelligence: true, stallPolicy: { stallThreshold: 3 } }).stallThreshold).toBe(3);
    expect(snapOf({ enableReactiveIntelligence: false, stallPolicy: { stallThreshold: 3 } }).stallThreshold).toBe(3);
  });

  test("long horizon scales the unset threshold to maxIterations", () => {
    expect(snapOf({ horizonProfile: "long", maxIterations: 50, enableReactiveIntelligence: false }).stallThreshold).toBe(5);
    expect(snapOf({ horizonProfile: "long", maxIterations: 20, enableReactiveIntelligence: true }).stallThreshold).toBe(4);
  });
});
