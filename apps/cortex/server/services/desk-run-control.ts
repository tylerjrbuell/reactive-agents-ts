/**
 * Pause / Stop / Terminate of one live desk run, shared by `runner-service.ts`. Each answers at once and
 * never after waiting on the run: the framework honours a Pause or Stop only at its next step, so the
 * wait for that (and the grace window before a Stop is ended like Terminate) runs in a forked fiber, and
 * the run's own stop events (the push to the UI) report the end. The answer words are `run-interrupt.ts`'s:
 * `pending` = a live durable run is ending with a saved place to continue from, `not-live` = nothing to wait for.
 */
import { Effect } from "effect";
import { emitErrorSwallowed, errorTag } from "@reactive-agents/core";
import type { ReactiveAgent } from "@reactive-agents/runtime";
import { cortexLog } from "../cortex-log.js";
import type { StopControl } from "./desk-continue.js";
import { durableApprovals } from "./durable-approvals.js";
import { interruptLiveRun, settledWithin, type InterruptOutcome } from "./run-interrupt.js";

/** The slice of an active desk run the controls read. */
export interface ControlledRun {
  readonly runId: string;
  readonly agent: ReactiveAgent;
  readonly settled?: Promise<void>;
  readonly control?: StopControl;
}

/** What the controls need from the runner. */
export interface DeskRunControlDeps<R extends ControlledRun> {
  /** How long a Pause / Stop waits for a step boundary before the run is ended like Terminate. */
  readonly stopGraceMs: number;
  /** Abort the run and tear it down (the runner's shared teardown). */
  readonly endRun: (run: R) => Effect.Effect<void>;
}

/** Build the three controls over the runner's teardown. */
export const deskRunControl = <R extends ControlledRun>({ stopGraceMs, endRun }: DeskRunControlDeps<R>) => {
  const swallowed = (site: string) => (err: unknown) => emitErrorSwallowed({ site: `cortex/server/services/desk-run-control.ts:${site}`, tag: errorTag(err) });

  const pause = (run: R): Effect.Effect<InterruptOutcome> =>
    Effect.gen(function* () {
      const pauseInProcess = Effect.promise(() => run.agent.pause()).pipe(Effect.catchAll(swallowed("pause")));
      // A durable run ends at its next iteration boundary with a saved place to continue from (`pauseRun`).
      if (run.agent.activeRunIds().length > 0) {
        if (run.control) run.control.requested ??= "stop";
        yield* Effect.forkDaemon(
          Effect.promise(() => interruptLiveRun(run.agent, "pause", stopGraceMs)).pipe(
            Effect.flatMap((out) => (out === "not-live" ? pauseInProcess : Effect.void)),
          ),
        );
        return "pending" as const;
      }
      yield* pauseInProcess;
      return "not-live" as const;
    });

  const stop = (run: R): Effect.Effect<InterruptOutcome> =>
    Effect.gen(function* () {
      // A second Stop (or a Stop after a Pause) while the first is still waiting, or a run held at a
      // question, is ended like Terminate now instead of waiting out the grace window again.
      const escalate = run.control?.requested !== undefined;
      if (run.control?.requested === "terminate") return "pending" as const;
      if (run.control) run.control.requested ??= "stop";
      // A durable run ends at its next iteration boundary with a saved place to continue from (`stopRun`);
      // one past the grace window is ended like Terminate (the framework still keeps it continuable).
      if (run.agent.activeRunIds().length > 0) {
        const heldAtQuestion = (yield* Effect.promise(() => durableApprovals.listLiveInteractions())).some((r) => r.runId === run.runId);
        if (escalate || heldAtQuestion) {
          yield* Effect.forkDaemon(endRun(run));
          return "pending" as const;
        }
        yield* Effect.forkDaemon(
          Effect.promise(() => interruptLiveRun(run.agent, "stop", stopGraceMs)).pipe(
            Effect.flatMap((out) => (out === "pending" ? endRun(run) : Effect.void)),
          ),
        );
        return "pending" as const;
      }
      if (escalate) {
        yield* Effect.forkDaemon(endRun(run));
        return "pending" as const;
      }
      yield* Effect.promise(() => run.agent.stop("Cortex UI stop")).pipe(Effect.catchAll(swallowed("stop")));
      // Graceful first; a run still going after the grace window is ended like Terminate.
      yield* Effect.forkDaemon(
        settledWithin(run.settled, stopGraceMs).pipe(
          Effect.flatMap((done) => {
            if (done) return Effect.void;
            cortexLog("info", "runner", "stop: no phase boundary within the grace window; terminating", { runId: run.runId, stopGraceMs });
            return endRun(run);
          }),
        ),
      );
      return "not-live" as const;
    });

  const terminate = (run: R): Effect.Effect<void> =>
    Effect.gen(function* () {
      // Already being terminated: the first request's teardown is under way.
      if (run.control?.requested === "terminate") return;
      if (run.control) run.control.requested = "terminate";
      // Aborting and waiting for the run to settle runs off the request; the run's stop event reports the end.
      yield* Effect.forkDaemon(endRun(run));
    });

  return { pause, stop, terminate };
};
