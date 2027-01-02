/**
 * Type pin: real `LanguageModelV3` (spec v3, AI SDK 6), `LanguageModelV4`
 * (spec v4, AI SDK 7), and `ProviderV4` from `@ai-sdk/provider` are assignable
 * to the bridge's structural types, and their call options, stream parts,
 * finish reasons, and usage flow through the bridge types. A spec change that
 * breaks the bridge fails `typecheck` here, not at a user's call site.
 */
import { describe, expect, it } from "bun:test";
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4FinishReason,
  LanguageModelV4StreamPart,
  LanguageModelV4Usage,
  ProviderV4,
} from "@ai-sdk/provider";
import type {
  AiSdkCallOptionsV3,
  AiSdkCallOptionsV4,
  AiSdkFinishReason,
  AiSdkFinishReasonV3,
  AiSdkFinishReasonV4,
  AiSdkLanguageModel,
  AiSdkLanguageModelV3,
  AiSdkLanguageModelV4,
  AiSdkProviderV4,
  AiSdkStreamPart,
  AiSdkStreamPartV3,
  AiSdkStreamPartV4,
  AiSdkUsage,
} from "../src/providers/ai-sdk-messages.js";

const acceptsModel = (_model: AiSdkLanguageModel): void => {};
const acceptsModelV3 = (_model: AiSdkLanguageModelV3): void => {};
const acceptsModelV4 = (_model: AiSdkLanguageModelV4): void => {};
const acceptsProviderV4 = (_provider: AiSdkProviderV4): void => {};
const acceptsUsage = (_usage: AiSdkUsage): void => {};
const acceptsFinish = (_finish: AiSdkFinishReason): void => {};
const acceptsFinishV3 = (_finish: AiSdkFinishReasonV3): void => {};
const acceptsFinishV4 = (_finish: AiSdkFinishReasonV4): void => {};
const acceptsStreamPart = (_part: AiSdkStreamPart): void => {};
const acceptsStreamPartV3 = (_part: AiSdkStreamPartV3): void => {};
const acceptsStreamPartV4 = (_part: AiSdkStreamPartV4): void => {};
const acceptsV3Options = (_opts: LanguageModelV3CallOptions): void => {};
const acceptsV4Options = (_opts: LanguageModelV4CallOptions): void => {};

describe("ai-sdk bridge types", () => {
  it("accepts a real LanguageModelV3 and its parts", () => {
    // Compile-time assertions: the body type-checks, and is never called.
    const check = (
      real: LanguageModelV3,
      usage: LanguageModelV3Usage,
      finish: LanguageModelV3FinishReason,
      part: LanguageModelV3StreamPart,
      opts: AiSdkCallOptionsV3,
    ): void => {
      acceptsModel(real);
      acceptsModelV3(real);
      acceptsUsage(usage);
      acceptsFinish(finish);
      acceptsFinishV3(finish);
      acceptsStreamPart(part);
      acceptsStreamPartV3(part);
      acceptsV3Options(opts);
    };
    expect(typeof check).toBe("function");
  });

  it("accepts a real LanguageModelV4, ProviderV4, and their parts", () => {
    // Compile-time assertions: the body type-checks, and is never called.
    const check = (
      real: LanguageModelV4,
      provider: ProviderV4,
      usage: LanguageModelV4Usage,
      finish: LanguageModelV4FinishReason,
      part: LanguageModelV4StreamPart,
      opts: AiSdkCallOptionsV4,
    ): void => {
      acceptsModel(real);
      acceptsModelV4(real);
      acceptsProviderV4(provider);
      acceptsModel(provider.languageModel("test-model"));
      acceptsModelV4(provider.languageModel("test-model"));
      acceptsUsage(usage);
      acceptsFinish(finish);
      acceptsFinishV4(finish);
      acceptsStreamPart(part);
      acceptsStreamPartV4(part);
      acceptsV4Options(opts);
    };
    expect(typeof check).toBe("function");
  });
});
