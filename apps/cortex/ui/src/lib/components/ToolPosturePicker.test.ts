// Run: bun run repo test apps/cortex/ui/src/lib/components/ToolPosturePicker.test.ts
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const pickerSrc = readFileSync(resolve(import.meta.dir, "ToolPosturePicker.svelte"), "utf8");
const quickBarSrc = readFileSync(resolve(import.meta.dir, "ChatQuickBar.svelte"), "utf8");

describe("ToolPosturePicker compact popover in ChatQuickBar", () => {
  it("uses fixed positioning so ChatQuickBar overflow-x:auto never clips the popover", () => {
    expect(quickBarSrc).toContain("ToolPosturePicker");
    expect(pickerSrc).toContain("computePosturePopoverPosition");
    expect(pickerSrc).toMatch(/\.posture-popover\s*\{[^}]*position:\s*fixed;/s);
    expect(pickerSrc).toMatch(/\.posture-pop-wrap\s*\{[^}]*flex-shrink:\s*0;/s);
  }, 15000);
});
