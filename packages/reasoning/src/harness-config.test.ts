import { describe, expect, it, afterEach } from "bun:test";
import { resolveHarnessConfig, fromDisclosureMode } from "./harness-config.js";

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
    // Disclosure "auto" by default (2026-12-01): the allocator's index on, discovery off.
    expect(r.toolIndex).toBe(true);
    expect(r.toolDiscovery).toBe(false);
  });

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

  it("auto = the tool schema allocator (prune plus its index), no discovery round trips", () => {
    expect(fromDisclosureMode("auto")).toEqual({
      lazyDisclosure: true, toolDiscovery: false, toolIndex: true, disclosureMode: "auto",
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

  it("config-only lazyDisclosure:true keeps the default (discovery off) and verboseRules off", () => {
    const r = resolveHarnessConfig({ lazyDisclosure: true });
    expect(r.lazyDisclosure).toBe(true);
    expect(r.toolDiscovery).toBe(false);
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
