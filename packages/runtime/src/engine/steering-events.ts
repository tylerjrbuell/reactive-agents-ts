/**
 * steering-events.ts — a run's steering messages on the EventBus and the stream.
 *
 * `UserSteeringQueued` is published when the run's {@link RunController}
 * accepts a message. `UserSteeringApplied` is published by the kernel at the
 * boundary that feeds it to the model; for a streamed run it also surfaces as
 * the stream's `SteeringApplied` event.
 */
import { Effect, Runtime } from "effect";
import { EventBus, emitErrorSwallowed, errorTag, type RunControllerLike } from "@reactive-agents/core";
import { RunController } from "../run-controller.js";
import type { AgentStreamEvent } from "../stream-types.js";
import type { EbLike } from "./runtime-context.js";

/** {@link bindSteeringEvents} on whatever EventBus the current runtime provides (none: no-op); no stream. */
export const bindSteeringEventsOnBus = (controller: RunControllerLike | undefined, runId: string): Effect.Effect<void> =>
  Effect.serviceOption(EventBus).pipe(
    Effect.flatMap((bus) => bindSteeringEvents(controller, bus._tag === "Some" ? (bus.value as EbLike) : null, runId)),
    Effect.asVoid,
  );

/**
 * Publish `UserSteeringQueued` (under `runId`, the id the kernel's events
 * carry) for each message `controller` accepts, and, when `toStream` is given,
 * hand each `UserSteeringApplied` of that run to it as `SteeringApplied`.
 * Each bus event publishes on its own forked fiber (`steer` is synchronous
 * and must not wait on bus subscribers). A no-op without a bus or when the
 * controller is not a {@link RunController}. Returns the release of the bus
 * subscription (a no-op when none was made); call it when the run ends.
 */
export const bindSteeringEvents = (
  controller: RunControllerLike | undefined,
  eb: EbLike | null,
  runId: string,
  toStream?: (event: AgentStreamEvent) => void,
): Effect.Effect<() => void> =>
  Effect.gen(function* () {
    const none = (): void => undefined;
    if (eb === null || !(controller instanceof RunController)) return none;
    const runFork = Runtime.runFork(yield* Effect.runtime<never>());
    controller.publishSteeringTo((message) => {
      runFork(
        eb
          .publish({ _tag: "UserSteeringQueued", runId, id: message.id, text: message.text, timestamp: message.queuedAt })
          .pipe(
            Effect.catchAllDefect((defect) =>
              emitErrorSwallowed({ site: "runtime/src/engine/steering-events.ts:queued", tag: errorTag(defect) }),
            ),
          ),
      );
    });
    if (toStream === undefined) return none;
    return yield* eb.on("UserSteeringApplied", (event) =>
      Effect.sync(() => {
        if (event.runId === runId) toStream({ _tag: "SteeringApplied", id: event.id, iteration: event.iteration });
      }),
    );
  });
