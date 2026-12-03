---
title: Streaming
type: how-to
mixed: true
description: >-
  Token-by-token output streaming with two density modes, fiber-isolated
  concurrent streams, and adapters for SSE, ReadableStream, and AsyncIterable.
sidebar:
  order: 14
topic: streaming
updated: "0.18"
related:
  - cookbook/streaming-responses
  - guides/web-integration
  - reference/builder-api/agent-runtime
---

Agent streaming delivers LLM tokens to your UI the moment they're generated — no waiting for the full response. The `runStream()` API emits a discriminated union of events that you consume with a standard `for await...of` loop, and two **density modes** let you choose between minimal overhead (tokens only) and full lifecycle visibility (phases, tools, thoughts). Concurrent streams are fiber-isolated via Effect-TS `FiberRef`, so multiple callers never see each other's tokens.

## Quick Start

```typescript
import { ReactiveAgents } from "@reactive-agents/runtime";

const agent = await ReactiveAgents.create()
  .withName("streamer")
  .withProvider("anthropic")
  .withReasoning()
  .withStreaming({ density: "tokens" })
  .build();

for await (const event of agent.runStream("Write a haiku about Effect-TS")) {
  if (event._tag === "TextDelta") process.stdout.write(event.text);
  if (event._tag === "StreamCompleted") console.log("\nDone!");
}

await agent.dispose();
```

`.withStreaming()` sets the default density. `runStream()` returns an `AsyncGenerator<AgentStreamEvent>` — each iteration yields the next event.

## Stream Events

Every event carries a `_tag` discriminant. Narrow with `switch` or `if` — TypeScript infers the payload automatically.

<!-- docs-skip-typecheck -->
```typescript
type AgentStreamEvent =
  | { _tag: "TextDelta"; text: string }
  | { _tag: "StreamCompleted"; output: string; metadata: AgentResultMetadata; taskId?: string; agentId?: string; toolSummary?: ToolSummaryEntry[] }
  | { _tag: "StreamError"; cause: string }
  | { _tag: "StreamCancelled"; reason: string }
  | { _tag: "IterationProgress"; iteration: number; maxIterations: number; tokensUsed: number }
  | { _tag: "ApprovalRequested"; runId: string; gateId: string; toolName: string; args: unknown }
  | { _tag: "InteractionRequested"; runId: string; interactionId: string; kind: string; prompt: string; schema: unknown }
  | { _tag: "PhaseStarted"; phase: string; timestamp: number }
  | { _tag: "PhaseCompleted"; phase: string; durationMs: number }
  | { _tag: "ThoughtEmitted"; content: string; iteration: number }
  | { _tag: "ExitGateDecision"; decision: "repair" | "handoff" | "accept-unfinished"; outstanding: readonly string[]; iteration: number }
  | { _tag: "ToolCallStarted"; toolName: string; callId: string; args?: unknown }
  | { _tag: "ToolCallCompleted"; toolName: string; callId: string; durationMs: number; success: boolean }
  | { _tag: "StructuredOutputReported"; taskId: string; strategy?: string; report: StructuredOutputReport }
  | { _tag: "TokenUsage"; callId: string; tokensTotal: number; tokensIn?: number; tokensOut?: number; estimated: boolean; cacheReadTokensIn?: number; cacheCreationTokensIn?: number; model: string; provider: string; durationMs: number; firstTokenMs?: number; costUsd?: number; priceSource?: PriceSource; iteration?: number };

interface ToolSummaryEntry {
  toolName: string;
  calls: number;
  successRate: number;  // 0.0–1.0
}
```

### Always Emitted

These events are emitted regardless of density mode:

<div class="api-entries">

#### `TextDelta`

*Shape:* `{ text: string }`

A text token from the LLM. High-frequency during inference.

#### `StreamCompleted`

*Shape:* `{ output, metadata, taskId?, agentId?, toolSummary?, object?, objectError?, objectReport? }`

