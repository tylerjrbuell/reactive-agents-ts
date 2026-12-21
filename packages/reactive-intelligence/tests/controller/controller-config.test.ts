// Run: bun test packages/reactive-intelligence/tests/controller/controller-config.test.ts --timeout 20000
//
// The agent's controller config reaches the decisions (fork-replay hooks,
// 2026-12-02). Before: `.withReactiveIntelligence({ controller: { earlyStop:
// false } })` replaced the whole default `controller` object, so strategySwitch
// and contextCompression fell to off and the controller layer was dropped
// altogether; and with the layer present, `ReactiveControllerServiceLive`
// ignored its config (the kernel's per-call config was always all-on), so
// `earlyStop: false` never turned early stop off. The tool-failure redirect
// had no switch at all.
//
// `createReactiveIntelligenceLayer` is the seam the runtime builder calls with
// the `.withReactiveIntelligence()` object (runtime-skills-layer.ts).
// RED-ON-CUT: in controller-service.ts drop `config.earlyStop &&`, or in
// runtime.ts `resolveControllerConfig` drop the defaults from the merge.
import { describe, it, expect } from "bun:test";
import { Effect, Layer, Option } from "effect";
import { EventBusLive } from "@reactive-agents/core";
import { ReactiveControllerService, ReactiveControllerServiceLive } from "../../src/controller/controller-service.js";
import { createReactiveIntelligenceLayer, resolveControllerConfig } from "../../src/runtime.js";
import type { ControllerEvalParams, ReactiveIntelligenceConfig } from "../../src/types.js";

const converging = { shape: "converging", derivative: -0.1, momentum: 0.1 };

/** Params that trigger both early stop (converged entropy, output present) and the tool-failure redirect. */
const BOTH: ControllerEvalParams = {
  entropyHistory: [
    { composite: 0.2, trajectory: converging },
    { composite: 0.15, trajectory: converging },
  ],
  iteration: 40,
  maxIterations: 50,
  strategy: "reactive",
  calibration: { highEntropyThreshold: 0.8, convergenceThreshold: 0.4, calibrated: true, sampleCount: 30 },
  config: { earlyStop: true, strategySwitch: true },
  behavioralLoopScore: 0,
  hasUserOutput: true,
  consecutiveToolFailures: 2,
  failingToolName: "file-read",
  failingArgsKeys: ["a"],
};

const decisionsOf = (layer: Layer.Layer<ReactiveControllerService>, params: ControllerEvalParams = BOTH) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const controller = yield* ReactiveControllerService;
      return (yield* controller.evaluate(params)).map((d) => d.decision);
    }).pipe(Effect.provide(layer)),
  );

describe("ReactiveControllerServiceLive honors its config", () => {
  it("all on: both decisions fire (the default path)", async () => {
    const out = await decisionsOf(ReactiveControllerServiceLive({ earlyStop: true, strategySwitch: true }));
    expect(out).toContain("early-stop");
    expect(out).toContain("tool-failure-redirect");
  });

  it("earlyStop: false never early stops, though the call allows it", async () => {
    const out = await decisionsOf(ReactiveControllerServiceLive({ earlyStop: false, strategySwitch: true }));
    expect(out).not.toContain("early-stop");
    expect(out).toContain("tool-failure-redirect");
  });

  it("toolFailureRedirect: false never redirects; early stop is unaffected", async () => {
    const out = await decisionsOf(
      ReactiveControllerServiceLive({ earlyStop: true, strategySwitch: true, toolFailureRedirect: false }),
    );
    expect(out).not.toContain("tool-failure-redirect");
    expect(out).toContain("early-stop");
  });

  it("the call's config still narrows (a strategy that turns early stop off per call)", async () => {
    const out = await decisionsOf(ReactiveControllerServiceLive({ earlyStop: true, strategySwitch: true }), {
      ...BOTH,
      config: { earlyStop: false, strategySwitch: false, toolFailureRedirect: false },
    });
    expect(out).toEqual([]);
  });
});

describe("resolveControllerConfig (the one rule the layer composes by)", () => {
  it("default: composed for toolFailureRedirect; earlyStop and strategySwitch opt-in", () => {
    expect(resolveControllerConfig()).toEqual({ composed: true, earlyStop: false, strategySwitch: false, toolFailureRedirect: true });
  });

  it("merges per key", () => {
    expect(resolveControllerConfig({ earlyStop: true })).toEqual({
      composed: true, earlyStop: true, strategySwitch: false, toolFailureRedirect: true,
    });
  });

  it("every layer-enabling key off: not composed", () => {
    expect(resolveControllerConfig({ earlyStop: false, contextCompression: false, strategySwitch: false, toolFailureRedirect: false }).composed).toBe(false);
  });
});

/** Runs `evaluate(BOTH)` on the controller the RI layer composes for `config`; `null` when no controller is composed. */
const layerDecisions = (config: Partial<ReactiveIntelligenceConfig>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const controller = yield* Effect.serviceOption(ReactiveControllerService);
      if (Option.isNone(controller)) return null;
      return (yield* controller.value.evaluate(BOTH)).map((d) => d.decision);
    }).pipe(
      Effect.provide(
        createReactiveIntelligenceLayer({ calibrationDbPath: ":memory:", ...config }).pipe(Layer.provide(EventBusLive)),
      ),
    ),
  );

describe("createReactiveIntelligenceLayer: the builder's controller object", () => {
  it("default: the controller is composed with toolFailureRedirect on and earlyStop off", async () => {
    const out = await layerDecisions({});
    expect(out).not.toContain("early-stop");
    expect(out).toContain("tool-failure-redirect");
  });

  it("{ earlyStop: true }: early stop turns on alongside toolFailureRedirect", async () => {
    const out = await layerDecisions({ controller: { earlyStop: true } });
    expect(out).not.toBeNull();
    expect(out).toContain("early-stop");
    expect(out).toContain("tool-failure-redirect");
  });

  it("{ toolFailureRedirect: false }: only the redirect is off", async () => {
    const out = await layerDecisions({ controller: { earlyStop: true, toolFailureRedirect: false } });
    expect(out).toContain("early-stop");
    expect(out).not.toContain("tool-failure-redirect");
  });

  it("every layer-enabling decision off: no controller is composed", async () => {
    const out = await layerDecisions({ controller: { earlyStop: false, contextCompression: false, strategySwitch: false, toolFailureRedirect: false } });
    expect(out).toBeNull();
  });

  it("toolFailureRedirect: true alone composes a controller that only redirects", async () => {
    const out = await layerDecisions({
      controller: { earlyStop: false, contextCompression: false, strategySwitch: false, toolFailureRedirect: true },
    });
    expect(out).toEqual(["tool-failure-redirect"]);
  });
});
