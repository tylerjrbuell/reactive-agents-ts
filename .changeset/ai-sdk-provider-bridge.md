---
"@reactive-agents/llm-provider": minor
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

Add the `"ai-sdk"` provider: `.withProvider("ai-sdk", { model })` drives any Vercel AI SDK `LanguageModelV2` (Amazon Bedrock, Mistral, Cohere, Azure OpenAI, Vertex AI and more) as an `LLMService`. Messages and native tool calls map both ways (tool-call healing stays in Reactive Agents), tools reach both `complete()` and `stream()`, and `inputTokens`, `outputTokens`, `cachedInputTokens` and `reasoningTokens` map to `TokenUsage`. Cost is priced from the PriceBook when it knows the model id, otherwise `priceSource: "unknown"` (the run's cost is reported incomplete, not free). The model's `modelId` becomes the agent's model. `@ai-sdk/provider` is an optional peer dependency. Limits: spec v2 only, no embeddings, and an AI SDK model's context window is unknown unless you pass `.withModel({ numCtx })`.
