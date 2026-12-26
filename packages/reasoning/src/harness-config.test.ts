import { describe, expect, it, afterEach } from "bun:test";
import { resolveHarnessConfig, fromDisclosureMode } from "./harness-config.js";
import { CONTEXT_PROFILES, defaultToolDisclosureMode } from "./context/context-profile.js";

const ENV_KEYS = [
  "RA_LAZY_TOOLS", "RA_TOOL_DISCOVERY", "RA_TOOL_INDEX", "RA_VERBOSE_RULES",
  "RA_RECENCY_BUDGET_CHARS",
] as const;

afterEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
});

describe("resolveHarnessConfig — precedence", () => {
  it("uses the built-in default when neither config nor env is set", () => {
    const r = resolveHarnessConfig();
    expect(r.lazyDisclosure).toBe(true);
    expect(r.verboseRules).toBe(false);
    // With no tier default filling the hole, the built-in fallback is
    // discover: the allocator's index off, discovery on.
    expect(r.toolIndex).toBe(false);
    expect(r.toolDiscovery).toBe(true);
  });
});

// Owner decision 2026-12-01 (after the allocator's ablation gate returned
// OPT-IN, ledger 04f171eb): local and mid default to "auto", the measured
// replacement for their deleted index/hybrid defaults; large and frontier
// keep "discover", where "auto" stays opt-in. The tier table
// (CONTEXT_PROFILES[tier].toolDisclosureMode, read via
// defaultToolDisclosureMode) is the one owner.
// RED-ON-CUT (run 2026-12-01, restored after): set any tier's
// `toolDisclosureMode` to the other mode -> "each tier" and "resolves" fail;
// drop the explicit-mode short-circuit in defaultToolDisclosureMode ->
// "explicit auto on large" fails.
describe("per-tier disclosure default", () => {
  const AUTO = { lazy: true, index: true, discovery: true };
  const DISCOVER = { lazy: true, index: false, discovery: true };
  const EXPECTED = { local: "auto", mid: "auto", large: "discover", frontier: "discover" } as const;
  const switches = (r: ReturnType<typeof resolveHarnessConfig>) => ({ lazy: r.lazyDisclosure, index: r.toolIndex, discovery: r.toolDiscovery });

  it("each tier: local and mid auto, large and frontier discover", () => {
    for (const tier of Object.keys(EXPECTED) as (keyof typeof EXPECTED)[]) {
      expect({ tier, mode: defaultToolDisclosureMode({ tier }) }).toEqual({ tier, mode: EXPECTED[tier] });
      expect(CONTEXT_PROFILES[tier].toolDisclosureMode).toBe(EXPECTED[tier]);
    }
  });

  it("each tier's default resolves to its switches (the runtime passes it as the profile default)", () => {
    for (const tier of Object.keys(EXPECTED) as (keyof typeof EXPECTED)[]) {
      const r = resolveHarnessConfig({}, fromDisclosureMode(defaultToolDisclosureMode({ tier })));
      expect({ tier, ...switches(r) }).toEqual({ tier, ...(EXPECTED[tier] === "auto" ? AUTO : DISCOVER) });
      // A tier default never makes discover strict.
      expect(r.disclosureMode).toBeUndefined();
    }
  });

  it("no tier: the runner's fallback tier (local on Ollama, else mid)", () => {
    expect(defaultToolDisclosureMode(undefined, "ollama")).toBe("auto");
    expect(defaultToolDisclosureMode(undefined, "anthropic")).toBe("auto");
    expect(defaultToolDisclosureMode({ tier: "frontier" }, "ollama")).toBe("discover");
  });

  it("explicit auto on large wins over the tier default", () => {
    expect(defaultToolDisclosureMode({ tier: "large", toolDisclosureMode: "auto" })).toBe("auto");
    const r = resolveHarnessConfig(fromDisclosureMode("auto"), fromDisclosureMode(defaultToolDisclosureMode({ tier: "large" })));
    expect(switches(r)).toEqual(AUTO);
    expect(r.disclosureMode).toBe("auto");
  });

  it("explicit discover on local wins over the tier default", () => {
    const r = resolveHarnessConfig(fromDisclosureMode("discover"), fromDisclosureMode(defaultToolDisclosureMode({ tier: "local" })));
    expect(switches(r)).toEqual(DISCOVER);
  });
});

