/**
 * `.withTools({ required })` ≡ `.withRequiredTools()` — exemplar
 * wither-surface consolidation fold (2026-07-11, north-star §5
 * "one concept, one entry point"; audit:
 * wiki/Research/Audit-Reports-2026-07-11/wither-surface-consolidation.md).
 *
 * Pins:
 *   1. EQUIVALENCE — both spellings produce identical `toConfig()` output
 *      (same `_requiredToolsConfig` state slot → same serialization → same
 *      downstream KernelInput.requiredTools / enforcement quota).
 *   2. SHORTHAND — `required: ["x"]` ≡ `required: { tools: ["x"] }`.
 *   3. CONFLICT RULE — both spellings combined: tool lists UNION (deduped,
 *      first-seen order); scalar fields (`adaptive`, `maxRetries`) are
 *      last-call-wins.
 *   4. PRE-LOOP PASS-THROUGH — a static required list set via the NEW
 *      option flows verbatim through runPreLoopDispatch without any LLM call.
 *   5. BACK-COMPAT — old method keeps working standalone; no new builder
 *      method exists (fold is a config option, not a wither).
 */
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import {
  makeExecutionContext,
  makePhaseDeps,
  makeRuntimeConfig,
  makeTask as makeFixtureTask,
} from "../src/testing/index.js";
import { ReactiveAgents } from "../src/index.js";
import { runPreLoopDispatch } from "../src/engine/phases/agent-loop/setup/pre-loop-dispatch.js";
import type { Task } from "@reactive-agents/core";
import type { Phase } from "../src/engine/phase.js";

const makeTask = (input: unknown): Task =>
  makeFixtureTask({
    id: "t-required-option",
    agentId: "agent-required-option",
    input,
    metadata: { tags: [] },
  });

const makeNoopPhase = (name: Phase["name"]): Phase => ({
  name,
  skip: () => false,
  run: (ctx) => Effect.succeed(ctx),
});

const baseBuilder = () =>
  ReactiveAgents.create().withName("required-fold").withProvider("test");

describe(".withTools({ required }) ≡ .withRequiredTools() (consolidation fold)", () => {
  it("object form produces the exact same toConfig() as .withRequiredTools()", () => {
    const viaOption = baseBuilder()
      .withTools({ required: { tools: ["web-search"], maxRetries: 3 } })
      .toConfig();
    const viaMethod = baseBuilder()
      .withTools()
      .withRequiredTools({ tools: ["web-search"], maxRetries: 3 })
      .toConfig();

    expect(viaOption.requiredTools).toEqual({
      tools: ["web-search"],
      maxRetries: 3,
    });
    // Whole-config equivalence: identical downstream behavior by construction
    expect(viaOption).toEqual(viaMethod);
  });

  it("bare-array shorthand ≡ { tools: [...] } object form", () => {
    const shorthand = baseBuilder()
      .withTools({ required: ["web-search", "file-read"] })
      .toConfig();
    const longform = baseBuilder()
      .withTools({ required: { tools: ["web-search", "file-read"] } })
      .toConfig();

    expect(shorthand.requiredTools).toEqual({
      tools: ["web-search", "file-read"],
    });
    expect(shorthand).toEqual(longform);
  });

  it("adaptive opt-out spelling is equivalent (.withRequiredTools({adaptive:false}) parity)", () => {
    const viaOption = baseBuilder()
      .withTools({ required: { adaptive: false } })
      .toConfig();
    const viaMethod = baseBuilder()
      .withTools()
      .withRequiredTools({ adaptive: false })
      .toConfig();

    expect(viaOption.requiredTools).toEqual({ adaptive: false });
    expect(viaOption).toEqual(viaMethod);
  });

  it("both spellings combined: tools UNION (deduped, first-seen order), scalars last-wins", () => {
    const config = baseBuilder()
      .withRequiredTools({ tools: ["a", "b"], maxRetries: 1, adaptive: true })
      .withTools({
        required: { tools: ["b", "c"], maxRetries: 5, adaptive: false },
      })
      .toConfig();

    expect(config.requiredTools).toEqual({
      tools: ["a", "b", "c"], // union, deduped, first-seen order
      maxRetries: 5, // last-call-wins
      adaptive: false, // last-call-wins
    });

    // Reverse order: withTools({required}) first, withRequiredTools last
    const reversed = baseBuilder()
      .withTools({ required: { tools: ["b", "c"], maxRetries: 5 } })
      .withRequiredTools({ tools: ["a"] })
      .toConfig();
    expect(reversed.requiredTools).toEqual({
      tools: ["b", "c", "a"],
      maxRetries: 5, // untouched by second call (not supplied)
    });
  });

  it("static list via NEW option flows through runPreLoopDispatch with no LLM requirement", async () => {
    const built = baseBuilder()
      .withTools({ required: { tools: ["search", "summarize"] } })
      .toConfig();

    const config = makeRuntimeConfig({
      agentId: "agent-required-option",
      enableGuardrails: false,
      enableCostTracking: false,
      reasoningOptions: {},
      requiredTools: built.requiredTools,
    });
    const task = makeTask("research a topic");
    const ctx = makeExecutionContext({
      taskId: task.id,
      agentId: config.agentId,
      sessionId: "s-required-option",
    });
    const deps = makePhaseDeps({ config, task });

    const result = await Effect.runPromise(
      runPreLoopDispatch({
        ctx,
        task,
        config,
        deps,
        resolvedCalibration: undefined,
        obs: null,
        isNormal: false,
        guardrail: makeNoopPhase("guardrail"),
        costRoute: makeNoopPhase("cost-route"),
        strategySelect: makeNoopPhase("strategy-select"),
      }),
    );

    expect(result.effectiveRequiredTools).toEqual(["search", "summarize"]);
    expect(result.effectiveRequiredToolQuantities).toBeUndefined();
    expect(result.classifiedRelevantTools).toBeUndefined();
  });

  it("old method still works standalone (back-compat, no delegation regression)", () => {
    const config = baseBuilder()
      .withTools()
      .withRequiredTools({ tools: ["file-write"], adaptive: true, maxRetries: 2 })
      .toConfig();

    expect(config.requiredTools).toEqual({
      tools: ["file-write"],
      adaptive: true,
      maxRetries: 2,
    });
  });

  it("`required` is NOT leaked into the tools options slot (single state slot)", () => {
    const config = baseBuilder()
      .withTools({ required: ["web-search"], adaptive: true })
      .toConfig();

    // `adaptive` (tool filtering) serializes under tools; `required` under
    // requiredTools — no duplicate/conflicting carrier.
    expect(config.tools).toEqual({ adaptive: true });
    expect(config.requiredTools).toEqual({ tools: ["web-search"] });
  });
});
