// Run: bun test packages/reasoning/tests/context/context-profile.test.ts --timeout 15000
import { describe, it, expect } from "bun:test";
import {
  CONTEXT_PROFILES,
  mergeProfile,
} from "../../src/context/context-profile.js";
import { resolveProfile } from "../../src/context/profile-resolver.js";

describe("CONTEXT_PROFILES", () => {
  it("has all four tiers", () => {
    expect(CONTEXT_PROFILES.local).toBeDefined();
    expect(CONTEXT_PROFILES.mid).toBeDefined();
    expect(CONTEXT_PROFILES.large).toBeDefined();
    expect(CONTEXT_PROFILES.frontier).toBeDefined();
  });

  it("local preserve budget matches mid after the D-2026-07-30-H fix (was an inversion)", () => {
    // Pre-Wave-2a this asserted local.toolResultMaxChars > mid (4000 vs 1200)
    // — the exact shape D-2026-07-30-H filed as an inverted budget ("capable
    // model preserves LESS than a tiny one"). Dispatched fix (2026-10-13)
    // chose local ≤ mid; the ratchet test owns the full ladder now. The
    // preview-items budget keeps its sanctioned local exception (8) for
    // filter tasks — see the 2026-05-28 comment in context-profile.ts.
    const local = CONTEXT_PROFILES.local;
    expect(local.toolResultMaxChars).toBeLessThanOrEqual(CONTEXT_PROFILES.mid.toolResultMaxChars);
    expect(local.toolResultPreviewItems).toBeGreaterThan(CONTEXT_PROFILES.mid.toolResultPreviewItems);
  });

  it("local tier does not clamp below the default 10 iterations", () => {
    expect(CONTEXT_PROFILES.local.maxIterations).toBe(10);
  });

  it("frontier tier is tuned for efficiency (tighter than default)", () => {
    const f = CONTEXT_PROFILES.frontier;
    expect(f.temperature).toBe(0.6);
    expect(f.maxIterations).toBe(12);
  });

  it("large tier temperature and iterations", () => {
    const l = CONTEXT_PROFILES.large;
    expect(l.temperature).toBe(0.5);
    expect(l.maxIterations).toBe(10);
  });

  it("temperature increases monotonically from local to frontier", () => {
    const temps = [
      CONTEXT_PROFILES.local.temperature!,
      CONTEXT_PROFILES.mid.temperature!,
      CONTEXT_PROFILES.large.temperature!,
      CONTEXT_PROFILES.frontier.temperature!,
    ];
    for (let i = 1; i < temps.length; i++) {
      expect(temps[i]).toBeGreaterThanOrEqual(temps[i - 1]);
    }
  });

  it("maxIterations increases monotonically from local to frontier", () => {
    const iters = [
      CONTEXT_PROFILES.local.maxIterations!,
      CONTEXT_PROFILES.mid.maxIterations!,
      CONTEXT_PROFILES.large.maxIterations!,
      CONTEXT_PROFILES.frontier.maxIterations!,
    ];
    for (let i = 1; i < iters.length; i++) {
      expect(iters[i]).toBeGreaterThanOrEqual(iters[i - 1]);
    }
  });

  it("toolResultMaxChars decreases from local to frontier (quality-first ordering)", () => {
    const budgets = [
      CONTEXT_PROFILES.local.toolResultMaxChars,
      CONTEXT_PROFILES.mid.toolResultMaxChars,
      CONTEXT_PROFILES.large.toolResultMaxChars,
      CONTEXT_PROFILES.frontier.toolResultMaxChars,
    ];
    for (let i = 1; i < budgets.length; i++) {
      expect(budgets[i]).toBeLessThanOrEqual(budgets[i - 1]);
    }
  });

  it("all tiers have toolResultPreviewItems set", () => {
    for (const tier of ["local", "mid", "large", "frontier"] as const) {
      expect(CONTEXT_PROFILES[tier].toolResultPreviewItems).toBeGreaterThan(0);
    }
  });

  it("local tier has more preview items than frontier", () => {
    expect(CONTEXT_PROFILES.local.toolResultPreviewItems)
      .toBeGreaterThanOrEqual(CONTEXT_PROFILES.frontier.toolResultPreviewItems);
  });
});

