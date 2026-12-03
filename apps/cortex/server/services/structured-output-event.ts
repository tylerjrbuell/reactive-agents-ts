import { Effect } from "effect";
import { emitErrorSwallowed, errorTag, type AgentEvent } from "@reactive-agents/core";
import type { CortexError } from "../errors.js";
import type { CortexIngestMessage } from "../types.js";

/** The slice of `CortexIngestService` a run path writes its own events through. */
export interface RunEventSink {
  readonly handleEvent: (agentId: string, runId: string, msg: CortexIngestMessage) => Effect.Effect<void, CortexError>;
}

/** What a run's typed structured output (`.withOutputSchema`) produced. */
export interface StructuredOutputResult {
  readonly object?: unknown;
  readonly objectError?: string | undefined;
  /** How the pipeline got (or failed to get) the object; also live as `StructuredOutputReported`. */
  readonly objectReport?: unknown;
}

/**
 * A run event Cortex writes itself from a run's result, for something the framework publishes on
 * no bus event (`StructuredOutputExtracted`, `RunReceiptRecorded`). The tag is Cortex's own, not a
 * framework `AgentEvent` variant, so the one cast to the framework union lives here instead of at
 * each call site.
 */
export function cortexSynthesizedEvent(
  tag: string,
  runId: string,
  agentId: string,
  fields: Readonly<Record<string, unknown>>,
): AgentEvent {
  return { _tag: tag, taskId: runId, agentId, ...fields } as unknown as AgentEvent;
}

/**
 * The synthetic `StructuredOutputExtracted` event the runner and the gateway ingest after a run
 * that returned a typed object.
 */
export function structuredOutputExtractedEvent(
  runId: string,
  agentId: string,
  result: StructuredOutputResult,
): AgentEvent {
  return cortexSynthesizedEvent("StructuredOutputExtracted", runId, agentId, {
    ...(result.object !== undefined ? { object: result.object } : {}),
    ...(result.objectError !== undefined ? { objectError: result.objectError } : {}),
    ...(result.objectReport !== undefined ? { objectReport: result.objectReport } : {}),
  });
}

/**
 * Store a finished run's typed structured output as its `StructuredOutputExtracted` event. A
 * result with neither `object` nor `objectError` stores nothing. Fire-and-forget: a store failure
 * is reported as a swallowed error and never fails the run.
 */
export function storeStructuredOutput(
  sink: RunEventSink,
  run: { readonly agentId: string; readonly runId: string },
  result: StructuredOutputResult,
): void {
  if (result.object === undefined && result.objectError === undefined) return;
  const event = structuredOutputExtractedEvent(run.runId, run.agentId, result);
  Effect.runFork(
    sink
      .handleEvent(run.agentId, run.runId, { v: 1, agentId: run.agentId, runId: run.runId, event })
      .pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "cortex/server/services/structured-output-event.ts:store", tag: errorTag(err) }))),
  );
}
