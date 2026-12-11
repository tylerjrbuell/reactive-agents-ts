---
"@reactive-agents/llm-provider": minor
"@reactive-agents/runtime": patch
---

New `bedrock` provider: run Claude models through Amazon Bedrock with `.withProvider("bedrock")`. It speaks the Bedrock Messages format (`anthropic_version: bedrock-2023-05-31`) and reuses the Anthropic message, tool and prompt-caching handling, streams over Bedrock's binary eventstream, and signs requests with SigV4 itself (no AWS SDK dependency). Credentials come from the standard AWS chain (environment, shared profile, ECS task role, EC2 instance role) or a Bedrock API key (`AWS_BEARER_TOKEN_BEDROCK`); the region comes from `AWS_REGION` with no silent default. The PriceBook now carries Bedrock Claude model and regional inference-profile prices, so `costComplete` stays honest. Embeddings and non-Claude Bedrock models are not supported.
