import { describe, it, expect } from "bun:test";
import { createToolCallResolver } from "../../src/tool-calling/resolver.js";
import { NativeFCStrategy } from "../../src/tool-calling/native-fc-strategy.js";
import type { ProviderCapabilities } from "@reactive-agents/llm-provider";

describe("createToolCallResolver", () => {
  it("returns NativeFCStrategy when supportsToolCalling is true", () => {
    const caps: ProviderCapabilities = {
      supportsToolCalling: true,
      supportsStreaming: true,
      supportsStructuredOutput: false,
      supportsLogprobs: false,
    };
    const resolver = createToolCallResolver(caps);
    expect(resolver).toBeInstanceOf(NativeFCStrategy);
  });

  // N2 follow-up: the one resolver serves the native-FC and text-parse routes,
  // so a provider without native tool calling still gets it (total, never throws).
  it("returns NativeFCStrategy when the provider has no native tool calling", () => {
    const caps: ProviderCapabilities = {
      supportsToolCalling: false,
      supportsStreaming: true,
      supportsStructuredOutput: false,
      supportsLogprobs: false,
    };
    expect(createToolCallResolver(caps)).toBeInstanceOf(NativeFCStrategy);
  });
});
