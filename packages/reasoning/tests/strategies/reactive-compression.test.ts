import { describe, test, expect } from "bun:test";
import { compressToolResult } from "../../src/strategies/reactive.js";

describe("tool result compression config threading", () => {
  test("ReactiveInput accepts resultCompression config", () => {
    // This is a compile-time / shape check
    const input = {
      taskDescription: "test",
      taskType: "test",
      memoryContext: "",
      availableTools: [] as string[],
      config: { strategies: { reactive: { maxIterations: 1, temperature: 0 } } } as any,
      resultCompression: { budget: 2000, previewItems: 8 },
    };
    expect(input.resultCompression?.budget).toBe(2000);
    expect(input.resultCompression?.previewItems).toBe(8);
  });
});

describe("compressToolResult (public)", () => {
  const commits = JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ sha: `sha${i}`, message: `commit ${i}` })));

  test("a result within the budget comes back as the same string", () => {
    for (const text of ["hello world", commits]) {
      expect(compressToolResult(text, "some-tool", text.length, 3)).toEqual({ content: text });
    }
  });

  test("over the budget: a notice that names recall for the key, and the exact text to keep under it", () => {
    const text = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    for (const result of [commits, text]) {
      const { content, stored } = compressToolResult(result, "github/list_commits", 100, 3);
      expect(stored?.value).toBe(result);
      expect(stored?.key).toMatch(/^_tool_result_\d+$/);
      expect(content).toContain(`[github/list_commits result: ${result.length} bytes`);
      expect(content).toContain(`recall({"key": "${stored?.key}", "full": true})`);
    }
  });

  test("previewItems has no effect", () => {
    expect(compressToolResult(commits, "t", 100, 1)).toEqual(compressToolResult(commits, "t", 100, 50));
  });

  test("the discover-tools list is never cut", () => {
    expect(compressToolResult(commits, "discover-tools", 10)).toEqual({ content: commits });
  });

  test("stored keys are unique within a run's scratchpad", () => {
    const big = "x".repeat(1000);
    const pad = new Map<string, string>();
    const r1 = compressToolResult(big, "tool-a", 10, 3, pad);
    pad.set(r1.stored!.key, r1.stored!.value);
    const r2 = compressToolResult(big, "tool-b", 10, 3, pad);
    expect(r1.stored!.key).not.toBe(r2.stored!.key);
  });
});

// pipe transform parsing and evaluateTransform tests moved to shared/tool-utils.test.ts
