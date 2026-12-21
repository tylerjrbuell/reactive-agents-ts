// run-envelope-config.test.ts — pins F-4 (2026-08-24 amendment, re-opened
// 2026-09-03 architecture audit): a ContextProfile's `toolDisclosureMode`
// must reach `resolveHarnessConfig` and change the resolved harness. Before
// this fix, `fromDisclosureMode()` was exported and unit-tested in isolation
// but had zero production callers — every tier's disclosure preset was inert.
// Since 2026-12-01 the per-tier default is CONTEXT_PROFILES[tier].toolDisclosureMode
// (owner decision after the allocator's OPT-IN gate): "auto" on local and mid,
// "discover" on large and frontier.
//
// Cutting the `disclosureFloor(config)` call from `buildRunEnvelopeFromConfig`
// turns the explicit-profile cases below red.
import { describe, it, expect } from "bun:test";
import { buildRunEnvelopeFromConfig } from "./run-envelope-config.js";
import { defaultReactiveAgentsConfig } from "../types.js";
import type { ReactiveAgentsConfig } from "../types.js";

const withProfile = (patch: Partial<ReactiveAgentsConfig>): ReactiveAgentsConfig =>
  defaultReactiveAgentsConfig("test-agent", patch);

describe("buildRunEnvelopeFromConfig — disclosure-mode floor (F-4)", () => {
  it("no explicit mode ⇒ the tier default: auto on local and mid (and no tier), discover on large and frontier", () => {
    const AUTO = { lazy: true, discovery: false, index: true };
    const DISCOVER = { lazy: true, discovery: true, index: false };
    const cases = [
      [{}, AUTO], // no tier, not Ollama ⇒ mid
      [{ provider: "ollama" as const }, AUTO], // no tier, Ollama ⇒ local
      [{ contextProfile: { tier: "local" as const } }, AUTO],
      [{ contextProfile: { tier: "mid" as const } }, AUTO],
      [{ contextProfile: { tier: "large" as const } }, DISCOVER],
      [{ contextProfile: { tier: "frontier" as const } }, DISCOVER],
    ] as const;
    for (const [patch, expected] of cases) {
      const h = buildRunEnvelopeFromConfig(withProfile(patch)).harness;
      expect({ patch, lazy: h.lazyDisclosure, discovery: h.toolDiscovery, index: h.toolIndex }).toEqual({ patch, ...expected });
    }
  });

  it("explicit contextProfile.toolDisclosureMode 'discover' turns discovery on (floor is read)", () => {
    const envelope = buildRunEnvelopeFromConfig(
      withProfile({ contextProfile: { toolDisclosureMode: "discover" } }),
    );
    expect(envelope.harness.lazyDisclosure).toBe(true);
    expect(envelope.harness.toolDiscovery).toBe(true);
    expect(envelope.harness.toolIndex).toBe(false);
  });

  it("explicit contextProfile.toolDisclosureMode overrides the default", () => {
    const envelope = buildRunEnvelopeFromConfig(
      withProfile({ contextProfile: { toolDisclosureMode: "full" } }),
    );
    expect(envelope.harness.lazyDisclosure).toBe(false);
    expect(envelope.harness.toolDiscovery).toBe(false);
    expect(envelope.harness.toolIndex).toBe(false);
  });

  it("explicit reasoningOptions.harness field wins over the profile floor", () => {
    const envelope = buildRunEnvelopeFromConfig(
      withProfile({
        contextProfile: { toolDisclosureMode: "discover" }, // would set toolIndex: false
        reasoningOptions: { harness: { toolIndex: true } },
      }),
    );
    expect(envelope.harness.toolIndex).toBe(true);
    // Fields the explicit config didn't touch still come from the floor.
    expect(envelope.harness.toolDiscovery).toBe(true);
  });

  it("reasoningOptions.harness.compactCallConstraints reaches the ResolvedHarness (default off)", () => {
    const saved = process.env["RA_COMPACT_CALL_CONSTRAINTS"];
    delete process.env["RA_COMPACT_CALL_CONSTRAINTS"];
    try {
      const on = buildRunEnvelopeFromConfig(
        withProfile({ reasoningOptions: { harness: { compactCallConstraints: true } } }),
      );
      expect(on.harness.compactCallConstraints).toBe(true);
      const off = buildRunEnvelopeFromConfig(withProfile({}));
      expect(off.harness.compactCallConstraints).toBeUndefined();
    } finally {
      if (saved !== undefined) process.env["RA_COMPACT_CALL_CONSTRAINTS"] = saved;
    }
  });

  it("reasoningOptions.harness.llmRecoveryBudget reaches the ResolvedHarness (0 kept, absent stays absent)", () => {
    const zero = buildRunEnvelopeFromConfig(
      withProfile({ reasoningOptions: { harness: { llmRecoveryBudget: 0 } } }),
    );
    expect(zero.harness.llmRecoveryBudget).toBe(0);
    const five = buildRunEnvelopeFromConfig(
      withProfile({ reasoningOptions: { harness: { llmRecoveryBudget: 5 } } }),
    );
    expect(five.harness.llmRecoveryBudget).toBe(5);
    expect(buildRunEnvelopeFromConfig(withProfile({})).harness.llmRecoveryBudget).toBeUndefined();
  });

  it("reasoningOptions.harness.repetitionBackstop reaches the ResolvedHarness clamped (absent stays absent)", () => {
    const calls = buildRunEnvelopeFromConfig(
      withProfile({ reasoningOptions: { harness: { repetitionBackstop: { maxCalls: 3 } } } }),
    );
    expect(calls.harness.repetitionBackstop).toEqual({ maxCalls: 3 });
    const clamped = buildRunEnvelopeFromConfig(
      withProfile({ reasoningOptions: { harness: { repetitionBackstop: { iterationFraction: 2 } } } }),
    );
    expect(clamped.harness.repetitionBackstop).toEqual({ iterationFraction: 1 });
    expect(buildRunEnvelopeFromConfig(withProfile({})).harness.repetitionBackstop).toBeUndefined();
  });

  it("an explicit RA_LAZY_TOOLS env var still wins over the profile floor", () => {
    const saved = process.env["RA_LAZY_TOOLS"];
    process.env["RA_LAZY_TOOLS"] = "0";
    try {
      // The profile's "discover" floor wants lazyDisclosure: true — env must win.
      const envelope = buildRunEnvelopeFromConfig(
        withProfile({ contextProfile: { toolDisclosureMode: "discover" } }),
      );
      expect(envelope.harness.lazyDisclosure).toBe(false);
    } finally {
      if (saved === undefined) delete process.env["RA_LAZY_TOOLS"];
      else process.env["RA_LAZY_TOOLS"] = saved;
    }
  });

  it("forwards non-JSON availableLazyServers callback onto envelope.rails without touching HarnessConfig", () => {
    const provider = () => [{ name: "notion", toolCount: 77, loadToolParam: "server" }];
    const withCb = buildRunEnvelopeFromConfig(withProfile({ availableLazyServers: provider }));
    expect(withCb.rails.availableLazyServers).toBe(provider);
    expect(withCb.rails.availableLazyServers?.()).toEqual([
      { name: "notion", toolCount: 77, loadToolParam: "server" },
    ]);

    const withoutCb = buildRunEnvelopeFromConfig(withProfile({}));
    expect("availableLazyServers" in withoutCb.rails).toBe(false);
  });
});
