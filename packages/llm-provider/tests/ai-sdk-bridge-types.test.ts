/**
 * Type pin: real `LanguageModelV2` (spec v2, AI SDK 5) and `LanguageModelV3`
 * (spec v3, AI SDK 6) from `@ai-sdk/provider` are assignable to the bridge's
 * structural `AiSdkLanguageModel`, and their call options, stream parts,
 * finish reasons, and usage flow through the bridge types. A spec change that
 * breaks the bridge fails `typecheck` here, not at a user's call site.
 */
import { describe, expect, it } from "bun:test";
import type {
  LanguageModelV2,
  LanguageModelV2CallOptions,
  LanguageModelV2FinishReason,
  LanguageModelV2StreamPart,
  LanguageModelV2Usage,
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider";
import type {
  AiSdkCallOptions,
  AiSdkFinishReason,
  AiSdkLanguageModel,
  AiSdkStreamPart,
  AiSdkUsage,
} from "../src/providers/ai-sdk-messages.js";

const acceptsModel = (_model: AiSdkLanguageModel): void => {};
const acceptsUsage = (_usage: AiSdkUsage): void => {};
const acceptsFinish = (_finish: AiSdkFinishReason): void => {};
const acceptsStreamPart = (_part: AiSdkStreamPart): void => {};
const acceptsV2Options = (_opts: LanguageModelV2CallOptions): void => {};
const acceptsV3Options = (_opts: LanguageModelV3CallOptions): void => {};

describe("ai-sdk bridge types", () => {
  it("accepts a real LanguageModelV2 and its parts", () => {
    // Compile-time assertions: the body type-checks, and is never called.
    const check = (
      real: LanguageModelV2,
      usage: LanguageModelV2Usage,
      finish: LanguageModelV2FinishReason,
      part: LanguageModelV2StreamPart,
      opts: AiSdkCallOptions,
    ): void => {
      acceptsModel(real);
      acceptsUsage(usage);
      acceptsFinish(finish);
      acceptsStreamPart(part);
      acceptsV2Options(opts);
    };
    expect(typeof check).toBe("function");
  });

  it("accepts a real LanguageModelV3 and its parts", () => {
    // Compile-time assertions: the body type-checks, and is never called.
    const check = (
      real: LanguageModelV3,
      usage: LanguageModelV3Usage,
      finish: LanguageModelV3FinishReason,
      part: LanguageModelV3StreamPart,
      opts: AiSdkCallOptions,
    ): void => {
      acceptsModel(real);
      acceptsUsage(usage);
      acceptsFinish(finish);
      acceptsStreamPart(part);
      acceptsV3Options(opts);
    };
    expect(typeof check).toBe("function");
  });
});