describe("resolveHarnessConfig — precedence (budgets, env, config)", () => {

  it("carries toolSchemaBudget only when set, clamped to a whole number >= 500", () => {
    expect("toolSchemaBudget" in resolveHarnessConfig()).toBe(false);
    expect(resolveHarnessConfig({ toolSchemaBudget: 6000 }).toolSchemaBudget).toBe(6000);
    expect(resolveHarnessConfig({ toolSchemaBudget: 120 }).toolSchemaBudget).toBe(500);
    expect(resolveHarnessConfig({ toolSchemaBudget: 4321.9 }).toolSchemaBudget).toBe(4321);
    expect("toolSchemaBudget" in resolveHarnessConfig({ toolSchemaBudget: Number.NaN })).toBe(false);
  });

  it("lets the environment override the built-in default", () => {
    process.env.RA_VERBOSE_RULES = "1";
    expect(resolveHarnessConfig().verboseRules).toBe(true);
  });

  it("lets explicit config beat the environment — config always wins", () => {
    process.env.RA_VERBOSE_RULES = "1";
    expect(resolveHarnessConfig({ verboseRules: false }).verboseRules).toBe(false);
    process.env.RA_LAZY_TOOLS = "0";
    expect(resolveHarnessConfig({ lazyDisclosure: true }).lazyDisclosure).toBe(true);
  });

  it("treats an explicit `false` as a real choice, not as absent", () => {
    expect(resolveHarnessConfig({ lazyDisclosure: false }).lazyDisclosure).toBe(false);
  });

  it("omits optional numeric overrides entirely when nothing sets them", () => {
    const r = resolveHarnessConfig();
    expect("recencyBudgetChars" in r).toBe(false);
    expect("toolIndexMaxEntries" in r).toBe(false);
  });

  it("carries a numeric override from config", () => {
    expect(resolveHarnessConfig({ recencyBudgetChars: 4096 }).recencyBudgetChars).toBe(4096);
  });

  it("is frozen — a run cannot mutate its own harness config", () => {
    const r = resolveHarnessConfig();
    expect(Object.isFrozen(r)).toBe(true);
  });
});

describe("fromDisclosureMode — the profile field becomes real", () => {
  // `disclosureMode` rides along so the kernel can tell an explicit mode from
  // a tier default (resolveHarnessConfig reads it from the explicit layer only).
  it("full = everything visible, no discovery, no index", () => {
    expect(fromDisclosureMode("full")).toEqual({
      lazyDisclosure: false, toolDiscovery: false, toolIndex: false, disclosureMode: "full",
    });
  });

  it("discover = prune plus the discover-tools escape hatch", () => {
    expect(fromDisclosureMode("discover")).toEqual({
      lazyDisclosure: true, toolDiscovery: true, toolIndex: false, disclosureMode: "discover",
    });
  });

  it("auto = the tool schema allocator (prune plus its index), keeping toolDiscovery available when lazy/deferred tools exist", () => {
    expect(fromDisclosureMode("auto")).toEqual({
      lazyDisclosure: true, toolIndex: true, disclosureMode: "auto",
    });
  });

  it("index is a deprecated alias of auto", () => {
    expect(fromDisclosureMode("index")).toEqual(fromDisclosureMode("auto"));
    expect(resolveHarnessConfig({ disclosureMode: "index" }).disclosureMode).toBe("auto");
  });

  it("a mode is still overridable field-by-field — explicit beats derived", () => {
    const r = resolveHarnessConfig({ ...fromDisclosureMode("full"), toolIndex: true });
    expect(r.lazyDisclosure).toBe(false);
    expect(r.toolIndex).toBe(true);
  });
});

// Finding 5 (harness-control-surface final fix wave): `harness-flags.ts`
// derives `toolDiscovery`'s and `verboseRules`' env-layer defaults from
// `RA_LAZY_TOOLS` when their own env var is unset. `resolveHarnessConfig`
// must reproduce that coupling from the RESOLVED `lazyDisclosure` value when
// the caller set `lazyDisclosure` via config (not just via env), or a
// config-only `{ lazyDisclosure: false }` silently loses the coupling that
// the equivalent `RA_LAZY_TOOLS=0` would have applied.
describe("resolveHarnessConfig — lazyDisclosure cross-field coupling (Finding 5)", () => {
  it("config-only lazyDisclosure:false also turns off toolDiscovery and on verboseRules", () => {
    const r = resolveHarnessConfig({ lazyDisclosure: false });
    expect(r.lazyDisclosure).toBe(false);
    expect(r.toolDiscovery).toBe(false);
    expect(r.verboseRules).toBe(true);
  });

  it("config-only lazyDisclosure:true keeps the default (discovery on) and verboseRules off", () => {
    const r = resolveHarnessConfig({ lazyDisclosure: true });
    expect(r.lazyDisclosure).toBe(true);
    expect(r.toolDiscovery).toBe(true);
    expect(r.verboseRules).toBe(false);
  });

  it("an explicit derived field always beats the coupling", () => {
    const r = resolveHarnessConfig({ lazyDisclosure: false, toolDiscovery: true, verboseRules: false });
    expect(r.toolDiscovery).toBe(true);
    expect(r.verboseRules).toBe(false);
  });

  it("leaves the pure-env path (lazyDisclosure unset) byte-identical to before", () => {
    process.env.RA_LAZY_TOOLS = "0";
    const r = resolveHarnessConfig();
    // Same outcome as the coupling above, but reached via the env layer's
    // own coupling (harness-flags.ts), not the config-layer reproduction —
    // this proves the fix does not change the no-config-set path at all.
    expect(r.lazyDisclosure).toBe(false);
    expect(r.toolDiscovery).toBe(false);
    expect(r.verboseRules).toBe(true);
  });
});