describe("mergeProfile", () => {
  it("overrides specific fields", () => {
    const base = CONTEXT_PROFILES.mid;
    const merged = mergeProfile(base, { toolResultMaxChars: 999 });
    expect(merged.toolResultMaxChars).toBe(999);
    expect(merged.tier).toBe("mid");
    expect(merged.toolSchemaDetail).toBe(base.toolSchemaDetail);
  });

  it("can override tier", () => {
    const merged = mergeProfile(CONTEXT_PROFILES.mid, { tier: "local" });
    expect(merged.tier).toBe("local");
  });
});

describe("resolveProfile", () => {
  it("resolves tier from explicit tier string", () => {
    expect(resolveProfile("local").tier).toBe("local");
    expect(resolveProfile("mid").tier).toBe("mid");
    expect(resolveProfile("large").tier).toBe("large");
    expect(resolveProfile("frontier").tier).toBe("frontier");
  });

  it("resolves tier from quality score", () => {
    expect(resolveProfile(0.3).tier).toBe("local");
    expect(resolveProfile(0.55).tier).toBe("local");
    expect(resolveProfile(0.6).tier).toBe("mid");
    expect(resolveProfile(0.75).tier).toBe("large");
    expect(resolveProfile(0.9).tier).toBe("frontier");
    expect(resolveProfile(1.0).tier).toBe("frontier");
  });

  it("resolves local tier from truly small model patterns", () => {
    expect(resolveProfile("tinyllama").tier).toBe("local");
    expect(resolveProfile("phi-2").tier).toBe("local");
    expect(resolveProfile("gemma-2b").tier).toBe("local");
    expect(resolveProfile("stablelm").tier).toBe("local");
  });

  it("resolves mid tier from capable local models (>=7B)", () => {
    expect(resolveProfile("ollama:qwen3:14b").tier).toBe("mid");
    expect(resolveProfile("llama-3.3-70b").tier).toBe("mid");
    expect(resolveProfile("mistral-7b").tier).toBe("mid");
    expect(resolveProfile("phi-3-mini").tier).toBe("mid");
    expect(resolveProfile("deepseek-coder").tier).toBe("mid");
    expect(resolveProfile("cogito:14b").tier).toBe("mid");
  });

  it("resolves local tier for very small capable-pattern models (<=3B)", () => {
    expect(resolveProfile("llama-3b").tier).toBe("local");
    expect(resolveProfile("qwen-2b").tier).toBe("local");
  });

  it("resolves mid tier from model name patterns", () => {
    expect(resolveProfile("claude-3-5-haiku-20241022").tier).toBe("mid");
    expect(resolveProfile("gpt-4o-mini").tier).toBe("mid");
    expect(resolveProfile("gemini-2.0-flash").tier).toBe("mid");
  });

  it("resolves large tier from model name patterns", () => {
    expect(resolveProfile("claude-sonnet-4-20250514").tier).toBe("large");
    expect(resolveProfile("gpt-4o").tier).toBe("large");
  });

  it("resolves frontier tier from model name patterns", () => {
    expect(resolveProfile("claude-opus-4-20250514").tier).toBe("frontier");
  });

  it("defaults to mid for unknown models", () => {
    expect(resolveProfile("some-unknown-model").tier).toBe("mid");
  });

  it("applies custom overrides on top of resolved profile", () => {
    const profile = resolveProfile("local", { toolResultMaxChars: 600 });
    expect(profile.tier).toBe("local");
    expect(profile.toolResultMaxChars).toBe(600);
  });
});

