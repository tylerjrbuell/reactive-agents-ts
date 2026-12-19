// packages/trace/src/layer.ts
import { Effect, Layer } from "effect"
import { EventBus } from "@reactive-agents/core"
import type { AgentEvent } from "@reactive-agents/core"
import { TraceRecorderService } from "./recorder.js"
import { toTraceEvent } from "./normalize.js"
import { emitErrorSwallowed, errorTag } from "@reactive-agents/core";

// ─── Sequence counter ───

// Global monotonic counter — intentionally cross-run so batch-analysis tooling
// can sort events from multiple runs without per-run clocks. seq is unique within
// a single process lifetime. For per-run monotonicity, use the runId+seq pair.
let globalSeq = 0
function nextSeq(): number {
  return globalSeq++
}

// ─── Non-run filter ───

/**
 * Synthetic task IDs emitted by standalone helper calls outside a tracked run.
 * Buffering them in the trace recorder produces orphaned JSONL files on
 * `flushAll()` that lack `run-started` and any terminal event.
 */
const SYNTHETIC_NON_RUN_IDS: ReadonlySet<string> = new Set([
  "structured-output",
  "llm-direct",
  "classify-tool-relevance",
])

// ─── Layer ───

/**
 * TraceBridgeLayer — subscribes to the EventBus and converts reactive events
 * into TraceEvents recorded by the TraceRecorderService.
 *
 * Requires: EventBus, TraceRecorderService
 *
 * Lifecycle: subscription is registered when the layer scope opens and
 * automatically unregistered when the scope closes.
 */
export const TraceBridgeLayer: Layer.Layer<
  never,
  never,
  EventBus | TraceRecorderService
> = Layer.scopedDiscard(
  Effect.gen(function* () {
    const bus = yield* EventBus
    const recorder = yield* TraceRecorderService

    const handler = (event: AgentEvent): Effect.Effect<void, never> =>
      Effect.gen(function* () {
        // Session-level event: never has `run-started`, and the turn's run
        // trace already records the environment update via
        // `harness-signal-injected`. Keep `toTraceEvent(EnvironmentChanged)`
        // intact in normalize.ts for direct callers, but do not record it as a
        // standalone run file here.
        if (event._tag === "EnvironmentChanged") {
          return
        }
        const traced = toTraceEvent(event, nextSeq())
        if (traced !== null && !SYNTHETIC_NON_RUN_IDS.has(traced.runId)) {
          yield* recorder.emit(traced)
        }
        // Flush pending events to disk when a run ends. RunCostFinalized can
        // arrive after the run-end flush (background debrief); flushing it too
        // appends the late record to the same run file instead of leaving it
        // pending until the layer closes.
        if (
          event._tag === "AgentCompleted" ||
          event._tag === "AgentAborted" ||
          event._tag === "RunPaused" ||
          event._tag === "TaskFailed" ||
          event._tag === "RunCostFinalized"
        ) {
          yield* recorder.flush(event.taskId)
        }
      })

    const unsubscribe = yield* bus.subscribe(handler)

    yield* Effect.addFinalizer(() =>
      recorder.flushAll().pipe(
        Effect.catchAll((err) => emitErrorSwallowed({ site: "trace/src/layer.ts:179", tag: errorTag(err) })),
        Effect.andThen(Effect.sync(() => unsubscribe())),
      )
    )
  })
)
