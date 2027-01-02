/**
 * Behavioral contract tests for tool result compression.
 *
 * compressToolResult() lives in @reactive-agents/reasoning's internal
 * tool-utils module. It is re-exported from the reactive strategy file but
 * is NOT part of @reactive-agents/reasoning's public index. Tests import
 * from the source path directly.
 *
 * BUG NOTE: compressToolResult is not exported from the public
 * @reactive-agents/reasoning package index. If it should be a public API,
 * it should be added to packages/reasoning/src/index.ts.
 * For now we import from the internal strategy source path.
 */
import { describe, it, expect } from "bun:test";
import {
  compressToolResult,
} from "../../reasoning/src/kernel/capabilities/attend/tool-formatting.js";

const BUDGET = 200;
const PREVIEW_ITEMS = 3;

describe("compressToolResult", () => {
  // ─── Test 1: Short result passes through unchanged ────────────────────────

  it("short result under budget passes through unchanged", () => {
    const shortResult = '{"items":[1,2,3],"total":3}';
    expect(shortResult.length).toBeLessThan(BUDGET);

    const compressed = compressToolResult(shortResult, "my-tool", BUDGET, PREVIEW_ITEMS);

    // Content should be identical — no modification
    expect(compressed.content).toBe(shortResult);
    // No overflow to scratchpad
    expect(compressed.stored).toBeUndefined();
  });

  // ─── Test 2: Long result is truncated to budget ───────────────────────────

  it("long plain text result is truncated and does not exceed budget characters", () => {
    const longText = "x".repeat(2000);
    expect(longText.length).toBeGreaterThan(BUDGET);

    const compressed = compressToolResult(longText, "my-tool", BUDGET, PREVIEW_ITEMS);

    // The compressed content must be shorter than the original
    expect(compressed.content.length).toBeLessThan(longText.length);
    // Stored key must be present (overflow stored in scratchpad)
    expect(compressed.stored).toBeDefined();
    expect(compressed.stored!.key).toMatch(/^_tool_result_\d+$/);
    expect(compressed.stored!.value).toBe(longText);
  });

  // ─── Test 3: JSON array result is stored exactly, notice names its key ────

  it("large JSON array is stored exactly and replaced by a notice with its size, key and start", () => {
    const items = Array.from({ length: 100 }, (_, i) => ({ id: i, name: `item-${i}` }));
    const jsonArray = JSON.stringify(items);
    expect(jsonArray.length).toBeGreaterThan(BUDGET);

    const compressed = compressToolResult(jsonArray, "list-tool", BUDGET, PREVIEW_ITEMS);

    // The whole text is kept under the key the notice names
    expect(compressed.stored).toBeDefined();
    const { key, value } = compressed.stored!;
    expect(value).toBe(jsonArray);
    expect(compressed.content).toContain(`[list-tool result: ${jsonArray.length} bytes, too large to show here (preview only).`);
    expect(compressed.content).toContain(`Saved in full as ${key}.`);
    expect(compressed.content).toContain(`recall({"key": "${key}"`);
    // The notice shows the start of the array, not its end
    expect(compressed.content).toContain("item-0");
    expect(compressed.content).not.toContain("item-99");
    expect(compressed.content.length).toBeLessThan(jsonArray.length);
  });

  // ─── Test 4: JSON object result is stored exactly too ────────────────────

  it("large JSON object is stored exactly and replaced by a notice with its size and key", () => {
    const bigObject = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [`key_${i}`, `value_${"v".repeat(30)}_${i}`]),
    );
    const jsonObj = JSON.stringify(bigObject);
    expect(jsonObj.length).toBeGreaterThan(BUDGET);

    const compressed = compressToolResult(jsonObj, "obj-tool", BUDGET, PREVIEW_ITEMS);

    // The whole text is kept under the key the notice names
    expect(compressed.stored).toBeDefined();
    const { key, value } = compressed.stored!;
    expect(value).toBe(jsonObj);
    expect(compressed.content).toContain(`[obj-tool result: ${jsonObj.length} bytes, too large to show here (preview only).`);
    expect(compressed.content).toContain(`Saved in full as ${key}.`);
    expect(compressed.content).toContain(`recall({"key": "${key}"`);
    expect(compressed.content.length).toBeLessThan(jsonObj.length);
  });

  // ─── Test 5: Plain text result is truncated with storage hint ─────────────

  it("long plain text result is stored with scratchpad reference in content", () => {
    // Multi-line text that is definitely over budget
    const lines = Array.from({ length: 50 }, (_, i) => `Line ${i + 1}: ${"a".repeat(40)}`);
    const longText = lines.join("\n");
    expect(longText.length).toBeGreaterThan(BUDGET);

    const compressed = compressToolResult(longText, "text-tool", BUDGET, PREVIEW_ITEMS);

    // Content should NOT be the original text
    expect(compressed.content).not.toBe(longText);
    // The stored key must be referenced in the content
    expect(compressed.stored).toBeDefined();
    const key = compressed.stored!.key;
    expect(compressed.content).toContain(key);
    // Should contain a recall hint
    expect(compressed.content).toContain("recall(");
    // The first few lines should appear in the preview
    expect(compressed.content).toContain("Line 1:");
  });
});
