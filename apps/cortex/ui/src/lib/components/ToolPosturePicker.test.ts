// Run: bun run repo test apps/cortex/ui/src/lib/components/ToolPosturePicker.test.ts
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const pickerSrc = readFileSync(resolve(import.meta.dir, "ToolPosturePicker.svelte"), "utf8");
const quickBarSrc = readFileSync(resolve(import.meta.dir, "ChatQuickBar.svelte"), "utf8");
const settingsPageSrc = readFileSync(resolve(import.meta.dir, "../../routes/settings/+page.svelte"), "utf8");
const createModalSrc = readFileSync(resolve(import.meta.dir, "autonomics/CreateAutonomicModal.svelte"), "utf8");

describe("ToolPosturePicker compact popover in ChatQuickBar", () => {
  it("uses fixed positioning so ChatQuickBar overflow-x:auto never clips the popover", () => {
    expect(quickBarSrc).toContain("ToolPosturePicker");
    expect(pickerSrc).toContain("computePosturePopoverPosition");
    expect(pickerSrc).toMatch(/\.posture-popover\s*\{[^}]*position:\s*fixed;/s);
    expect(pickerSrc).toMatch(/\.posture-pop-wrap\s*\{[^}]*flex-shrink:\s*0;/s);
  }, 15000);
  it("prevents provider/model pills from squeezing or wrapping onto 2 lines at narrow widths", () => {
    expect(quickBarSrc).toMatch(/\.combo\s*\{[^}]*flex:\s*0\s+0\s+auto;/s);
    expect(quickBarSrc).toMatch(/\.combo\s*\{[^}]*white-space:\s*nowrap;/s);
    expect(quickBarSrc).toMatch(/\.seg\s*\{[^}]*flex-shrink:\s*0;[^}]*white-space:\s*nowrap;/s);
    expect(quickBarSrc).toMatch(/\.txt\s*\{[^}]*white-space:\s*nowrap;/s);
  }, 15000);
  it("renders all canonical postures via TOOL_POSTURE_OPTIONS and wires Settings default inheritance", () => {
    expect(pickerSrc).toContain("TOOL_POSTURE_OPTIONS");
    expect(pickerSrc).toContain("opt.shortLabel");
    expect(pickerSrc).toContain("opt.tooltip");
    expect(settingsPageSrc).toContain("settings-default-posture");
    expect(settingsPageSrc).toContain("localSettings.defaultToolPosture");
    expect(createModalSrc).toContain("getDefaultToolPosture");
  }, 15000);
});
