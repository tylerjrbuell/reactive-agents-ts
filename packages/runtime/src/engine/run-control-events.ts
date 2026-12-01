/**
 * Run-control timeline onto the EventBus and the run's stream: binds a run's
 * {@link RunController} so every pause / stop / terminate request and its
 * application publish as core's `RunControlRequested` / `RunControlApplied`
 * bus events (with the run's `taskId`) and as the same-named
 * `AgentStreamEvent`s. The controller's timeline (`_recordControl`) stays the
 * one source: this module only gives it a publisher.
 *
 * Stream delivery: pause and stop entries go onto the run's stream queue
 * synchronously when recorded, so an applied stop is queued before the
 * run's `StreamCompleted`. Terminate entries are left to
 * `streamCancelledTail` (agent/stream-pump.ts): a terminate aborts the stream consumer, so
 * nothing queued after it would be read; the tail yields them right before
 * `StreamCancelled` instead.
 */
import { Effect, Runtime } from "effect";
import { emitErrorSwallowed, errorTag, type RunControllerLike } from "@reactive-agents/core";
import { RunController, type RunControlBusEvent, type RunControlEvent } from "../run-controller.js";
import type { AgentStreamEvent } from "../stream-types.js";
import type { EbLike } from "./runtime-context.js";

/** The stream form of a control entry (the bus event without `taskId`). */
export const toRunControlStreamEvent = (event: RunControlEvent): AgentStreamEvent =>
  event._tag === "RunControlRequested"
    ? { _tag: "RunControlRequested", kind: event.kind, requestedAt: event.requestedAt }
    : {
        _tag: "RunControlApplied",
        kind: event.kind,
        requestedAt: event.requestedAt,
        appliedAt: event.appliedAt,
        latencyMs: event.latencyMs,
      };

/**
 * Publish `controller`'s control timeline on `eb` under `taskId`, and hand
 * its pause / stop entries to `toStream` (synchronously, in record order).
 * Each bus event publishes on its own forked fiber (the verbs are
 * synchronous and must not wait on bus subscribers), in the caller's runtime
 * so run-scoped context carries over. A no-op when the controller is not a
 * {@link RunController} (a test double without a timeline).
 */
export const publishRunControlEvents = (
  controller: RunControllerLike | undefined,
  eb: EbLike | null,
  taskId: string,
  toStream?: (event: AgentStreamEvent) => void,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (!(controller instanceof RunController)) return;
    if (eb === null && toStream === undefined) return;
    const runFork = Runtime.runFork(yield* Effect.runtime<never>());
    controller.publishControlTo(taskId, (event: RunControlBusEvent) => {
      if (toStream !== undefined && event.kind !== "terminate") toStream(toRunControlStreamEvent(event));
      if (eb === null) return;
      runFork(
        eb.publish(event).pipe(
          Effect.catchAllDefect((defect) =>
            emitErrorSwallowed({ site: "runtime/src/engine/run-control-events.ts:publish", tag: errorTag(defect) }),
          ),
        ),
      );
    });
  });