Execution succeeded. Always the last event on a successful stream. `toolSummary` contains per-tool call counts and success rates. The `object*` fields are set when the turn ran with `runStream(task, { outputSchema })`; see [Typed Structured Output](/guides/structured-output/#a-schema-for-one-turn).

#### `StreamError`

*Shape:* `{ cause: string }`

Execution failed. Always the last event on a failed stream.

#### `StreamCancelled`

*Shape:* `{ reason: string }`

Stream was aborted via `AbortSignal` or `terminate()`. Always the last event on a cancelled stream. After `terminate()` it waits (at most 1 s) until the run's in-flight work is interrupted.

#### `RunControlRequested`

*Shape:* `{ kind, requestedAt }`

`pause()`, `stop()` or `terminate()` changed the run. `kind` is `"pause" | "stop" | "terminate"`.

#### `RunControlApplied`

*Shape:* `{ kind, requestedAt, appliedAt, latencyMs }`

The run honored the request. Comes before the terminal event. See [How fast control takes effect](/guides/durable-execution/#how-fast-control-takes-effect).

#### `IterationProgress`

*Shape:* `{ iteration, maxIterations, tokensUsed }`

Emitted at the start of each reasoning iteration. Useful for progress bars and loop monitoring.

#### `ApprovalRequested`

*Shape:* `{ runId, gateId, toolName, args }`

The run is waiting in process for a person to approve or deny a gated tool call (`.withApprovalPolicy({ mode: "detach" })` without durable runs). Answer with `agent.approveRun(runId)` / `agent.denyRun(runId, reason)`; the stream stays open and continues. See [Human-in-the-Loop Approval](/guides/durable-hitl/).

#### `InteractionRequested`

*Shape:* `{ runId, interactionId, kind, prompt, schema }`

The run is waiting in process for the user to answer a `request_user_input` question (`.withUserInteraction()` without durable runs). Answer with `agent.respondToInteraction(runId, interactionId, value)`; the stream stays open and the run continues with the answer. With `.withDurableRuns()` the run pauses instead and the question arrives as `StreamCompleted.pendingInteraction`. See [Human-in-the-Loop Approval](/guides/durable-hitl/#asking-the-user-a-question-live).

</div>

### Full Density Only

These events are only emitted when density is `"full"`:

| Event | Shape | Description |
|-------|-------|-------------|
| `PhaseStarted` | `{ phase, timestamp }` | A lifecycle phase (bootstrap, think, act, etc.) started. |
| `PhaseCompleted` | `{ phase, durationMs }` | A lifecycle phase completed with its duration. |
| `ThoughtEmitted` | `{ content, iteration }` | The model's own reasoning for one kernel iteration. The same for every strategy: a strategy's control steps (plan generation, reflection verdicts) are not thoughts. Plans arrive as `ChecklistUpdated` plan rows, goal checks as `ExitGateDecision`. |
| `ExitGateDecision` | `{ decision, outstanding, iteration }` | An exit gate did not simply accept the answer. `"repair"`: the exit was denied once and the run continues on `outstanding`. `"handoff"`: the run stops with items unfinished and returns a labelled partial. `"accept-unfinished"`: the run stops on its honest failure, naming what stayed outstanding. One shape for the kernel and every strategy; a clean accept emits nothing. |
| `ToolCallStarted` | `{ toolName, callId, args? }` | A tool call began execution. `args` holds the arguments it runs with (after repair) when the emitter has them, so a UI can show a long-running call before it finishes. |
| `StructuredOutputReported` | `{ taskId, strategy?, report }` | A structured-output extraction finished. `report` says how the value was obtained or why extraction failed. See [Extraction provenance](/guides/structured-output/#extraction-provenance-extractstructuredoutput). |
| `ToolCallCompleted` | `{ toolName, callId, durationMs, success }` | A tool call finished with its duration and success status. |
| `SubAgentActivity` | `{ run: { runId, parentRunId?, depth, name, key }, event }` | Activity from a delegated sub-agent, wrapping the same event shapes as the parent stream (`PhaseStarted`, `ToolCallStarted`, `StreamCompleted`, …). Key blocks by `run.key` (the child task id), which is stable. |
| `ChecklistUpdated` | `{ checklist: ChecklistSnapshot, iteration }` | The live checklist changed. See [Live checklist](#live-checklist). |

### Live checklist

At full density the stream carries a live checklist, a projection of the same contract and ledger facts the exit gate judges. Each snapshot has two kinds of rows:

- **Requirement rows** come from the run's contract. Their status is gate truth: pending, done, or blocked (with a reason). Only these decide whether the checklist is "done".
- **Advisory rows** are the to-do items the model writes with the opt-in `todo` meta-tool. They show progress but never count toward done-ness: a model ticking every advisory item does not complete the run.

Advisory rows may carry `source: "inferred"` and an `evidence` ref (`{ seq, kind: "tool-result" | "artifact" | "requirement", detail }`). An inferred row is shown as done because a deterministic ledger match (a successful tool call, written artifact, or satisfied requirement that the item text names) followed the item. It stays advisory, counts like any advisory done row, and an explicit mark by the agent or user always wins and can reverse it. The `ChecklistInferred` bus event (and `checklist-inferred` trace event) records the evidence. There is no wire flag for "not marked done": a row still pending with no `source` (or `"explicit"`) after `StreamCompleted` is that case. This is display-side bookkeeping; no improvement claim is made, and it adds nothing to the model's request.

Delegated and parallel work appears as nested groups under the sub-agent's name; a child's requirements never change the root's done-ness. The checklist is display-only: turning it off (`.withObservability({ checklist: false })`) changes no LLM request. `todo` stays opt-in; enable it with `.withMetaTools({ todo: true, recall: true })` (the exact-set form drops `recall` unless you name it).

## Pause, stop and terminate

`pause()`, `stop()` and `terminate()` on a `runStream()` handle (and `agent.pauseRun()` / `agent.stopRun()`) each fire a `RunControlRequested` event, and later one `RunControlApplied` event of the same `kind` and `requestedAt`. A repeated verb, or one that changes nothing, fires no event. `RunControlApplied` always arrives before the stream's terminal event.

| Field | Event | Meaning |
|-------|-------|---------|
| `kind` | both | `"pause"`, `"stop"` or `"terminate"` |
| `requestedAt` | both | Epoch ms when the verb was called |
| `appliedAt` | `RunControlApplied` | Epoch ms when the run honored it |
| `latencyMs` | `RunControlApplied` | `appliedAt - requestedAt` |

What "applied" means: for `pause` the run froze and no next step starts; for `stop` the kernel took its stop exit; for `terminate` the run's in-flight work was interrupted.

A control verb acts on work in flight, not at the next iteration. `pause` and `stop` cut an in-flight model call (the runtime's tests pin this under 500 ms) but wait for a running tool to return and keep its result. Only `terminate` cuts a running tool. Details and the reason are in [How fast control takes effect](/guides/durable-execution/#how-fast-control-takes-effect).

On the client, `@reactive-agents/ui-core` turns these events into pending-button state: `controlFactsOf(type, payload)` reads either event into `{ type, kind, at?, latencyMs? }`, and `applyControlEvent` feeds it to the state helpers in [Agentic UI Core](/features/agentic-ui-core/#pause-stop-and-continue-a-run).

## Density Modes

| Mode | Events Emitted | Use Case |
|------|---------------|----------|
| `"tokens"` | TextDelta, StreamCompleted, StreamError, StreamCancelled, IterationProgress | Chat UIs — tokens and progress with minimal overhead |
| `"full"` | All event types | Dev tools, dashboards — full lifecycle visibility |

**Precedence:** per-call `options.density` > builder `.withStreaming({ density })` > config default > `"tokens"`.

```typescript
// Override density per call
for await (const event of agent.runStream("Analyze this data", { density: "full" })) {
  switch (event._tag) {
    case "TextDelta":
      process.stdout.write(event.text);
      break;
    case "PhaseStarted":
      console.log(`\n[${event.phase}] started`);
      break;
    case "PhaseCompleted":
      console.log(`[${event.phase}] ${event.durationMs}ms`);
      break;
    case "ThoughtEmitted":
      console.log(`  thought #${event.iteration}: ${event.content.slice(0, 80)}...`);
      break;
    case "ToolCallStarted":
      console.log(`  tool: ${event.toolName} (${event.callId})`);
      break;
    case "ToolCallCompleted":
      console.log(`  tool: ${event.toolName} ${event.success ? "ok" : "FAIL"} ${event.durationMs}ms`);
      break;
    case "StreamCompleted":
      console.log(`\nDone — ${event.output.length} chars`);
      break;
    case "StreamError":
      console.error(`\nError: ${event.cause}`);
      break;
  }
}
```

## Cancellation with AbortSignal

Pass a standard `AbortSignal` to cancel a running stream. When the signal fires, the execution fiber is interrupted and a `StreamCancelled` event is emitted as the final event.

```typescript
const controller = new AbortController();

// Cancel after 10 seconds
setTimeout(() => controller.abort(), 10_000);

for await (const event of agent.runStream("Write a long essay", { signal: controller.signal })) {
  if (event._tag === "TextDelta") process.stdout.write(event.text);
  if (event._tag === "StreamCancelled") {
    console.log("\nCancelled:", event.reason);
    break;
  }
  if (event._tag === "StreamCompleted") console.log("\nDone!");
}
```

**HTTP request abort (Next.js / Hono example):**

```typescript
// Next.js App Router route handler
export async function POST(req: Request) {
  const body = await req.json();

  return new Response(
    new ReadableStream({
      async start(controller) {
        for await (const event of agent.runStream(body.prompt, { signal: req.signal })) {
          if (event._tag === "TextDelta")
            controller.enqueue(new TextEncoder().encode(event.text));
          if (event._tag === "StreamCompleted" || event._tag === "StreamCancelled")
            controller.close();
        }
      },
    }),
    { headers: { "Content-Type": "text/plain; charset=utf-8" } },
  );
}
```

When the HTTP client closes the connection, `req.signal` fires automatically and the agent stops generating, saving tokens.

## AgentStream Adapters

The raw `runStream()` returns an `AsyncGenerator`. For HTTP servers and other environments, `AgentStream` provides four adapters that convert the underlying Effect stream.

### SSE

`AgentStream.toSSE(stream)` returns a standard `Response` with `Content-Type: text/event-stream`. Each event is JSON-encoded on a `data:` line. The forked fiber is interrupted when the HTTP client disconnects.

```typescript
import { ReactiveAgents, AgentStream } from "@reactive-agents/runtime";

const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withReasoning()
  .withStreaming()
  .build();

Bun.serve({
  port: 3000,
  async fetch(req) {
    if (new URL(req.url).pathname === "/stream") {
      const stream = await agent.runtime.runPromise(
        agent.engine.executeStream(task, { density: "tokens" }),
      );
      return AgentStream.toSSE(stream);
    }
    return new Response("Not found", { status: 404 });
  },
});
```

Client-side:

<!-- docs-skip-typecheck -->
```typescript
const source = new EventSource("/stream");
source.onmessage = (e) => {
  const event = JSON.parse(e.data);
  if (event._tag === "TextDelta") appendToUI(event.text);
  if (event._tag === "StreamCompleted") source.close();
};
```

### ReadableStream

`AgentStream.toReadableStream(stream)` returns a `ReadableStream<AgentStreamEvent>` compatible with the Web Streams API.

<!-- docs-skip-typecheck -->
```typescript
const readable = AgentStream.toReadableStream(effectStream);
const reader = readable.getReader();

while (true) {
  const { value, done } = await reader.read();
  if (done) break;
  if (value._tag === "TextDelta") process.stdout.write(value.text);
}
```

### AsyncIterable

`AgentStream.toAsyncIterable(stream)` converts the Effect stream into a standard `AsyncIterable<AgentStreamEvent>` for `for await...of` consumption. Works in Node 22.5+, Bun, and browsers.

<!-- docs-skip-typecheck -->
```typescript
for await (const event of AgentStream.toAsyncIterable(effectStream)) {
  if (event._tag === "TextDelta") process.stdout.write(event.text);
}
```

### Collect

`AgentStream.collect(stream)` accumulates the entire stream into a single `AgentResult` — equivalent to calling `agent.run()`. Useful when you need to pass a stream to both a UI and a final-result handler.

Collection preserves the same terminal truth as `agent.run()`: `success`, `terminatedBy`, and `goalAchieved` come from the `StreamCompleted` event, and `metadata.toolCalls` uses the same derivation as the non-streaming path. A failed or abstained run cannot collect as a success just because it was streamed.

<!-- docs-skip-typecheck -->
```typescript
const result = await AgentStream.collect(effectStream);
console.log(result.output);   // Full response text
console.log(result.success);  // true
console.log(result.metadata); // { stepsCount, tokensUsed, ... }
```

## How It Works

```
                        agent.runStream("prompt")
                                 │
                    ┌────────────▼────────────────┐
                    │   ExecutionEngine            │
                    │                              │
                    │   Queue.unbounded()          │
                    │       ▲            │         │
                    │       │            ▼         │
                    │   TextDelta   Stream.unfold  │──▶ AsyncGenerator
                    │       ▲            │         │
                    │       │            ▼         │
                    │   run's       StreamCompleted │
                    │   stream sink / StreamError   │
                    │       ▲                      │
                    │       │                      │
                    │   sink = (text) =>           │
                    │     Queue.offer(...)          │
                    │   execute(task)               │
                    │     .pipe(Effect.forkDaemon)  │
                    └──────────────────────────────┘
```

1. **Queue** — An unbounded `Queue<AgentStreamEvent>` acts as the bridge between the execution fiber and the consumer.
2. **Stream sink** — Each run has its own run scope, opened once at the run entry. Its stream sink is the callback the kernel calls for every text token during LLM streaming; `runStream()` sets it to push a `TextDelta` event onto the queue.
3. **Run isolation** — Every `runStream()` call opens a new run scope, so concurrent streams never share a sink. A sub-agent's scope starts with an empty sink, so its tokens never reach the parent's stream.
4. **forkDaemon** — Execution runs in a forked daemon fiber so the stream can yield events as they arrive rather than waiting for execution to complete.
5. **Stream.unfoldEffect** — Reads events from the queue one at a time, yielding each to the consumer. Stops after receiving a terminal event (`StreamCompleted` or `StreamError`).

## Configuration Reference

### StreamDensity

| Value | Events | Overhead |
|-------|--------|----------|
| `"tokens"` | TextDelta, StreamCompleted, StreamError, StreamCancelled, IterationProgress | Minimal — tokens and progress |
| `"full"` | All 10 event types | Higher — includes phase timing, tool tracking, thoughts |

### Builder Methods

| Method | Description |
|--------|-------------|
| `.withStreaming()` | Enable streaming with default `"tokens"` density |
| `.withStreaming({ density: "full" })` | Enable streaming with full event density |
| `agent.runStream(input)` | Stream with builder-configured density |
| `agent.runStream(input, { density: "full" })` | Stream with per-call density override |
| `agent.runStream(input, { signal })` | Stream with AbortSignal cancellation |
| `agent.runStream(input, { density: "full", signal })` | Density override + cancellation combined |
| `session.runStream(message, { density, signal })` | Stream a conversational session turn; records + persists the turn (engine-backed sessions) |

### EventBus Events

When streaming is active, two events are published to the EventBus:

| Event | When |
|-------|------|
| `AgentStreamStarted` | `runStream()` begins execution (includes `density`, `taskId`, `agentId`) |
| `AgentStreamCompleted` | Stream terminates (includes `success`, `durationMs`) |

## Context Pressure

A `ContextPressure` event is emitted once per model call. It reports how much of the model's context window the prompt uses:

- `tokensUsed` and `tokensAvailable`
- `utilizationPct`
- `level`: `"low" | "medium" | "high" | "critical"`
- `taskId`

Use it to show a live context meter. Cortex's chat meter reads it.

## Live Token Usage

A `TokenUsage` event is emitted at the completion of each LLM call (full density only). It carries the provider's per-call split:

- `callId` — the request id correlating the call
- `tokensTotal` — raw input + output (always present)
- `tokensIn` / `tokensOut` — provider-reported halves; absent when the provider did not split, never fabricated
- `estimated` — `true` when at least one half was derived rather than reported
- `cacheReadTokensIn` / `cacheCreationTokensIn` — provider-reported cache figures, absent when not reported
- `model`, `provider`, `durationMs`, `iteration`
- `costUsd` — the call's cost in USD; absent when the model's price is unknown (not free). Sum per-call costs with `sumCosts` / `addCost` from `@reactive-agents/core`, which mark the total incomplete instead of counting an unknown price as $0
- `priceSource` — where `costUsd` came from: `"provider-reported"`, `"price-book"`, `"user"` or `"unknown"`
- `firstTokenMs` — milliseconds to the first streamed output token; absent for non-streamed calls. Output rate is `tokensOut / ((durationMs - firstTokenMs) / 1000)`; without it, `tokensOut / durationMs` is only a lower bound

Cortex folds these into the per-turn strip and the Inspector's Context tab. Estimates are always marked with `~` and corrected as soon as a provider number arrives; the measured context ring still comes from `ContextPressure`.

## Pitfalls

- **Handle `StreamError`** — Always check for `StreamError` events. If you only listen for `TextDelta`, errors will be silently swallowed.
- **Output screens hold `TextDelta` until the run ends** — with `.withGuardrails()` or `.withBehavioralContracts()` the final output is screened after the model finishes, so the stream cannot show tokens it may still have to block. The deltas arrive together just before `StreamCompleted`; a blocked run ends with `StreamError` and its deltas are never delivered. The same rule holds for the `FinalAnswerProduced` EventBus event: it is published only after the screen passes.
- **Call `dispose()`** — After you're done streaming, call `agent.dispose()` to release the ManagedRuntime and any MCP subprocesses. Or use `await using` for automatic cleanup.
- **Streams are single-use** — Each `runStream()` call creates a new stream. You cannot replay or fork a stream — call `runStream()` again for a new execution.
- **SSE adapter runs in Effect context** — `AgentStream.toSSE()` calls `Effect.runFork` internally. If you need the stream within an existing Effect program, use `executeStream()` directly on the engine instead of the `agent.runStream()` facade.


## Session Streaming

Multi-turn sessions expose the same streaming primitive via `session.runStream()`:

```typescript
const session = agent.session();

for await (const event of session.runStream("Summarize the findings so far", { density: "full" })) {
  if (event._tag === "TextDelta") process.stdout.write(event.text);
  if (event._tag === "StreamCompleted") console.log("\nDone!");
}

// The turn is recorded into the session history and persisted when `persist: true`
console.log(session.history().map((m) => m.role)); // ["user", "assistant", ...]
```

`session.runStream(message, options?)` accepts `{ density?, signal? }` and returns a `RunHandle` (an async generator of `AgentStreamEvent` plus `pause`/`resume`/`stop`/`terminate`/`status`/`inspect` verbs). The turn is recorded into the session's history — and persisted to SQLite when the session was created with `persist: true` — after the terminal event, so follow-up `session.chat()` calls see the streamed reply.


## What's Next

- [Streaming Responses](/cookbook/streaming-responses/) — a worked example covering cancellation, SSE, and ReadableStream
- [Web Integration](/guides/web-integration/) — React, Vue, and Svelte hooks that consume these streams
- [Agentic UI Core](/features/agentic-ui-core/) — the headless engine the framework bindings share
