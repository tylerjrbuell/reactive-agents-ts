// Run: bun test packages/reasoning/tests/structured-output/classify-tool-relevance.test.ts --timeout 15000
import { Effect } from "effect";
import { describe, it, expect } from "bun:test";
import { classifyToolRelevance } from "../../src/index.js";
import type { ToolSummary } from "../../src/index.js";

const tools: ToolSummary[] = [
  { name: "http-get", description: "HTTP GET request", parameters: [] },
  { name: "web-search", description: "Search the web", parameters: [] },
  { name: "file-write", description: "Write a file", parameters: [] },
  { name: "recall", description: "Working memory", parameters: [] },
];

describe("classifyToolRelevance (deprecated no-op compatibility export)", () => {
  it("returns empty required, relevant, and requiredToolQuantities without LLMService", async () => {
    const result = await Effect.runPromise(
      classifyToolRelevance({
        taskDescription: "Search for BTC prices, fetch URLs, and save to report.md",
        availableTools: tools,
      }),
    );

    expect(result).toEqual({
      required: [],
      relevant: [],
      requiredToolQuantities: {},
    });
  });

  it("handles empty availableTools", async () => {
    const result = await Effect.runPromise(
      classifyToolRelevance({
        taskDescription: "Hello",
        availableTools: [],
      }),
    );

    expect(result).toEqual({
      required: [],
      relevant: [],
      requiredToolQuantities: {},
    });
  });
});
