// Internal test support — unstable, not part of the public API.
//
// Scriptable fake Vercel AI SDK `LanguageModelV3`, `LanguageModelV4`, and
// `ProviderV4`: record every call's options and replay scripted `doGenerate`
// results / `doStream` parts.

import type {
  AiSdkCallOptionsV3,
  AiSdkCallOptionsV4,
  AiSdkContent,
  AiSdkFinishReasonV3,
  AiSdkFinishReasonV4,
  AiSdkLanguageModelV3,
  AiSdkLanguageModelV4,
  AiSdkProviderV4,
  AiSdkStreamPartV3,
  AiSdkStreamPartV4,
  AiSdkUsage,
} from "../../src/providers/ai-sdk-messages.js";

/** A scripted V3 `doGenerate` result. */
export interface FakeGenerateV3 {
  readonly content: readonly AiSdkContent[];
  readonly finishReason?: AiSdkFinishReasonV3;
  readonly usage?: AiSdkUsage;
  readonly response?: { readonly modelId?: string };
}

/** A scripted V4 `doGenerate` result. */
export interface FakeGenerateV4 {
  readonly content: readonly AiSdkContent[];
  readonly finishReason?: AiSdkFinishReasonV4;
  readonly usage?: AiSdkUsage;
  readonly response?: { readonly modelId?: string };
}

/** A fake V3 model plus the calls it recorded. */
export interface FakeAiSdkModelV3 {
  readonly model: AiSdkLanguageModelV3;
  readonly generateCalls: AiSdkCallOptionsV3[];
  readonly streamCalls: AiSdkCallOptionsV3[];
}

/** A fake V4 model plus the calls it recorded. */
export interface FakeAiSdkModelV4 {
  readonly model: AiSdkLanguageModelV4;
  readonly generateCalls: AiSdkCallOptionsV4[];
  readonly streamCalls: AiSdkCallOptionsV4[];
}

const EMPTY_USAGE: AiSdkUsage = {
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
  readonly generate?: FakeGenerateV3 | ((options: AiSdkCallOptionsV3) => Promise<FakeGenerateV3>);
  readonly stream?:
    | readonly AiSdkStreamPartV3[]
    | ((options: AiSdkCallOptionsV3) => Promise<readonly AiSdkStreamPartV3[]>);
}): FakeAiSdkModelV3 {
  const generateCalls: AiSdkCallOptionsV3[] = [];
  const streamCalls: AiSdkCallOptionsV3[] = [];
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
        usage: g?.usage ?? EMPTY_USAGE,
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

/**
 * Build a fake AI SDK v4 (`LanguageModelV4`) model. `generate` and `stream`
 * may each be a value or a function that rejects (to script provider errors).
 */
export function makeFakeAiSdkV4Model(script: {
  readonly provider?: string;
  readonly modelId?: string;
  readonly generate?: FakeGenerateV4 | ((options: AiSdkCallOptionsV4) => Promise<FakeGenerateV4>);
  readonly stream?:
    | readonly AiSdkStreamPartV4[]
    | ((options: AiSdkCallOptionsV4) => Promise<readonly AiSdkStreamPartV4[]>);
}): FakeAiSdkModelV4 {
  const generateCalls: AiSdkCallOptionsV4[] = [];
  const streamCalls: AiSdkCallOptionsV4[] = [];
  const model: AiSdkLanguageModelV4 = {
    specificationVersion: "v4",
    provider: script.provider ?? "fake.chat",
    modelId: script.modelId ?? "fake-v4-model",
    doGenerate: async (options) => {
      generateCalls.push(options);
      const g = typeof script.generate === "function" ? await script.generate(options) : script.generate;
      return {
        content: g?.content ?? [{ type: "text", text: "" }],
        finishReason: g?.finishReason ?? { unified: "stop", raw: "stop" },
        usage: g?.usage ?? EMPTY_USAGE,
        ...(g?.response !== undefined ? { response: g.response } : {}),
      };
    },
    doStream: async (options) => {
      streamCalls.push(options);
      const parts = typeof script.stream === "function" ? await script.stream(options) : (script.stream ?? []);
      return {
        stream: new ReadableStream<AiSdkStreamPartV4>({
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

/**
 * Build a fake AI SDK v4 provider (`ProviderV4`) whose `languageModel(modelId)`
 * returns a fake `LanguageModelV4` bound to the requested `modelId`.
 */
export function makeFakeAiSdkProviderV4(script: {
  readonly provider?: string;
  readonly generate?: FakeGenerateV4 | ((options: AiSdkCallOptionsV4) => Promise<FakeGenerateV4>);
  readonly stream?:
    | readonly AiSdkStreamPartV4[]
    | ((options: AiSdkCallOptionsV4) => Promise<readonly AiSdkStreamPartV4[]>);
}): AiSdkProviderV4 {
  return {
    specificationVersion: "v4",
    languageModel: (modelId) =>
      makeFakeAiSdkV4Model({
        provider: script.provider,
        modelId,
        generate: script.generate,
        stream: script.stream,
      }).model,
  };
}
