import { Layer } from "effect";
import { AnthropicProviderLive } from "./providers/anthropic.js";
import { OpenAIProviderLive, GroqProviderLive, XAIProviderLive } from "./providers/openai.js";
import { LocalProviderLive } from "./providers/local.js";
import { GeminiProviderLive } from "./providers/gemini.js";
import { LiteLLMProviderLive } from "./providers/litellm.js";
import { AiSdkProviderLive } from "./providers/ai-sdk-bridge.js";
import { BedrockProviderLive } from "./providers/bedrock.js";
import { UnknownProviderError } from "./errors.js";

/**
 * The provider name → provider layer table. The one place a provider name
 * selects an adapter; `"ollama"` maps to the local provider explicitly and no
 * other name reaches it.
 */
const PROVIDER_LAYERS = {
  anthropic: AnthropicProviderLive,
  openai: OpenAIProviderLive,
  ollama: LocalProviderLive,
  gemini: GeminiProviderLive,
  litellm: LiteLLMProviderLive,
  groq: GroqProviderLive,
  xai: XAIProviderLive,
  "ai-sdk": AiSdkProviderLive,
  bedrock: BedrockProviderLive,
} as const;

/** A provider name with a built-in provider layer. */
export type ProviderLayerName = keyof typeof PROVIDER_LAYERS;

/** Every provider name with a built-in provider layer, in documented order. */
export const LLM_PROVIDER_LAYER_NAMES: ReadonlyArray<ProviderLayerName> = [
  "anthropic",
  "openai",
  "ollama",
  "gemini",
  "litellm",
  "groq",
  "xai",
  "ai-sdk",
  "bedrock",
];

/**
 * A provider name `createLLMProviderLayer` accepts: a built-in provider layer
 * name or `"test"` (the deterministic test provider).
 */
export type LLMProviderName = ProviderLayerName | "test";

/**
 * Every provider name `createLLMProviderLayer` accepts: the provider layer
 * names in documented order, then `"test"`. This is exactly the
 * `validProviders` list its `UnknownProviderError` carries, so callers that
 * validate a provider name up front (e.g. a build check) agree with the
 * provider layer. Names outside this list (such as `"custom"`) fail.
 */
export const LLM_PROVIDER_NAMES: ReadonlyArray<LLMProviderName> = [
  ...LLM_PROVIDER_LAYER_NAMES,
  "test",
];

const isProviderLayerName =(name: string): name is ProviderLayerName =>
  Object.prototype.hasOwnProperty.call(PROVIDER_LAYERS, name);

/**
 * Select the provider layer for `name`. An unknown name gets a layer that
 * fails with {@link UnknownProviderError} when built (naming the bad value and
 * `validProviders`), never a fallback provider.
 */
export const selectProviderLayer = (
  name: string,
  validProviders: ReadonlyArray<string> = LLM_PROVIDER_LAYER_NAMES,
) =>
  isProviderLayerName(name)
    ? PROVIDER_LAYERS[name]
    : Layer.fail(
        new UnknownProviderError({
          message: `Unknown LLM provider "${name}". Valid providers: ${validProviders.join(", ")}.`,
          provider: name,
          validProviders,
        }),
      );
