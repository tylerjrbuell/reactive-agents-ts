import { test, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EventBus, EventBusLive } from "@reactive-agents/core"
import { TraceRecorderService, TraceRecorderServiceLive } from "../src/recorder"
import { TraceBridgeLayer } from "../src/layer"

test("bridges EventBus EntropyScored into TraceRecorder as entropy-scored", async () => {
  const program = Effect.gen(function* () {
    const bus = yield* EventBus
    const recorder = yield* TraceRecorderService
    yield* bus.publish({
      _tag: "EntropyScored",
      taskId: "run-r1",
      iteration: 1,
      composite: 0.5,
      sources: { token: 0.1, structural: 0.2, semantic: 0.3, behavioral: 0.4, contextPressure: 0.0 },
      trajectory: { derivative: 0, shape: "flat", momentum: 0 },
      confidence: "high",
      modelTier: "frontier",
      iterationWeight: 1,
    })
    // Give the subscription a tick to process
    yield* Effect.sleep("50 millis")
    return yield* recorder.snapshot("run-r1")
  })

  const layers = Layer.provideMerge(
    TraceBridgeLayer,
    Layer.mergeAll(EventBusLive, TraceRecorderServiceLive({ dir: null }))
  )
  const result = await Effect.runPromise(program.pipe(Effect.provide(layers)))
  expect(result.some((e) => e.kind === "entropy-scored")).toBe(true)
})

test("bridges EventBus ReactiveDecision into TraceRecorder as decision-evaluated", async () => {
  const program = Effect.gen(function* () {
    const bus = yield* EventBus
    const recorder = yield* TraceRecorderService
    yield* bus.publish({
      _tag: "ReactiveDecision",
      taskId: "run-r2",
      iteration: 2,
      decision: "early-stop",
      reason: "entropy converged",
      entropyBefore: 0.8,
      entropyAfter: 0.2,
    })
    yield* Effect.sleep("50 millis")
    return yield* recorder.snapshot("run-r2")
  })

  const layers = Layer.provideMerge(
    TraceBridgeLayer,
    Layer.mergeAll(EventBusLive, TraceRecorderServiceLive({ dir: null }))
  )
  const result = await Effect.runPromise(program.pipe(Effect.provide(layers)))
  expect(result.some((e) => e.kind === "decision-evaluated")).toBe(true)
})

test("bridges EventBus StrategySwitched into TraceRecorder as strategy-switched", async () => {
  const program = Effect.gen(function* () {
    const bus = yield* EventBus
    const recorder = yield* TraceRecorderService
    yield* bus.publish({
      _tag: "StrategySwitched",
      taskId: "run-r3",
      from: "react",
      to: "plan-execute-reflect",
      reason: "high entropy",
      timestamp: Date.now(),
    })
    yield* Effect.sleep("50 millis")
    return yield* recorder.snapshot("run-r3")
  })

  const layers = Layer.provideMerge(
    TraceBridgeLayer,
    Layer.mergeAll(EventBusLive, TraceRecorderServiceLive({ dir: null }))
  )
  const result = await Effect.runPromise(program.pipe(Effect.provide(layers)))
  expect(result.some((e) => e.kind === "strategy-switched")).toBe(true)
})

// Wave C.2 slice 3 — the run ledger reaches the trace stream through the SAME
// bridge, not a bespoke path. Red-on-cut: drop the `LedgerEntryAppended` case
// from normalize.ts and this event falls to `default: null` — never recorded.
test("bridges EventBus LedgerEntryAppended into TraceRecorder as ledger-entry", async () => {
  const program = Effect.gen(function* () {
    const bus = yield* EventBus
    const recorder = yield* TraceRecorderService
    yield* bus.publish({
      _tag: "LedgerEntryAppended",
      agentId: "agent-1",
      taskId: "run-r4",
      entries: [
        { kind: "tool-invocation", seq: 0, iteration: 1, toolName: "file-read" },
        { kind: "tool-result", seq: 1, iteration: 1, success: true, pass: "sub-agent:worker" },
      ],
      timestamp: Date.now(),
    })
    yield* Effect.sleep("50 millis")
    return yield* recorder.snapshot("run-r4")
  })

  const layers = Layer.provideMerge(
    TraceBridgeLayer,
    Layer.mergeAll(EventBusLive, TraceRecorderServiceLive({ dir: null }))
  )
  const result = await Effect.runPromise(program.pipe(Effect.provide(layers)))
  const ledgerEv = result.find((e) => e.kind === "ledger-entry") as
    | { entries: ReadonlyArray<Record<string, unknown>> }
    | undefined
  expect(ledgerEv).toBeDefined()
  expect(ledgerEv?.entries).toHaveLength(2)
  expect(ledgerEv?.entries[1].pass).toBe("sub-agent:worker")
})

