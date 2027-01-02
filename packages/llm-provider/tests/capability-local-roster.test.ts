// Run: bun test packages/llm-provider/tests/capability-local-roster.test.ts --timeout 15000
//
// Local-model campaign roster (2026-11-13): every tag must resolve through the
// static table (no fallback) so bench preflight does not mark them INCONCLUSIVE.
import { describe, it, expect } from "bun:test";
import { resolveCapability } from "../src/capability-resolver.js";
import { STATIC_CAPABILITIES } from "../src/capability.js";

const ROSTER = [
  "llama3.1:latest",
  "llama3.2:3b",
  "gemma4:e4b",
  "gemma4:12b",
  "granite4:tiny-h",
  "granite3.3:latest",
  "qwen2.5:14b",
  "deepseek-r1:14b",
  "mimo-v2.6:latest",
  "ornith:latest",
  "phi4-mini-reasoning:latest",
  "gpt-oss:latest",
] as const;

describe("local-model campaign roster capabilities", () => {
  for (const tag of ROSTER) {
    it(`ollama/${tag} resolves from the static table`, () => {
      const cap = resolveCapability("ollama", tag);
      expect(cap.source).toBe("static-table");
      expect(cap.model).toBe(tag);
      expect(cap.toolCallDialect).toBe("native-fc");
      expect(cap.recommendedNumCtx).toBeLessThanOrEqual(32_768);
      expect(cap.recommendedNumCtx).toBeLessThanOrEqual(cap.maxContextTokens);
    });
  }
});

describe("thinking-model maxOutputTokens alignment", () => {
  it("every static capability row with supportsThinkingMode === true has maxOutputTokens >= 8192", () => {
    const underCapped = Object.entries(STATIC_CAPABILITIES)
      .filter(([, cap]) => cap.supportsThinkingMode && cap.maxOutputTokens < 8192)
      .map(([key, cap]) => `${key}:${cap.maxOutputTokens}`);
    expect(underCapped).toEqual([]);
  });

  it("local thinking models (mimo-v2.6, 27b thinking rows, qwen3) resolve maxOutputTokens === 8192", () => {
    const thinkingModels = [
      "mimo-v2.6:latest",
      "bonsai-2:27b",
      "qwen3.8:27b",
      "gemma4:26b",
      "gemma4:e4b",
      "gemma4:12b",
      "deepseek-r1:14b",
      "ornith:latest",
      "gpt-oss:latest",
      "qwen3:14b",
      "qwen3:4b",
    ] as const;
    for (const model of thinkingModels) {
      const cap = resolveCapability("ollama", model);
      expect(cap.supportsThinkingMode).toBe(true);
      expect(cap.maxOutputTokens).toBe(8192);
    }
  });

  it("non-thinking local rows remain at 4096 and explicit cache overrides stay untouched", () => {
    for (const model of ["llama3.1:latest", "cogito:14b", "qwen2.5:14b", "qwen3.5:latest"] as const) {
      const cap = resolveCapability("ollama", model);
      expect(cap.supportsThinkingMode).toBe(false);
      expect(cap.maxOutputTokens).toBe(4096);
    }

    const customCached = {
      ...resolveCapability("ollama", "mimo-v2.6:latest"),
      maxOutputTokens: 2048,
      source: "probe" as const,
    };
    const resolved = resolveCapability("ollama", "mimo-v2.6:latest", {
      cache: {
        loadCapability: () => customCached,
        saveCapability: () => {},
      },
    });
    expect(resolved.maxOutputTokens).toBe(2048);
  });
});
