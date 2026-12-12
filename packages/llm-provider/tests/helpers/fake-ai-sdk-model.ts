// Internal test support — unstable, not part of the public API.
//
// Scriptable fake Vercel AI SDK `LanguageModelV2` and `LanguageModelV3`:
// record every call's options and replay scripted `doGenerate` results /
// `doStream` parts.

import type {
  AiSdkCallOptions,
  AiSdkContent,
  AiSdkFinishReasonV2,
  AiSdkFinishReasonV3,
  AiSdkLanguageModel,
  AiSdkLanguageModelV2,
  AiSdkLanguageModelV3,
  AiSdkStreamPartV2,
  AiSdkStreamPartV3,
  AiSdkUsageV2,
  AiSdkUsageV3,
} from "../../src/providers/ai-sdk-messages.js";

/** A scripted V2 `doGenerate` result. */
export interface FakeGenerate {
  readonly content: readonly AiSdkContent[];
  readonly finishReason?: AiSdkFinishReasonV2;
  readonly usage?: AiSdkUsageV2;
  readonly response?: { readonly modelId?: string };
}

/** A scripted V3 `doGenerate` result. */
export interface FakeGenerateV3 {
  readonly content: readonly AiSdkContent[];
  readonly finishReason?: AiSdkFinishReasonV3;
  readonly usage?: AiSdkUsageV3;
  readonly response?: { readonly modelId?: string };
}

/** A fake model plus the calls it recorded. */
export interface FakeAiSdkModel {
  readonly model: AiSdkLanguageModel;
  readonly generateCalls: AiSdkCallOptions[];
  readonly streamCalls: AiSdkCallOptions[];
}

/**
 * Build a fake AI SDK v2 model. `generate` and `stream` may each be a value or
 * a function that rejects (to script provider errors).
 */
export function makeFakeAiSdkModel(script: {
  readonly provider?: string;
  readonly modelId?: string;
  readonly generate?: FakeGenerate | ((options: AiSdkCallOptions) => Promise<FakeGenerate>);
  readonly stream?: readonly AiSdkStreamPartV2[] | ((options: AiSdkCallOptions) => Promise<readonly AiSdkStreamPartV2[]>);
}): FakeAiSdkModel {
  const generateCalls: AiSdkCallOptions[] = [];
  const streamCalls: AiSdkCallOptions[] = [];
  const model: AiSdkLanguageModelV2 = {
    specificationVersion: "v2",
    provider: script.provider ?? "fake.chat",
    modelId: script.modelId ?? "fake-model",
    doGenerate: async (options) => {
      generateCalls.push(options);
      const g = typeof script.generate === "function" ? await script.generate(options) : script.generate;
      return {
        content: g?.content ?? [{ type: "text", text: "" }],
        finishReason: g?.finishReason ?? "stop",
        usage: g?.usage ?? {},
        ...(g?.response !== undefined ? { response: g.response } : {}),
      };
    },
    doStream: async (options) => {
      streamCalls.push(options);
      const parts = typeof script.stream === "function" ? await script.stream(options) : (script.stream ?? []);
      return {
        stream: new ReadableStream<AiSdkStreamPartV2>({
          start(controller) {
            for (const p of parts) controller.enqueue(p);
            controller.close();
          },
        }),
      };
    },
  };
  return { model, generateCalls, streamCalls };
}

const EMPTY_V3_USAGE: AiSdkUsageV3 = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
};

/**
 * Build a fake AI SDK v3 (`LanguageModelV3`) model. `generate` and `stream`
 * may each be a value or a function that rejects (to script provider errors).
 */
export function makeFakeAiSdkV3Model(script: {
  readonly provider?: string;
  readonly modelId?: string;
  readonly generate?: FakeGenerateV3 | ((options: AiSdkCallOptions) => Promise<FakeGenerateV3>);
  readonly stream?: readonly AiSdkStreamPartV3[] | ((options: AiSdkCallOptions) => Promise<readonly AiSdkStreamPartV3[]>);
}): FakeAiSdkModel {
  const generateCalls: AiSdkCallOptions[] = [];
  const streamCalls: AiSdkCallOptions[] = [];
  const model: AiSdkLanguageModelV3 = {
    specificationVersion: "v3",
    provider: script.provider ?? "fake.chat",
    modelId: script.modelId ?? "fake-v3-model",
    doGenerate: async (options) => {
      generateCalls.push(options);
      const g = typeof script.generate === "function" ? await script.generate(options) : script.generate;
      return {
        content: g?.content ?? [{ type: "text", text: "" }],
        finishReason: g?.finishReason ?? { unified: "stop", raw: "stop" },
        usage: g?.usage ?? EMPTY_V3_USAGE,
        ...(g?.response !== undefined ? { response: g.response } : {}),
      };
    },
    doStream: async (options) => {
      streamCalls.push(options);
      const parts = typeof script.stream === "function" ? await script.stream(options) : (script.stream ?? []);
      return {
        stream: new ReadableStream<AiSdkStreamPartV3>({
          start(controller) {
            for (const p of parts) controller.enqueue(p);
            controller.close();
          },
        }),
      };
    },
  };
  return { model, generateCalls, streamCalls };
}
