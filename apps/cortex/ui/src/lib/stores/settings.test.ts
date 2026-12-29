import { describe, it, expect } from "bun:test";
import { DEFAULTS, mergeSettings, settings, type CortexSettings } from "./settings.js";
import { syncAfterSettingsToolCall } from "./chat-stream.js";
import { FAST_OLLAMA_MODEL_HELP, fastOllamaModelWarning } from "../fast-ollama-model.js";

describe("CortexSettings", () => {
  it("DEFAULTS includes theme for layout / persisted UI preference", () => {
    expect(DEFAULTS.theme).toBe("dark");
  });

  it("CortexSettings type includes theme (compile-time shape for +layout applyTheme)", () => {
    const row: CortexSettings = { ...DEFAULTS };
    expect(row.theme).toBe(DEFAULTS.theme);
  });

  it("DEFAULTS includes ollamaEndpoint for ChatSessionList / Ollama model fetch", () => {
    expect(typeof DEFAULTS.ollamaEndpoint).toBe("string");
  });

  it("fastOllamaModel defaults to empty, merges from server, and ignores non-strings", () => {
    expect(DEFAULTS.fastOllamaModel).toBe("");
    expect(mergeSettings(DEFAULTS, { fastOllamaModel: "qwen3:4b" }).fastOllamaModel).toBe("qwen3:4b");
    expect(mergeSettings({ ...DEFAULTS, fastOllamaModel: "nimble" }, { fastOllamaModel: 42 }).fastOllamaModel).toBe("nimble");
  });

  it("the Settings page has the fast Ollama model input", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../../routes/settings/+page.svelte", import.meta.url), "utf8");
    expect(src).toContain("localSettings.fastOllamaModel");
    expect(src).toContain("settings-fast-ollama-model");
  });

  it("fast Ollama model copy and validation match the server judgment fallback", () => {
    for (const ok of ["", "  ", "nimble", "clef-flash", "acme/Clef:latest"]) {
      expect(fastOllamaModelWarning(ok)).toBeNull();
    }
    // The server's decision endpoint rejects general chat models; the placeholder must not suggest one.
    expect(fastOllamaModelWarning("qwen3:4b")).toContain("not a System-1 decision model");
    expect(FAST_OLLAMA_MODEL_HELP).not.toContain("qwen3");
    // Explicit value beats a TypeSafe key on the server, so the copy must not say "when no key".
    expect(FAST_OLLAMA_MODEL_HELP).not.toContain("when no TypeSafe key");
  });

  it("DEFAULTS enables UI tooltips (opt-out in settings)", () => {
    expect(DEFAULTS.tooltipsEnabled).toBe(true);
  });

  it("DEFAULTS includes defaultToolPosture and mergeSettings validates all 5 canonical postures", () => {
    expect(DEFAULTS.defaultToolPosture).toBe("auto");
    for (const p of ["read-only", "require-approval", "edits-only", "auto", "answer-for-me", "explicit"] as const) {
      expect(mergeSettings(DEFAULTS, { defaultToolPosture: p }).defaultToolPosture).toBe(p);
    }
    expect(mergeSettings(DEFAULTS, { defaultToolPosture: "bogus" }).defaultToolPosture).toBe("auto");
  });

  it("verifyCommand defaults to none, merges from the server, and ignores non-strings", () => {
    expect(DEFAULTS.verifyCommand).toBe("");
    expect(mergeSettings(DEFAULTS, { verifyCommand: "bun test" }).verifyCommand).toBe("bun test");
    expect(mergeSettings({ ...DEFAULTS, verifyCommand: "tsc --noEmit" }, { verifyCommand: 7 }).verifyCommand).toBe("tsc --noEmit");
  });

  it("the Settings page has the verify command input with its placeholder", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../../routes/settings/+page.svelte", import.meta.url), "utf8");
    expect(src).toContain("localSettings.verifyCommand");
    expect(src).toContain("e.g. bun test or tsc --noEmit");
    expect(src).toContain("exit gate");
  });

  it("DEFAULTS marks onboarding unseen and lastSeenVersion null", () => {
    expect(DEFAULTS.seenOnboarding).toBe(false);
    expect(DEFAULTS.lastSeenVersion).toBeNull();
  });

  it("mergeSettings validates and clamps untrusted preference payloads", () => {
    const merged = mergeSettings(DEFAULTS, {
      theme: "light",
      motion: "reduce",
      defaultProvider: "ollama",
      defaultModel: "qwen3:4b",
      notificationLevel: "failures",
      notificationsEnabled: true,
      runRetentionDays: 999,
      debugMode: true,
      tooltipsEnabled: false,
      seenOnboarding: true,
      lastSeenVersion: "0.22.0",
    });
    expect(merged.theme).toBe("light");
    expect(merged.motion).toBe("reduce");
    expect(merged.defaultProvider).toBe("ollama");
    expect(merged.defaultModel).toBe("qwen3:4b");
    expect(merged.notificationLevel).toBe("failures");
    expect(merged.notificationsEnabled).toBe(true);
    expect(merged.runRetentionDays).toBe(90);
    expect(merged.debugMode).toBe(true);
    expect(merged.tooltipsEnabled).toBe(false);
    expect(merged.seenOnboarding).toBe(true);
    expect(merged.lastSeenVersion).toBe("0.22.0");

    // Explicit null clears lastSeenVersion
    const cleared = mergeSettings(merged, { lastSeenVersion: null });
    expect(cleared.lastSeenVersion).toBeNull();

    // Unknown theme / level / bad types safely keep base values
    const fallback = mergeSettings(merged, { theme: "purple", notificationLevel: "loud", debugMode: "yes" });
    expect(fallback.theme).toBe("dark"); // parseTheme falls back to dark
    expect(fallback.notificationLevel).toBe("failures");
    expect(fallback.debugMode).toBe(true);
  });

  it("syncFromServer hydrates preferences from /api/preferences and falls back cleanly on error", async () => {
    const mockFetch = (async () =>
      new Response(
        JSON.stringify({
          persisted: true,
          preferences: { ...DEFAULTS, theme: "light", defaultProvider: "ollama", defaultModel: "qwen3:8b" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const synced = await settings.syncFromServer(mockFetch);
    expect(synced.theme).toBe("light");
    expect(synced.defaultProvider).toBe("ollama");
    expect(synced.defaultModel).toBe("qwen3:8b");

    const failingFetch = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const stillLocal = await settings.syncFromServer(failingFetch);
    expect(stillLocal.theme).toBe("light");
  });

  it("syncAfterSettingsToolCall refreshes preferences and budgets only on success", () => {
    let prefCalls = 0;
    let budgetCalls = 0;
    const deps = {
      syncPreferences: () => {
        prefCalls += 1;
      },
      syncBudgets: () => {
        budgetCalls += 1;
      },
    };
    syncAfterSettingsToolCall("update_cortex_preference", false, deps);
    syncAfterSettingsToolCall("update_budget_limit", false, deps);
    expect(prefCalls).toBe(0);
    expect(budgetCalls).toBe(0);

    syncAfterSettingsToolCall("update_cortex_preference", true, deps);
    syncAfterSettingsToolCall("update_budget_limit", true, deps);
    expect(prefCalls).toBe(1);
    expect(budgetCalls).toBe(1);

    syncAfterSettingsToolCall("list_runs", true, deps);
    expect(prefCalls).toBe(1);
    expect(budgetCalls).toBe(1);
  });
});
