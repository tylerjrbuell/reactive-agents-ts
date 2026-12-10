// Internal test support — unstable, not part of the public API.
//
// A scriptable fake Vercel AI SDK `LanguageModelV2`: records every call's
// options and replays scripted `doGenerate` results / `doStream` parts.

import type {
  AiSdkCallOptions,
  AiSdkContent,
  AiSdkFinishReason,
  AiSdkLanguageModel,
  AiSdkStreamPart,
  AiSdkUsage,
} from "../../src/providers/ai-sdk-messages.js";

/** A scripted `doGenerate` result. */
export interface FakeGenerate {
  readonly content: readonly AiSdkContent[];
  readonly finishReason?: AiSdkFinishReason;
  readonly usage?: AiSdkUsage;
}

/** A fake model plus the calls it recorded. */
export interface FakeAiSdkModel {
  readonly model: AiSdkLanguageModel;
  readonly generateCalls: AiSdkCallOptions[];
  readonly streamCalls: AiSdkCallOptions[];
}

/**
 * Build a fake AI SDK model. `generate` and `stream` may each be a value or a
 * function that rejects (to script provider errors).
 */
export function makeFakeAiSdkModel(script: {
  readonly provider?: string;
  readonly modelId?: string;
  readonly generate?: FakeGenerate | ((options: AiSdkCallOptions) => Promise<FakeGenerate>);
  readonly stream?: readonly AiSdkStreamPart[] | ((options: AiSdkCallOptions) => Promise<readonly AiSdkStreamPart[]>);
}): FakeAiSdkModel {
  const generateCalls: AiSdkCallOptions[] = [];
  const streamCalls: AiSdkCallOptions[] = [];
  const model: AiSdkLanguageModel = {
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
      };
    },
    doStream: async (options) => {
      streamCalls.push(options);
      const parts = typeof script.stream === "function" ? await script.stream(options) : (script.stream ?? []);
      return {
        stream: new ReadableStream<AiSdkStreamPart>({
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
