---
title: Error Handling & Resilience
type: how-to
description: >-
  Handle failures gracefully with typed errors, provider fallbacks, retry
  policies, and execution timeouts.
sidebar:
  order: 10
topic: safety
related:
  - features/resilience
  - guides/production-checklist
---

Reactive Agents uses typed errors throughout so you can distinguish transient failures from configuration problems and handle each appropriately.

## Typed Error Hierarchy

Every error from `agent.run()` is one of these tagged types:

```typescript
import type { RuntimeErrors } from "@reactive-agents/runtime";
// RuntimeErrors is a union of:
// | ExecutionError          — unexpected error in a lifecycle phase
// | HookError               — a registered hook threw
// | MaxIterationsError      — agent hit iteration limit without answering
// | GuardrailViolationError — input/output blocked by guardrails
// | BudgetExceededError     — token/cost budget exceeded
// | KillSwitchTriggeredError — agent was stopped externally
// | BehavioralContractViolationError — agent violated a contract rule
```

## Handling Errors from agent.run()

`agent.run()` is `async` and **rejects on failure** (typed errors from the runtime). On success it resolves to an `AgentResult` with `success: true`.

Use **`try/catch`** (or `runEffect()` + `Effect` operators) for failures:

<!-- docs-skip-typecheck -->
```typescript
import {
  MaxIterationsError,
  GuardrailViolationError,
  ExecutionError,
  unwrapErrorWithSuggestion,
} from "@reactive-agents/runtime";

try {
  const result = await agent.run(prompt);
  console.log(result.output);
} catch (err) {
  if (err instanceof MaxIterationsError) {
    console.log(`Gave up after ${err.iterations} iterations.`);
    console.log("Partial output:", err.partialOutput);
  } else if (err instanceof GuardrailViolationError) {
    console.log(`Blocked: ${err.violation} — ${err.message}`);
  } else if (err instanceof ExecutionError) {
    console.log(`Error in phase [${err.phase}]: ${err.message}`);
    // unwrapErrorWithSuggestion adds actionable fix hints
    console.log(unwrapErrorWithSuggestion(err));
  }
}
```

## Provider Fallbacks

When your primary provider hits rate limits, exhausts quota, trips its circuit breaker, times out, or returns 5xx errors, automatically fail over across an ordered provider/model priority chain:

```typescript
import { ReactiveAgents, findProviderFallbackExhaustedError } from "reactive-agents";

const agent = await ReactiveAgents.create()
  .withName("resilient-agent")
  .withFallbacks([
    { provider: "anthropic", model: "claude-sonnet-4-6" },
    { provider: "openai", model: "gpt-4o" },
    { provider: "ollama", model: "llama3.2" },
  ])
  .build();

try {
  const result = await agent.run("Summarize the release notes");
} catch (err) {
  const exhausted = findProviderFallbackExhaustedError(err);
  if (exhausted?.quotaExhausted) {
    // Every configured provider depleted its quota/credits — pause cleanly
    console.log("All providers out of quota:", exhausted.quotaExhaustedProviders);
  }
}
```

`.withFallbacks(...)` accepts either a priority-chain array (`[{ provider, model?, ... }]`, optional policy options as second argument) or the config object `{ chain?, providers?, failoverOnAuth?, failoverOnAllErrors?, shouldFailover?, onFallback? }`.

- **Smart eligibility by default:** Fails over on `429` rate limits, quota/credit exhaustion, `5xx`/network outages, timeouts, and open circuit breakers — without silently masking caller bugs (`400` invalid params, `404` model not found, `401/403` auth errors unless `failoverOnAuth: true`).
- **Stream-safe:** Works across `complete()`, `completeStructured()`, `embed()`, and `stream()` — for streams, failover occurs only before the first content token is emitted so a partial response is never corrupted mid-stream.
- **Observable:** Every failover emits a `ProviderFallbackActivated` event on `EventBus` (`fromProvider`, `toProvider`, `reason`, `attemptNumber`). When every entry in the chain fails, `LLMProviderFallbackExhaustedError` is raised with `attempts`, `quotaExhausted`, and `quotaExhaustedProviders`.

## Retry Policy

Retry transient LLM failures (rate limits, network blips) with exponential-like back-off:

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withRetryPolicy({
    maxRetries: 3,
    backoffMs: 1_000,   // wait 1s between each retry attempt
  })
  .build();
```

Retries apply to every `llm.complete()` call across all reasoning strategies. Use `withFallbacks` + `withRetryPolicy` together for maximum resilience:

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withRetryPolicy({ maxRetries: 2, backoffMs: 500 })
  .withFallbacks({ providers: ["anthropic", "openai"] })
  .build();
```

## Execution Timeout

Prevent runaway agents with a hard wall-clock timeout:

<!-- docs-skip-typecheck -->
```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withTimeout(30_000)    // abort after 30 seconds
  .build();

try {
  const result = await agent.run("Summarize the internet");
} catch (err) {
  if (err instanceof ExecutionError && err.message.includes("timed out")) {
    console.log("Agent took too long — try a more focused prompt.");
  }
}
```

## Global Error Handler

Wire a callback to observe every error without try/catch at every call site:

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withErrorHandler((err, ctx) => {
    console.error(`[${ctx.phase}] Agent error on step ${ctx.iteration}:`, err.message);
    // ctx.taskId, ctx.phase, ctx.iteration, ctx.lastStep are available
    // Log to your error tracking service here (Sentry, Datadog, etc.)
  })
  .build();
```

The error handler is called for every thrown error regardless of where it occurred.

## Build-Time Validation

Catch misconfigured agents before they run in production:

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withStrictValidation()   // throws at .build() if required config is missing
  .build();
```

Without `withStrictValidation()`, misconfiguration typically surfaces at runtime. Strict validation makes the failure fast and obvious during startup.

## Circuit Breaker

Use the circuit breaker to automatically open (stop sending requests) after repeated failures and close again after a recovery window:

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withCircuitBreaker({
    failureThreshold: 5,      // open after 5 consecutive failures
    cooldownMs: 60_000,       // try again after 1 minute
    halfOpenRequests: 1,      // trial requests allowed while recovering
  })
  .build();
```

## Putting It Together

A production-grade resilient agent:

<!-- docs-skip-typecheck -->
```typescript
const agent = await ReactiveAgents.create()
  .withName("prod-agent")
  .withProvider("anthropic")
  .withStrictValidation()
  .withTimeout(60_000)
  .withRetryPolicy({ maxRetries: 3, backoffMs: 1_000 })
  .withFallbacks({
    providers: ["anthropic", "openai"],
  })
  .withErrorHandler((err, ctx) => {
    reportToSentry(err, { extra: ctx });
  })
  .withGuardrails({
    injection: true,
    toxicity: true,
  })
  .withLogging({ level: "warn", format: "json", filePath: "./logs/agent.log" })
  .build();
```

## What's Next

- [Resilience & Caching](/features/resilience/) — the circuit breaker and caching layers behind these fallback patterns
- [Production Checklist](/guides/production-checklist/) — error handling in the context of a full production deployment
- [Production Deployment](/cookbook/production-deployment/) — a worked deployment applying these patterns end to end