test("ignores unknown event types without crashing", async () => {
  const program = Effect.gen(function* () {
    const bus = yield* EventBus
    const recorder = yield* TraceRecorderService
    // Publish a known event first so we have something to check
    yield* bus.publish({
      _tag: "Custom",
      type: "some-unknown-event",
      payload: {},
    })
    yield* Effect.sleep("50 millis")
    // No crash — recorder has no events from unknown types
    return yield* recorder.snapshot("unknown-run")
  })

  const layers = Layer.provideMerge(
    TraceBridgeLayer,
    Layer.mergeAll(EventBusLive, TraceRecorderServiceLive({ dir: null }))
  )
  const result = await Effect.runPromise(program.pipe(Effect.provide(layers)))
  expect(result).toHaveLength(0)
})

test("skips EnvironmentChanged events and writes zero orphan JSONL files on flushAll", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trace-layer-env-"))
  try {
    const program = Effect.gen(function* () {
      const bus = yield* EventBus
      const recorder = yield* TraceRecorderService
      yield* bus.publish({
        _tag: "EnvironmentChanged",
        sessionId: "session-orphan-1",
        changes: [{ kind: "tools", summary: "added tool: file-read" }],
        timestamp: Date.now(),
      })
      yield* Effect.sleep("50 millis")
      yield* recorder.flushAll()
      return yield* recorder.snapshot("session-orphan-1")
    })

    const layers = Layer.provideMerge(
      TraceBridgeLayer,
      Layer.mergeAll(EventBusLive, TraceRecorderServiceLive({ dir }))
    )
    const snapshot = await Effect.runPromise(program.pipe(Effect.provide(layers)))
    expect(snapshot).toHaveLength(0)
    expect(readdirSync(dir)).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("skips synthetic non-run IDs on flushAll while normal runs still write <runId>.jsonl", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trace-layer-synth-"))
  try {
    const makeExchange = (taskId: string) => ({
      _tag: "LLMExchangeEmitted" as const,
      taskId,
      iteration: 0,
      provider: "test",
      model: "test-model",
      requestKind: "completeStructured" as const,
      systemPrompt: undefined,
      messages: [{ role: "user" as const, content: "ping" }],
      toolSchemaNames: [],
      response: { content: "{}" },
      timestamp: Date.now(),
    })

    const program = Effect.gen(function* () {
      const bus = yield* EventBus
      const recorder = yield* TraceRecorderService
      yield* bus.publish(makeExchange("structured-output"))
      yield* bus.publish(makeExchange("llm-direct"))
      yield* bus.publish(makeExchange("classify-tool-relevance"))
      yield* bus.publish({
        _tag: "AgentStarted",
        taskId: "run-normal-1",
        agentId: "agent-1",
        provider: "test",
        model: "test-model",
        task: "hello",
        timestamp: Date.now(),
      })
      yield* bus.publish({
        _tag: "AgentCompleted",
        taskId: "run-normal-1",
        agentId: "agent-1",
        success: true,
        totalIterations: 1,
        totalTokens: 10,
        durationMs: 5,
      })
      yield* Effect.sleep("50 millis")
      yield* recorder.flushAll()
    })

    const layers = Layer.provideMerge(
      TraceBridgeLayer,
      Layer.mergeAll(EventBusLive, TraceRecorderServiceLive({ dir }))
    )
    await Effect.runPromise(program.pipe(Effect.provide(layers)))

    const files = readdirSync(dir).sort()
    expect(files).toEqual(["run-normal-1.jsonl"])
    const content = readFileSync(join(dir, "run-normal-1.jsonl"), "utf8")
    expect(content).toContain('"kind":"run-started"')
    expect(content).toContain('"kind":"run-completed"')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
