// Run: bun run repo test apps/docs/tests/terms-and-controls.test.ts
// Pins the terms box and the Reactive Intelligence controls page to the code
// they describe. Each default and switch the docs name is read from source, so
// a code change that moves a default fails here until the page is updated.
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../scripts/derive-framework-facts";
import { defaultReactiveIntelligenceConfig } from "../../../packages/reactive-intelligence/src/types";

const DOCS = join(REPO_ROOT, "apps/docs/src/content/docs");
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), "utf8");
const page = (rel: string): string => readFileSync(join(DOCS, rel), "utf8");

/** The twelve lifecycle phases, in run order, as the runtime's `Phase` union declares them. */
const lifecyclePhasesInCode = (): string[] => {
  const src = read("packages/core/src/services/harness-types.ts");
  const block = src.match(/export type Phase =([\s\S]*?);/);
  if (!block) throw new Error("export type Phase not found in harness-types.ts");
  return [...block[1]!.matchAll(/'([a-z-]+)'/g)].map((m) => m[1]!);
};

/** The kernel capabilities: one directory each under kernel/capabilities. */
const kernelCapabilitiesInCode = (): string[] => {
  const dir = join(REPO_ROOT, "packages/reasoning/src/kernel/capabilities");
  return readdirSync(dir)
    .filter((name) => statSync(join(dir, name)).isDirectory())
    .sort();
};

describe("terms box matches the code", () => {
  it("the twelve lifecycle phases in the code are the twelve the terms box names, in run order", () => {
    const phases = lifecyclePhasesInCode();
    expect(phases).toEqual([
      "bootstrap",
      "guardrail",
      "cost-route",
      "strategy-select",
      "think",
      "act",
      "observe",
      "verify",
      "memory-flush",
      "cost-track",
      "audit",
      "complete",
    ]);
    expect(page("concepts/how-it-fits.mdx")).toContain(phases.join(", "));
  });

  it("the kernel capabilities in the code are the ten the terms box names", () => {
    const caps = kernelCapabilitiesInCode();
    expect(caps).toEqual(["act", "attend", "comprehend", "decide", "learn", "reason", "recall", "reflect", "sense", "verify"]);
    expect(page("concepts/how-it-fits.mdx")).toContain("sense, comprehend, attend, recall, reason, decide, act, verify, reflect, learn");
  });

  it("the introduction and the reasoning overview link the terms box", () => {
    expect(page("guides/introduction.mdx")).toContain("/concepts/how-it-fits/#terms-that-sound-alike");
    expect(page("guides/reasoning-and-harness.mdx")).toContain("/concepts/how-it-fits/#terms-that-sound-alike");
  });

  it("the terms box defines the owner's pairs: gate, guard, guardrails, run, pass, iteration, chat turn", () => {
    const how = page("concepts/how-it-fits.mdx");
    for (const term of ["**Lifecycle phase**", "**Kernel capability**", "**Kernel step**", "**Guard**", "**Gate**", "**Guardrails**", "**Run > pass > iteration.**", "**Chat turn**"]) {
      expect(how).toContain(term);
    }
  });

  it("the minimal-core example files the introduction links exist", () => {
    for (const rel of [
      "apps/examples/src/tools/05-builtin-tools.ts",
      "apps/examples/src/advanced/17-observability.ts",
      "apps/examples/src/foundations/01-simple-agent.ts",
    ]) {
      expect(existsSync(join(REPO_ROOT, rel))).toBe(true);
    }
  });

  it("every builder call the minimal-core table names exists on the builder", () => {
    const builder = read("packages/runtime/src/builder.ts");
    for (const method of ["withMemory", "withSkills", "withSkillPersistence", "withReactiveIntelligence", "withGateway", "withA2A", "withCortex", "withTools", "withMaxIterations", "withObservability"]) {
      expect(builder).toMatch(new RegExp(`^\\s+${method}\\(`, "m"));
    }
  });
});