describe("resolveProfile — provider-scoped tier resolution", () => {
  it("gemini: routes gemini-2.5-flash to large (not mid via global 'flash' pattern)", () => {
    expect(resolveProfile("gemini-2.5-flash", undefined, "gemini").tier).toBe("large");
    expect(resolveProfile("gemini-2.5-flash-preview", undefined, "gemini").tier).toBe("large");
    expect(resolveProfile("gemini-2.5-flash-lite", undefined, "gemini").tier).toBe("large");
  });

  it("gemini: routes gemini-2.5-pro to frontier", () => {
    expect(resolveProfile("gemini-2.5-pro", undefined, "gemini").tier).toBe("frontier");
    expect(resolveProfile("gemini-2.5-pro-preview", undefined, "gemini").tier).toBe("frontier");
  });

  it("gemini: routes gemini-2.0-flash to mid", () => {
    expect(resolveProfile("gemini-2.0-flash", undefined, "gemini").tier).toBe("mid");
    expect(resolveProfile("gemini-2.0-flash-lite", undefined, "gemini").tier).toBe("mid");
  });

  it("gemini: routes gemini-1.5-pro to large and 1.5-flash to mid", () => {
    expect(resolveProfile("gemini-1.5-pro", undefined, "gemini").tier).toBe("large");
    expect(resolveProfile("gemini-1.5-flash", undefined, "gemini").tier).toBe("mid");
  });

  it("anthropic: correctly routes sonnet and haiku with provider", () => {
    expect(resolveProfile("claude-sonnet-4-20250514", undefined, "anthropic").tier).toBe("large");
    expect(resolveProfile("claude-3-5-haiku-20241022", undefined, "anthropic").tier).toBe("mid");
    expect(resolveProfile("claude-opus-4-20250514", undefined, "anthropic").tier).toBe("frontier");
  });

  it("openai: routes gpt-4o-mini to mid (not large via 'gpt-4o' substring)", () => {
    expect(resolveProfile("gpt-4o-mini", undefined, "openai").tier).toBe("mid");
    expect(resolveProfile("gpt-4o", undefined, "openai").tier).toBe("large");
    expect(resolveProfile("gpt-4o-audio-preview", undefined, "openai").tier).toBe("large");
  });

  it("openai: routes o1 and o3 to frontier", () => {
    expect(resolveProfile("o1", undefined, "openai").tier).toBe("frontier");
    expect(resolveProfile("o3-mini", undefined, "openai").tier).toBe("frontier");
    expect(resolveProfile("o4-mini", undefined, "openai").tier).toBe("frontier");
  });

  it("ollama: always routes to mid regardless of substrings like 'flash' or 'mini'", () => {
    expect(resolveProfile("cogito:14b", undefined, "ollama").tier).toBe("mid");
    expect(resolveProfile("gemma4:e4b", undefined, "ollama").tier).toBe("mid");
    expect(resolveProfile("llama-flash-mini", undefined, "ollama").tier).toBe("mid");
  });

  // W2b: the ollama `/(\d+)b/` size heuristic is DELETED (plan 2.1 — the
  // Capability registry is the single tier arbiter; the regex overriding it
  // for every >=4B tag and mis-reading "1.7b" as "7b" was the bug). On the
  // regex-only resolveProfile path, unregistered ollama tags now take the
  // conservative mid default (LOCAL_PATTERNS still names truly-small models);
  // real builder flows get the measured tier from the probe row via
  // resolveProfileWithWindow (see registry-first-tiering.test.ts).
  it("ollama: unregistered tags default to mid — size-regex (<=3B → local) is gone", () => {
    expect(resolveProfile("tinyllama:1b", undefined, "ollama").tier).toBe("local");
    expect(resolveProfile("qwen:2b", undefined, "ollama").tier).toBe("mid");
    expect(resolveProfile("qwen:3b", undefined, "ollama").tier).toBe("mid");
  });

  it("unknown provider falls through to global patterns unchanged", () => {
    expect(resolveProfile("gemini-2.0-flash", undefined, "litellm").tier).toBe("mid");
    expect(resolveProfile("claude-opus-4-20250514", undefined, "litellm").tier).toBe("frontier");
  });

  it("no-provider path still works (backward compatibility)", () => {
    expect(resolveProfile("gpt-4o-mini").tier).toBe("mid");
    expect(resolveProfile("claude-sonnet-4-20250514").tier).toBe("large");
    expect(resolveProfile("gemini-2.0-flash").tier).toBe("mid");
  });
});
