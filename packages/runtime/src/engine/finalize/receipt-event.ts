/**
 * Publishes the core event `RunReceiptRecorded` once a run's trust receipt is
 * final, so any bus observer (a Cortex reporter, an exporter) sees the receipt
 * without holding the run's `AgentResult`.
 *
 * Both exits of a run reach this one helper: `run()` (agent/run-task-effect.ts,
 * after receipt signing) and `runStream()` (engine/execute-stream.ts, when it
 * attaches the receipt to `StreamCompleted`). A paused run carries no receipt,
 * so it publishes nothing; a resumed run publishes at its own end. A missing
 * bus or a failed publish never fails the run.
 */
import { Effect } from "effect";
import { EventBus, emitErrorSwallowed, errorTag, type AgentEvent, type TrustReceipt } from "@reactive-agents/core";

/** Publish `RunReceiptRecorded` for a terminal run; a no-op when `receipt` is undefined. */
export const publishRunReceipt = (run: {
  readonly taskId: string;
  readonly agentId: string;
  readonly receipt: TrustReceipt | undefined;
}): Effect.Effect<void> => {
  const { receipt } = run;
  if (receipt === undefined) return Effect.void;
  return Effect.gen(function* () {
    const bus = yield* Effect.serviceOption(EventBus);
    if (bus._tag !== "Some") return;
    yield* bus.value
      .publish({
        _tag: "RunReceiptRecorded",
        taskId: run.taskId,
        agentId: run.agentId,
        receipt,
        timestamp: Date.now(),
      } satisfies AgentEvent)
      .pipe(
        Effect.catchAllCause((cause) =>
          emitErrorSwallowed({
            site: "runtime/src/engine/finalize/receipt-event.ts:RunReceiptRecorded",
            tag: errorTag(cause),
          }),
        ),
      );
  });
};
