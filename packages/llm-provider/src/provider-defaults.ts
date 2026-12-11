/**
 * Default model constants for each LLM provider.
 * Single source of truth — used by providers at construction time
 * and by the runtime to resolve model names for display/metrics.
 */

export const PROVIDER_DEFAULT_MODELS: Record<string, string> = {
    anthropic: 'claude-sonnet-4-6',
    openai: 'gpt-4o',
    ollama: 'llama3.2',
    gemini: 'gemini-2.5-flash',
    litellm: 'gpt-4o',
    groq: 'openai/gpt-oss-120b',
    // grok-4 is off xAI's price list (2026-11-19 audit); grok-4.7 is priced in the PriceBook snapshot.
    xai: 'grok-4.7',
    // Regional inference profile (newer Claude models reject bare on-demand ids); use eu./apac. for other regions.
    bedrock: 'us.anthropic.claude-sonnet-4-6',
    test: 'test-model',
}

/**
 * Get the default model for a given provider.
 * Returns undefined if the provider is not recognized.
 */
export function getProviderDefaultModel(provider: string): string | undefined {
    return PROVIDER_DEFAULT_MODELS[provider]
}
