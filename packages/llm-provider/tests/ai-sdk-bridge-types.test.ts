/**
 * Type pin: a real `LanguageModelV2` from `@ai-sdk/provider` (spec v2) is
 * assignable to the bridge's structural `AiSdkLanguageModel`, and its stream
 * parts and usage flow through the bridge types. A spec change that breaks the
 * bridge fails `typecheck` here, not at a user's call site.
 */
import { describe, expect, it } from "bun:test";
import type { LanguageModelV2 } from "@ai-sdk/provider";
import type { AiSdkLanguageModel } from "../src/providers/ai-sdk-messages.js";

const accepts = (_model: AiSdkLanguageModel): void => {};

describe("ai-sdk bridge types", () => {
  it("accepts a real LanguageModelV2", () => {
    // Compile-time assertion: the body type-checks, and is never called.
    const check = (real: LanguageModelV2): void => accepts(real);
    expect(typeof check).toBe("function");
  });
});
