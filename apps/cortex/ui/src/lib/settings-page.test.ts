import { describe, expect, test } from "bun:test";
import { aboutVersionsOf, keyBadgesOf, keyEnvOf, savePatchOf, SETTINGS_SECTIONS } from "./settings-page.js";

describe("aboutVersionsOf", () => {
  test("reads cortex, commit and framework versions", () => {
    expect(aboutVersionsOf({ version: "0.18.0", cortexVersion: "0.18.0", commit: "abc1234", frameworkVersion: "0.18.0" })).toEqual({
      cortex: "v0.18.0",
      commit: "abc1234",
      framework: "v0.18.0",
    });
  });
  test("older servers send only version", () => {
    expect(aboutVersionsOf({ version: "0.10.6" })).toEqual({ cortex: "v0.10.6", commit: null, framework: null });
    expect(aboutVersionsOf(null)).toEqual({ cortex: null, commit: null, framework: null });
  });
});
import { DEFAULTS } from "./stores/settings.js";

describe("settings page", () => {
  test("sections follow the mockup order, with Appearance and About", () => {
    expect(SETTINGS_SECTIONS.map((s) => s.label)).toEqual([
      "Defaults",
      "Providers",
      "Web search",
      "Voice",
      "Notifications",
      "Budgets",
      "Appearance",
      "Storage",
      "Developer",
      "About",
    ]);
  });

  test("key badges: found keys first, missing ones say so, unreported ones are left out", () => {
    expect(keyBadgesOf({ anthropic: "missing", openai: "ok" })).toEqual([
      { key: "openai", tone: "ok", text: "OpenAI" },
      { key: "anthropic", tone: "bad", text: "Anthropic missing" },
    ]);
    expect(keyBadgesOf({})).toEqual([]);
  });

  test("keyEnvOf names the variable for keyed providers only", () => {
    expect(keyEnvOf("anthropic")).toBe("ANTHROPIC_API_KEY");
    expect(keyEnvOf("ollama")).toBeUndefined();
  });

  test("Save never writes immediate-apply keys (theme, motion, seenOnboarding, lastSeenVersion)", () => {
    const patch = savePatchOf({
      ...DEFAULTS,
      theme: "light",
      motion: "reduce",
      seenOnboarding: true,
      lastSeenVersion: "0.22.0",
      defaultModel: "m",
    });
    expect("theme" in patch).toBe(false);
    expect("motion" in patch).toBe(false);
    expect("seenOnboarding" in patch).toBe(false);
    expect("lastSeenVersion" in patch).toBe(false);
    expect(patch.defaultModel).toBe("m");
  });
});
