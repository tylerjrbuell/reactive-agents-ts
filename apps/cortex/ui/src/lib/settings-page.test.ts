import { describe, expect, test } from "bun:test";
import {
  aboutVersionsOf,
  formatPrunedRunsToast,
  keyBadgesOf,
  keyEnvOf,
  pruneRunsPayload,
  savePatchOf,
  SETTINGS_SECTIONS,
} from "./settings-page.js";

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
      "Trust rules",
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

  test("pruneRunsPayload converts retention days to olderThanHours", () => {
    expect(pruneRunsPayload(7)).toEqual({ olderThanHours: 168 });
    expect(pruneRunsPayload(1)).toEqual({ olderThanHours: 24 });
    expect(pruneRunsPayload(0)).toEqual({ olderThanHours: 24 });
  });

  test("formatPrunedRunsToast reads deleted count with proper pluralization and never shows undefined", () => {
    expect(formatPrunedRunsToast({ ok: true, deleted: 0 })).toBe("No old runs to prune");
    expect(formatPrunedRunsToast({ ok: true, deleted: 1 })).toBe("Pruned 1 old run");
    expect(formatPrunedRunsToast({ ok: true, deleted: 5 })).toBe("Pruned 5 old runs");
    expect(formatPrunedRunsToast({})).toBe("No old runs to prune");
    expect(formatPrunedRunsToast(null)).toBe("No old runs to prune");
  });
});
