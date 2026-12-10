---
title: Amazon Bedrock
type: how-to
mixed: true
stability: unstable
description: >-
  Run Claude models through Amazon Bedrock with the native bedrock provider: SigV4 signing, the AWS credential chain, regional inference profiles and Bedrock pricing.
sidebar:
  order: 5
topic: providers
related:
  - features/llm-providers
  - features/cost-tracking
  - reference/configuration
---

`bedrock` runs Claude models through Amazon Bedrock's InvokeModel API (`anthropic_version: bedrock-2023-05-31`), with consolidated AWS billing and your existing IAM. It reuses the Anthropic message, tool and prompt-caching handling, streams over Bedrock's binary eventstream, and signs each request with SigV4 itself, so there is no AWS SDK dependency.

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("bedrock")
  .withModel("us.anthropic.claude-sonnet-4-6") // the default
  .build();
```

## Region

Set `AWS_REGION` (or `AWS_DEFAULT_REGION`, or `region` in your AWS profile). There is no default region: Bedrock models and prices are regional, so a missing region fails with a message instead of silently choosing one. Requests go to `bedrock-runtime.<region>.amazonaws.com`; `.withProvider("bedrock", { baseUrl })` points at a VPC endpoint or proxy instead.

## Credentials

Tried in this order:

1. A Bedrock API key: `AWS_BEARER_TOKEN_BEDROCK`, or `.withProvider("bedrock", { apiKey })`. Sent as a bearer token.
2. Environment keys: `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (plus `AWS_SESSION_TOKEN` for temporary keys).
3. A shared-file profile (`AWS_PROFILE`, `~/.aws/credentials`, `~/.aws/config`).
4. ECS/Fargate task-role credentials (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`).
5. An EC2 instance role (IMDSv2, with a one-second timeout so a laptop does not hang).

Temporary credentials are cached and refreshed five minutes before they expire. Profiles that use SSO, `credential_process` or an assumed role are not resolved by the provider and fail with a message that says so. Export short-lived keys (`aws configure export-credentials --format env`) or use a Bedrock API key instead.

## Model ids

Use the Bedrock id: `anthropic.claude-sonnet-4-6`, or a regional inference profile such as `us.anthropic.claude-sonnet-4-6` or `eu.anthropic.claude-sonnet-4-6`. Newer Claude models often reject the bare id for on-demand use and need the regional profile id, which is why the default is a `us.` profile; pick the prefix that matches your region. An inference-profile ARN also works. Only Claude models are supported: other Bedrock families (Nova, Llama) use different wire formats and fail with a clear error.

## Pricing

Bedrock model ids are priced from the PriceBook under the `bedrock` provider, keeping the full id. Regional profiles (`us.`, `eu.`) bill above the base id, so the prefix is never stripped. An id with no price reports its cost as unknown, never zero; set your own rates with `.withModelPricing()`. See [How calls are priced](/features/cost-tracking/#how-calls-are-priced).

## Not covered

Embeddings (configure OpenAI or Ollama for memory) and non-Claude Bedrock models.
