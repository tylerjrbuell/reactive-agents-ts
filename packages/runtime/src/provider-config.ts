import type { AiSdkLanguageModel } from "@reactive-agents/llm-provider";

/**
 * Connection and cache settings set with `.withProvider(provider, config)`.
 * One shape shared by builder state, `RuntimeOptions.providerConfig` and the
 * provider layer's model params.
 */
export interface ProviderConfig {
  /** Base URL for an OpenAI-compatible endpoint (openai, groq, xai, litellm). */
  baseUrl?: string;
  /** API key; when set the environment and key store are not consulted. */
  apiKey?: string;
  /** Additional HTTP headers to send with requests. */
  headers?: Record<string, string>;
  /** `"ai-sdk"` only: the Vercel AI SDK language model (`LanguageModelV2` or `LanguageModelV3`) to drive, e.g. `bedrock("anthropic.claude-...")`. */
  model?: AiSdkLanguageModel;
  /** Ollama only: how long the model stays loaded after each call (`keep_alive`). */
  keepAlive?: string | number;
  /** OpenAI only: sent as `prompt_cache_key` to improve prompt-cache routing. Unset = field omitted. */
  openaiPromptCacheKey?: string;
  /** Anthropic only: `"1h"` requests the 1-hour prompt cache; `"5m"` or unset keeps the default. */
  anthropicCacheTtl?: "5m" | "1h";
  /** Anthropic and Bedrock: opt in to a cache breakpoint on the system prompt. Set with `.withModel({ cacheSystemPrompt })`. Unset = off. */
  cacheSystemPrompt?: boolean;
}

/**
 * Map a {@link ProviderConfig} to the `modelParams` fields of
 * `createLLMProviderLayer`. Unset fields stay `undefined`, so the provider
 * layer leaves the wire request unchanged.
 */
export const providerModelParams = (config: ProviderConfig | undefined) => ({
  ollamaKeepAlive: config?.keepAlive,
  openaiPromptCacheKey: config?.openaiPromptCacheKey,
  anthropicCacheTtl: config?.anthropicCacheTtl,
  cacheSystemPrompt: config?.cacheSystemPrompt,
  baseUrl: config?.baseUrl,
  apiKey: config?.apiKey,
  headers: config?.headers,
  languageModel: config?.model,
});
