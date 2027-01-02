// Run: bun run repo test packages/reasoning/tests/kernel/observation-fidelity-r1.test.ts
//
// Observation fidelity: a result that fits is passed on byte for byte, whatever
// its shape (a file-read or grep envelope included), and the CONTEXT_PROFILES
// tier caps stay monotone.
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { TIER_TOOL_RESULT_PRESERVE } from "@reactive-agents/core";
import { toolResultBudget } from "../../src/assembly/capability.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import { compressToolResult } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import { executeNativeToolCall } from "../../src/kernel/capabilities/act/tool-execution.js";

const sourceLines = (count: number): string =>
  Array.from({ length: count }, (_, i) => `${String(i + 1).padStart(6)}\texport const fn_${i} = (s: string) => s.trim();`).join("\n");

const ENVELOPES: Readonly<Record<string, unknown>> = {
  "file-read": { content: sourceLines(155), startLine: 1, endLine: 155, totalLines: 155, continues: false, path: "/repo/src/example.ts" },
  grep: {
    matches: Array.from({ length: 25 }, (_, i) => ({ file: `src/mod-${i}.ts`, line: i + 10, text: `export function handler_${i}() {}` })),
    totalMatches: 25,
    filesScanned: 42,
    truncated: false,
  },
  "list-directory": {
    root: "/repo",
    path: "/repo/src",
    entries: Array.from({ length: 20 }, (_, i) => ({ name: `file-${i}.ts`, type: "file", bytes: 1000 + i })),
  },
};

describe("HIL R1: observation fidelity & monotone tier caps", () => {
  it("compressToolResult returns a fitting result as the same string, for every envelope", () => {
    for (const [tool, envelope] of Object.entries(ENVELOPES)) {
      const raw = JSON.stringify(envelope);
      expect(compressToolResult(raw, tool, toolResultBudget(32_768))).toEqual({ content: raw });
    }
  });

  it("a long plain-text result keeps every line and every character of a long line", async () => {
    const text = [
      ...Array.from({ length: 100 }, (_, i) => `## Section ${i}: run \`gh issue list --json number --limit 50\``),
      "b".repeat(5000),
    ].join("\n");
    const out = await Effect.runPromise(
      executeNativeToolCall(
        { execute: () => Effect.succeed({ success: true, result: text }), getTool: () => Effect.succeed({ parameters: [] }), listTools: () => Effect.succeed([]) },
        { id: "c1", name: "custom-fetch", arguments: {} },
        "agent-1",
        "sess-1",
        { compression: { budget: toolResultBudget(16_384) }, scratchpad: new Map<string, string>() },
      ),
    );
    expect(out.content).toBe(text);
    expect(out.storedKey).toBeUndefined();
  });

  it("CONTEXT_PROFILES: local(3000,20) <= mid(6000,40) <= large(12000,80) <= frontier(20000,120), in lockstep with core", () => {
    const expected = {
      local: { chars: 3000, items: 20 },
      mid: { chars: 6000, items: 40 },
      large: { chars: 12000, items: 80 },
      frontier: { chars: 20000, items: 120 },
    } as const;
    const tiers = ["local", "mid", "large", "frontier"] as const;
    for (const tier of tiers) {
      expect(CONTEXT_PROFILES[tier].toolResultMaxChars).toBe(expected[tier].chars);
      expect(CONTEXT_PROFILES[tier].toolResultPreviewItems).toBe(expected[tier].items);
      expect(TIER_TOOL_RESULT_PRESERVE[tier]).toBe(expected[tier].chars);
    }
    for (let i = 1; i < tiers.length; i++) {
      const prev = CONTEXT_PROFILES[tiers[i - 1]!];
      const curr = CONTEXT_PROFILES[tiers[i]!];
      expect(curr.toolResultMaxChars).toBeGreaterThanOrEqual(prev.toolResultMaxChars);
      expect(curr.toolResultPreviewItems).toBeGreaterThanOrEqual(prev.toolResultPreviewItems);
    }
  });
});
