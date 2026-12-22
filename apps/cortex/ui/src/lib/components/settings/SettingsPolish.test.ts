// Run: bun run repo test apps/cortex/ui/src/lib/components/settings/SettingsPolish.test.ts
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { renderComponent } from "../kit/test-render.js";

const DIR = import.meta.dir;

describe("Settings visual polish (Item 225)", () => {
  test("SettingsModelLink renders a cohesive bordered secondary link button", async () => {
    const html = await renderComponent(join(DIR, "SettingsModelLink.svelte"), {
      href: "/models?provider=anthropic",
      label: "Models",
      ariaLabel: "Anthropic models",
    });
    expect(html).toContain('data-testid="settings-model-link"');
    expect(html).toContain('href="/models?provider=anthropic"');
    expect(html).toContain('aria-label="Anthropic models"');
    expect(html).toContain("Models");
  });

  test("OllamaEndpointRow places Apply inline with the input and presets on the row underneath", () => {
    const src = readFileSync(join(DIR, "OllamaEndpointRow.svelte"), "utf8");
    expect(src).toContain("ep-input-row");
    expect(src).toContain("SettingsModelLink");
    const inputRowIdx = src.indexOf('class="ep-input-row"');
    const actsIdx = src.indexOf('class="acts"');
    const applyIdx = src.indexOf('"Apply"', inputRowIdx);
    expect(inputRowIdx).toBeGreaterThan(-1);
    expect(actsIdx).toBeGreaterThan(inputRowIdx);
    expect(applyIdx).toBeGreaterThan(inputRowIdx);
    expect(applyIdx).toBeLessThan(actsIdx);
  });

  test("Defaults, OllamaEndpointRow, and ProviderKeysPanel all share SettingsModelLink", () => {
    const settingsPage = readFileSync(resolve(DIR, "../../../routes/settings/+page.svelte"), "utf8");
    const providerKeys = readFileSync(join(DIR, "ProviderKeysPanel.svelte"), "utf8");
    const ollamaRow = readFileSync(join(DIR, "OllamaEndpointRow.svelte"), "utf8");

    expect(settingsPage).toContain("SettingsModelLink");
    expect(settingsPage).not.toContain('class="st-link"');
    expect(providerKeys).toContain("SettingsModelLink");
    expect(providerKeys).not.toContain('class="pk-link"');
    expect(ollamaRow).toContain("SettingsModelLink");
    expect(ollamaRow).not.toContain('class="ep-link"');
  });
});
