---
title: Agent Lifecycle
type: explanation
description: >-
  The run lifecycle: the 12 lifecycle phases the runtime takes every run
  through, each wired to its service when enabled.
topic: concepts
related:
  - concepts/architecture
  - guides/hooks
  - reference/builder-api/observability-and-lifecycle
---

Every [run](/concepts/how-it-fits/#run) flows through a deterministic run lifecycle of 12 [lifecycle phases](/concepts/how-it-fits/#lifecycle-phase). The [runtime](/concepts/how-it-fits/#runtime)'s `ExecutionEngine` drives it, and every phase is wired to its corresponding service when enabled. The lifecycle hosts the [harness](/concepts/how-it-fits/#harness): the think, act and observe phases repeat once per kernel iteration.

## Phase Diagram

```
  ┌──────────┐
  │ BOOTSTRAP│ ← Load memory context, build system prompt
  └────┬─────┘
       │
  ┌────▼─────┐
  │ GUARDRAIL│ ← GuardrailService.check() — blocks unsafe input
  └────┬─────┘
       │
  ┌────▼──────┐
  │ COST_ROUTE│ ← CostService.routeToModel() — select optimal tier
  └────┬──────┘
       │
  ┌────▼───────────┐
  │ STRATEGY_SELECT│ ← Choose reasoning strategy (or direct LLM)
  └────┬───────────┘
       │
  ┌────▼──┐    ┌─────┐    ┌────────┐
  │ THINK │───►│ ACT │───►│OBSERVE │──┐
  └───────┘    └─────┘    └────────┘  │
       ▲                              │
       └──────────────────────────────┘  (loop until done)
       │
  ┌────▼───┐
  │ VERIFY │ ← VerificationService.verify() — fact-check output
  └────┬───┘
       │
  ┌────▼────────┐
  │ MEMORY_FLUSH│ ← MemoryService.flush() + snapshot()
  └────┬────────┘
       │
  ┌────▼──────┐
  │ COST_TRACK│ ← CostService.recordCost() — log spend
  └────┬──────┘
       │
  ┌────▼────┐
  │  AUDIT  │ ← ObservabilityService.info() — audit trail
  └────┬────┘
       │
  ┌────▼─────┐
  │ COMPLETE │ ← Build TaskResult with output + metadata
  └──────────┘
```

## Phase Details

### 1. Bootstrap

Loads memory context for the agent:
- Retrieves semantic entries from the memory database
- Loads the last session snapshot for continuity
- Generates a markdown projection of relevant knowledge
- Injects context into the system prompt

Always runs. If memory is disabled, produces an empty context string.

### 2. Guardrail (optional)

Calls `GuardrailService.check(inputText)` on the user's input:
- Injection detection, PII scanning, toxicity filtering, contract validation
- If `result.passed` is `false`, throws `GuardrailViolationError` and stops execution
- The LLM never sees unsafe input

Requires: `.withGuardrails()`

### 3. Cost Route (optional)

Calls `CostService.routeToModel(task)` to analyze task complexity:
- Simple tasks route to cheaper models (Haiku)
- Complex tasks route to more capable models (Opus)
- Selection stored in context for the Think phase

Requires: `.withCostTracking()`

### 4. Strategy Select

Chooses the [strategy](/concepts/how-it-fits/#strategy) for the run: the strategy configured with `.withReasoning()` (ReAct, Reflexion, etc.), a strategy picked by the strategy selector when one is wired, or `reactive` (ReAct) by default.

### 5. Think / Act / Observe (the kernel loop)

Here the runtime hands the run to the [harness](/concepts/how-it-fits/#harness). The strategy runs the [kernel](/concepts/how-it-fits/#kernel), the one reasoning loop, one [iteration](/concepts/how-it-fits/#iteration) at a time:

- **Think**: the model reads the assembled context and replies with a thought, tool calls or an answer
- **Act**: tool calls are checked by [guards](/concepts/how-it-fits/#guard), healed if malformed, and executed via ToolService
- **Observe**: tool results are added to the run's history as observations
- The loop repeats until the [exit gate](/concepts/how-it-fits/#exit-gate) accepts an answer or `maxIterations` is reached

Every run goes through the kernel, with or without `.withReasoning()`. A strategy with several [passes](/concepts/how-it-fits/#pass) (plan-execute runs one per plan step) repeats this loop per pass, and `maxIterations` counts iterations across all of them. The think, act and observe lifecycle phases are the hook points around these iterations; the kernel's own act and verify [capabilities](/concepts/how-it-fits/#kernel-capability) are the code that runs inside them.

**Token tracking**: After each LLM call, `response.usage.totalTokens` is accumulated in the execution context.

**Context window management**: Before each LLM call, messages are truncated via `ContextWindowManager.truncate()` to stay within token limits.

**Memory integration**: During the Observe phase, tool results are logged as episodic memories via `MemoryService.logEpisode()`.

### 6. Verify (optional)

Calls `VerificationService.verify(response, input)`:
- Runs semantic entropy, fact decomposition, self-consistency, and NLI checks
- Stores `verificationScore` and `riskLevel` in context metadata
- Score and risk available via lifecycle hooks

Requires: `.withVerification()`

### 7. Memory Flush

Persists the session:
- Calls `MemoryService.snapshot()` to save session state
- Calls `MemoryService.flush()` to generate the memory.md projection
- Stores messages, key decisions, and cost data for future context

### 8. Cost Track (optional)

Calls `CostService.recordCost()` with accumulated token/cost data:
- Records model tier, token counts, latency, and estimated cost
- Updates budget tracking (per-session, daily, monthly)

Requires: `.withCostTracking()`

### 9. Audit (optional)

Logs an audit trail entry via `ObservabilityService.info()`:
- Task summary with ID, agent, iterations, tokens used
- Cost, strategy, duration, and completion status
- Full audit trail for compliance and debugging

Requires: `.withObservability()` or `.withAudit()`

### 10. Complete

Builds the final `TaskResult`:
- `output`: The agent's response text
- `success`: Whether the task completed without errors
- `metadata`: Duration, cost, tokens used, strategy, step count

## EventBus Integration

When `.withEvents()` (or any feature that wires an EventBus) is active, every meaningful lifecycle moment emits a typed event. `agent.subscribe()` is overloaded — pass a tag to get the event payload automatically narrowed to that type:

```typescript
// Tag-filtered: event payload is narrowed — no _tag check, no cast
const unsub = await agent.subscribe("AgentCompleted", (event) => {
  console.log(event.totalTokens, event.durationMs); // fully typed
});

// Catch-all: receives the full AgentEvent union
const unsub2 = await agent.subscribe((event) => {
  if (event._tag === "ToolCallStarted") console.log(event.toolName);
});
```

**Complete event stream for a typical run:**

```
AgentStarted              { taskId, agentId, provider, model, timestamp }
ExecutionPhaseEntered     { taskId, phase }
ExecutionHookFired        { taskId, phase, timing: "before"|"after" }
  MemoryBootstrapped        { agentId, tier }
ExecutionPhaseCompleted   { taskId, phase, durationMs }
  LLMRequestStarted         { taskId, requestId, model, provider, contextSize }
  LLMRequestCompleted       { taskId, requestId, tokensUsed, durationMs }     ← same requestId
  ReasoningStepCompleted    { taskId, strategy, step, thought|action|observation }
  ToolCallStarted           { taskId, toolName, callId }
  ToolCallCompleted         { taskId, toolName, callId, success, durationMs }
  FinalAnswerProduced       { taskId, strategy, answer, iteration, totalTokens }
  GuardrailViolationDetected{ taskId, violations, score, blocked }   ← on block only
  MemoryFlushed             { agentId }
AgentCompleted            { taskId, agentId, totalIterations, totalTokens, durationMs }
TaskCompleted             { taskId, success }
```

A run that pauses at an approval gate or a pending interaction has not ended, so it publishes no `AgentCompleted` / `TaskCompleted`. Read the pause from the result (`status: "awaiting-approval"` + `pendingApproval`, or `"awaiting-interaction"` + `pendingInteraction`); the resumed run publishes the terminal events when it ends.

All events carry the correct `taskId` for cross-event correlation. The `LLMRequestStarted` / `LLMRequestCompleted` pair share a `requestId` so you can measure exact LLM latency.

For direct EventBus access in Effect programs, the `TypedEventHandler<T>` helper lets you define handlers outside of inline callbacks:

<!-- docs-skip-typecheck -->
```typescript
import { Effect } from "effect";
import type { TypedEventHandler } from "@reactive-agents/core";
import { EventBus } from "@reactive-agents/core";

const onStep: TypedEventHandler<"ReasoningStepCompleted"> = (event) =>
  Effect.log(`Step ${event.step} [${event.strategy}]: ${event.thought ?? event.action}`);

yield* EventBus.pipe(Effect.flatMap((eb) => eb.on("ReasoningStepCompleted", onStep)));
```

## Observability Integration

When `.withObservability()` is enabled, every phase is wrapped in a trace span:

```
execution.phase.bootstrap      → span with taskId, agentId attributes
execution.phase.guardrail      → span with phase timing
execution.phase.think          → span with LLM latency
...
```

Counters are incremented on phase completion/error, and durations are recorded as histogram metrics. You get full distributed tracing across the entire lifecycle.

## Lifecycle Hooks

Every phase supports three hook timings:

| Timing | When | Use Case |
|--------|------|----------|
| `before` | Before phase executes | Modify context, add data, log |
| `after` | After phase completes | Transform output, record metrics |
| `on-error` | When phase fails | Custom error handling, alerting |

```typescript
import { Effect } from "effect";

agent.withHook({
  phase: "think",
  timing: "before",
  handler: (ctx) => {
    // think receives { phase, iteration, state } per kernel iteration; engine phases get the full ExecutionContext
    if (!("metadata" in ctx)) {
      console.log(`Iteration ${ctx.iteration}, tokens: ${ctx.state.tokens}`);
    }
    return Effect.succeed(ctx);
  },
});
```

## Agent States

```
idle → bootstrapping → running → [paused] → [verifying] → flushing → completed
                                                                     → failed
```
