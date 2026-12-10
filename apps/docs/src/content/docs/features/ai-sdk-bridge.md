---
title: Vercel AI SDK Provider Bridge
type: how-to
stability: stable
description: >-
  Drive any Vercel AI SDK language model (Amazon Bedrock, Mistral, Cohere, Azure
  OpenAI, Vertex AI) with .withProvider("ai-sdk", { model }).
sidebar:
  order: 5
topic: providers
updated: "0.20"
related:
  - features/llm-providers
  - reference/configuration
  - features/cost-tracking
---

The `"ai-sdk"` provider drives any [Vercel AI SDK](https://ai-sdk.dev) language model. That opens the long tail of providers the AI SDK already maintains (Amazon Bedrock, Mistral, Cohere, Azure OpenAI, Vertex AI and more) without a native adapter for each.

<!-- docs-skip-typecheck -->
```typescript
import { bedrock } from "@ai-sdk/amazon-bedrock";

const agent = await ReactiveAgents.create()
  .withProvider("ai-sdk", { model: bedrock("anthropic.claude-3-5-sonnet-20241022-v2:0") })
  .withModel({ numCtx: 200_000 }) // see "Limits" below
  .build();
```

The model instance carries its own credentials and endpoint, so Reactive Agents reads no API key for it, and its `modelId` becomes the agent's model. Messages and native tool calls map both ways, and tool-call healing stays on Reactive Agents' side. Tools reach both `complete()` and `stream()`. The AI SDK packages are not a dependency of Reactive Agents; install the provider package you use (`@ai-sdk/provider` is an optional peer dependency).

## Usage and cost

`inputTokens`, `outputTokens`, `cachedInputTokens` (reported as `cacheReadInputTokens`) and `reasoningTokens` map to `TokenUsage`. A count the model does not report stays absent, never `0`.

Cost comes from the PriceBook when it knows the model id and no cache reads were reported. The lookup uses the part of `model.provider` before the first dot, so `openai.chat` with `gpt-4o` prices as OpenAI `gpt-4o`. Otherwise `priceSource` is `"unknown"` and the run's cost is reported incomplete (`costComplete: false`), not free. Cache reads stay unpriced because AI SDK providers disagree on whether `inputTokens` includes them. User pricing (`.withModelPricing`) still wins.

## Limits

- Spec `v2` only (`@ai-sdk/*` packages built for `ai@5`). A model of another spec version fails its first call with the fix named.
- The bridge cannot embed; configure embeddings with a native provider.
- Reactive Agents does not know the context window of an arbitrary AI SDK model. Pass `.withModel({ numCtx })`, or the build warns that the window falls back to 2048 tokens.
- Native adapters stay the better choice where Reactive Agents does more: Anthropic cache breakpoints, Ollama call facts.

See [LLM Providers](/features/llm-providers/) for the native providers.
