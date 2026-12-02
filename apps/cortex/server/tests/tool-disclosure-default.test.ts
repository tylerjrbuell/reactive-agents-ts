/**
 * The per-model tool disclosure default Cortex shows (`/api/models/:provider` `disclosureDefault`)
 * is the framework's own answer: auto on local and mid tiers, discover on large and frontier.
 */
import { describe, expect, it } from "bun:test";
import { CONTEXT_PROFILES, defaultToolDisclosureMode, resolveProfile } from "@reactive-agents/reasoning";
import { toolDisclosureDefaultFor } from "../services/tool-disclosure-default.js";

describe("toolDisclosureDefaultFor", () => {
  it("matches the framework resolver for every tier", () => {
    for (const tier of ["local", "mid", "large", "frontier"] as const) {
      const framework = defaultToolDisclosureMode({ tier });
      const expected = framework === "full" ? "all" : framework === "discover" ? "discover" : "auto";
      expect(expected).toBe(CONTEXT_PROFILES[tier].toolDisclosureMode === "auto" ? "auto" : "discover");
    }
  });

  it("follows the model's tier: a frontier model defaults to discover, a local one to auto", () => {
    const tierOf = (model: string, provider: string) => resolveProfile(model, undefined, provider).tier;
    const frontier = tierOf("claude-opus-4-5", "anthropic");
    expect(["large", "frontier"]).toContain(frontier);
    expect(toolDisclosureDefaultFor("anthropic", "claude-opus-4-5")).toBe("discover");
    expect(tierOf("tinyllama", "ollama")).toBe("local");
    expect(toolDisclosureDefaultFor("ollama", "tinyllama")).toBe("auto");
    expect(toolDisclosureDefaultFor("ollama", "llama3.2:3b")).toBe("auto");
  });
});
