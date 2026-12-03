---
title: Resilience & Caching
type: how-to
mixed: true
description: >-
  Circuit breaker, embedding cache, budget persistence, tool result caching, and
  Docker sandbox for production-grade reliability.
sidebar:
  order: 16
topic: safety
related:
  - cookbook/error-handling
  - reference/builder-api/limits-cost-resilience
  - guides/production-checklist
---

Reactive Agents includes multiple resilience layers that protect your agent workflows from provider outages, redundant API calls, and unsafe code execution.

## Circuit Breaker

The LLM provider layer includes a circuit breaker that protects against cascading failures when a provider is experiencing issues.

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withReasoning()
  .build();
// Circuit breaker is automatically enabled for all LLM calls
```

### How It Works

The circuit breaker has three states:

| State | Behavior |
|-------|----------|
| **CLOSED** (normal) | Requests pass through. Failures increment the counter |
| **OPEN** (tripped) | Requests fail immediately without calling the provider. Resets after timeout |
| **HALF_OPEN** (probing) | A limited number of requests pass through. Success resets to CLOSED; failure returns to OPEN |

When consecutive LLM call failures exceed the failure threshold, the circuit opens and subsequent calls fail fast — preventing wasted tokens and API quota during outages. After a configurable reset timeout, the circuit moves to half-open and probes with limited requests.

## Embedding Cache

An LRU + TTL cache sits in front of all embedding API calls, avoiding redundant requests for previously-embedded text.

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withMemory({ tier: "enhanced" }) // Enhanced tier enables semantic memory with embeddings
  .build();
// Embedding cache is automatically active when memory tier 2 is enabled
```

Repeated embedding calls for identical text return cached vectors instantly — useful for agents that re-embed the same context across reasoning iterations.

### Cache Properties

| Property | Value |
|----------|-------|
| Eviction | LRU (least recently used) |
| TTL | Configurable per instance |
| Scope | Per-agent session |

## Budget Persistence

Budget state is persisted to SQLite, so cost tracking survives agent restarts:

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withCostTracking() // Budget state persisted to SQLite
  .build();
```

When the agent starts, the budget enforcer loads the most recent spend from the database and continues tracking from where it left off. Daily and monthly budgets are enforced across restarts without resetting.

## Tool Result Cache

A tool can opt in to result caching, so an identical call (same tool, same arguments) returns the earlier result instead of running again. The cache is wired whenever tools are on; only tools that declare `isCacheable: true` use it:

```typescript
import { Schema } from "effect";
import { defineTool } from "@reactive-agents/tools";

const lookupRate = defineTool({
  name: "lookup-rate",
  description: "Look up a fixed exchange rate",
  input: Schema.Struct({ pair: Schema.String }),
  mutatesExternalState: false,
  isCacheable: true, // identical calls reuse the result
  cacheTtlMs: 60_000,
  handler: async ({ pair }) => (pair === "EUR/USD" ? 1.08 : null),
});
```

Set it only for slow or costly calls whose result does not change between identical calls. A tool that omits `isCacheable` is never cached. A change made outside tool calls (the user's editor, a child process, a git checkout, a remote server) is not seen until the entry expires. So do not set it on local file reads (they are cheap), on tools that read run state (memory, todo, scratchpad), or on remote state that changes on its own, such as a status URL the agent polls.

`web-search` is the only built-in tool that opts in. `file-read`, `list-directory`, `grep`, `find`, `http-get`, `shell-execute` and `code-execute` always run. A re-read after any write, by a tool or from outside, returns the new content, and a test command re-run after a fix runs again.

### Cache Behavior

- **Opt-in** per tool with `isCacheable: true`; omitted means not cached
- **Cleared** after every call of a tool that can change state (any tool that does not declare `mutatesExternalState: false`), whether the call succeeded or failed
- **Keyed by** tool name, the arguments (serialized with sorted keys at every depth, so nested fields count) and the run's file root (the same relative path in another workspace is another file)
- **TTL** configurable via `ToolResultCacheConfig` (default 5 minutes) or per tool with `cacheTtlMs`

## Docker Sandbox

For code execution tools, the Docker sandbox provides container-level isolation. It is off by default: set `RA_SANDBOX=docker` in the environment to turn it on.

```typescript
// RA_SANDBOX=docker in the environment
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withReasoning()
  .withTools({ builtins: ["code-execute"] }) // code-execute runs in a Docker container
  .build();
```

Code snippets execute in isolated Docker containers with resource limits:

| Limit | Default |
|-------|---------|
| Memory | Configurable per container |
| CPU | Configurable CPU shares |
| Timeout | Per-execution timeout |
| Network | Isolated by default |

The Docker sandbox prevents:
- File system escapes
- Environment variable leakage (API keys are not inherited)
- Resource exhaustion (CPU/memory caps)
- Network access to internal services

In Docker mode there is no host fallback: if Docker is not installed or not running, `code-execute` returns an error and runs nothing. Python code (`language: "python"`) also routes to the container; that path is untested.

Without `RA_SANDBOX=docker`, `code-execute` runs JavaScript/TypeScript under Bun or Python 3 under the host `python3` as a subprocess in `/tmp` with only `PATH` and `HOME` set. That subprocess is **not isolated**: it runs as your OS user, can read host files and has the host's network access. See [code-execute](/guides/tools/built-in-tools/#code-execute).

## Required Tools Guard

Ensure your agent calls critical tools before producing a final answer:

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withReasoning()
  .withTools({ builtins: true })
  .withRequiredTools({
    tools: ["web-search"],   // Must call web-search before answering
    maxRetries: 2,           // Retry up to 2 times if tool is missed
  })
  .build();
```

### Adaptive Inference

Instead of a static tool list, let the LLM determine which tools are required per-task:

<!-- docs-skip-typecheck -->
```typescript
.withRequiredTools({ adaptive: true })
```

The framework calls the LLM with the task description and available tool schemas. A hallucination guard filters the inferred list against actual tool names, ensuring only real tools are required.

### Combined Mode

Use both a static baseline and adaptive inference:

<!-- docs-skip-typecheck -->
```typescript
.withRequiredTools({
  tools: ["web-search"],  // Always required
  adaptive: true,         // Plus LLM-inferred requirements
  maxRetries: 3,
})
```

### How It Works

1. Before execution, the required tools list is determined (static, adaptive, or both)
2. The kernel runner tracks which tools are called during reasoning
3. After the kernel produces a final answer, the runner checks if all required tools were called
4. If any are missing, a nudge message is injected and the kernel re-enters the loop
5. This repeats up to `maxRetries` times before accepting the answer as-is

## What's Next

- [Cost Tracking](/features/cost-tracking/) — budget persistence and the semantic cache mentioned above, in depth
- [Error Handling & Resilience](/cookbook/error-handling/) — typed errors, retries, and fallbacks that pair with these mechanisms
- [Guardrails](/guides/guardrails/) — the kill switch this page's circuit breaker complements