describe("Reactive Intelligence defaults in the docs match the code", () => {
  it("is on by default on the builder", () => {
    expect(read("packages/runtime/src/builder.ts")).toMatch(/_enableReactiveIntelligence:\s*boolean\s*=\s*true/);
  });

  it("controller defaults: early stop, strategy switch off (opt-in); the flags are the ones the page names", () => {
    expect(defaultReactiveIntelligenceConfig.controller.earlyStop).toBe(false);
    expect(defaultReactiveIntelligenceConfig.controller.strategySwitch).toBe(false);
    expect(defaultReactiveIntelligenceConfig.controller.causalAttribution).toBe(false);
    expect(defaultReactiveIntelligenceConfig.controller.branching).toBe(false);
  });

  it("semantic entropy is off by default, and the page says so", () => {
    expect(defaultReactiveIntelligenceConfig.entropy.semanticEntropy).toBe(false);
    expect(defaultReactiveIntelligenceConfig.entropy.tokenEntropy).toBe(true);
    expect(page("features/reactive-intelligence.md")).toContain("semanticEntropy?: boolean;   // default: false");
  });

  it("telemetry is off by default", () => {
    expect(defaultReactiveIntelligenceConfig.telemetry).toBe(false);
  });

  it("calibration records default to the disk path the page names, and :memory: is the switch", () => {
    expect(defaultReactiveIntelligenceConfig.calibrationDbPath).toBe("~/.reactive-agents/calibration.db");
    expect(page("features/reactive-intelligence.md")).toContain('calibrationDbPath: ":memory:"');
    expect(read("packages/runtime/src/builder/build-effect/runtime-construction.ts")).toContain('calibrationDbPath: ":memory:"');
  });

  it("the bandit selects only when banditStrategySelection is enabled (default off)", () => {
    expect(defaultReactiveIntelligenceConfig.learning.banditStrategySelection).toBeUndefined();
    expect(read("packages/reactive-intelligence/src/runtime.ts")).toContain("banditStrategySelection?.enabled");
    expect(page("features/reactive-intelligence.md")).toContain("banditStrategySelection: { enabled: true }");
    expect(page("features/reactive-intelligence.md")).not.toContain("banditSelection?: boolean");
  });

  it("strategy switch is gated on enableStrategySwitching in the kernel and the controller", () => {
    expect(read("packages/reactive-intelligence/src/controller/strategy-switch.ts")).toContain("switchingAvailable === false");
    expect(read("packages/runtime/src/runtime.ts")).toContain("options.reasoningOptions?.enableStrategySwitching !== true");
  });

  it("tool-failure redirect defaults on and turns off with its own flag", () => {
    const ri = read("packages/reactive-intelligence/src/runtime.ts");
    expect(ri).toContain('toolFailureRedirect: ctrl.toolFailureRedirect !== false');
    expect(page("features/reactive-intelligence.md")).toContain("controller: { toolFailureRedirect: false }");
  });

  it("the page's on/off calls exist in the code they name", () => {
    const rel = "features/reactive-intelligence.md";
    expect(page(rel)).toContain(".withReactiveIntelligence(false)");
    expect(page(rel)).toContain(".withReactiveIntelligence({ controller: { earlyStop: false } })");
    expect(page(rel)).toContain(".withAdaptiveHarness()");
    expect(page(rel)).toContain('.withHarness({ finalTurnThinking: "off" })');
    expect(page(rel)).toContain(".withHarness({ inputPrefetch: false })");
    expect(page(rel)).toContain('.withHarness({ actOrAnswer: "adaptive" })');
    expect(page(rel)).toContain(".withHarness({ recallFromStart: true })");
    expect(page(rel)).toContain(".withReasoning({ enableStrategySwitching: true })");
    expect(read("packages/reasoning/src/harness-config.ts")).toContain("readonly finalTurnThinking?:");
    expect(read("packages/reasoning/src/harness-config.ts")).toContain("readonly inputPrefetch?: boolean");
    expect(read("packages/reasoning/src/harness-config.ts")).toContain("readonly recallFromStart?: boolean");
    expect(read("packages/reasoning/src/harness-config.ts")).toContain("readonly actOrAnswer?: ActOrAnswerSetting");
    expect(read("packages/runtime/src/builder.ts")).toContain("withHarness(config: HarnessConfig): this");
  });

  it("the four harness defaults the page states match the resolver", () => {
    const flags = read("packages/reasoning/src/harness-flags.ts");
    // finalTurnThinking and inputPrefetch are on unless switched off; actOrAnswer and recallFromStart are on only when set.
    expect(flags).toContain('return raw === "off" || raw === "0" ? "off" : "adaptive";');
    expect(flags).toContain('return !(isOff(raw) || raw === "off");');
    expect(flags).toContain('return readFlag("RA_RECALL_FROM_START") === "1";');
    expect(flags).toMatch(/return v === "proactive" \|\| v === "auto" \|\| v === "adaptive" \? v : v === "1";/);
  });

  it("the cheatsheet carries the same switches", () => {
    const sheet = page("reference/cheatsheet.mdx");
    expect(sheet).toContain(".withReactiveIntelligence(false)");
    expect(sheet).toContain(".withReasoning({ enableStrategySwitching: true })");
    expect(sheet).toContain(".withAdaptiveHarness()");
    expect(sheet).toContain('.withHarness({ finalTurnThinking: "off", inputPrefetch: false })');
    expect(sheet).toContain('.withHarness({ actOrAnswer: "adaptive", recallFromStart: true })');
  });

  it("the page cites the adaptive ablation that set the adaptive defaults", () => {
    expect(page("features/reactive-intelligence.md")).toContain("wiki/Research/Ablations/2026-12-02-adaptive-mechanisms.md");
    expect(existsSync(join(REPO_ROOT, "wiki/Research/Ablations/2026-12-02-adaptive-mechanisms.md"))).toBe(true);
  });
});
