/**
 * run-control-race.ts — real-time run control for in-flight kernel work.
 *
 * Without this seam a pause or stop only takes hold at the next pass boundary
 * (`loop/iterate-run-ctl-checkpoint.ts`, `ctl.checkpoint()`): a 3 s model call
 * ran to the end before the run honored the request. {@link raceRunControl}
 * races in-flight work against the controller's `RunControllerLike.onInterruption`
 * seam; when the request wins, the work's fiber is interrupted.
 *
 * The think operation (`loop/turn-operations.ts`) races a THINK step on
 * pause, stop and terminate; a cut step leaves the last committed state and
 * the next pass's run-control checkpoint takes the stop exit or waits out the
 * pause (the model call is issued again after resume). Tool calls are never
 * raced (parent decision 2026-12-01): a cut tool is ambiguous and a resumed
 * run would call it again, so pause and stop wait for a running tool to
 * return. Only terminate cuts a tool, by interrupting the run's fiber;
 * `capabilities/act/tool-observe.ts` then records the effect as `interrupted`
 * with the verb from {@link standingRunControl}.
 *
 * Controllers without `onInterruption` (simple test doubles) get the old
 * behavior: the work runs to the end and the pass boundary applies control.
 */
import { Effect } from "effect";
import type { RunControlKind, RunControllerLike } from "@reactive-agents/core";

/** How raced work ended: it finished, or a run-control request cut it off. */
export type RunControlRaceResult<A> =
  | { readonly _tag: "completed"; readonly value: A }
  | { readonly _tag: "interrupted"; readonly kind: RunControlKind };

/**
 * Run `work`, cut off as soon as the run is asked to stop or terminate (and to
 * pause, when `opts.pause`). The cut work's finalizers run before this returns.
 *
 * @param work - The in-flight work (a think step, one tool call).
 * @param ctl - The run's controller; `null` or no `onInterruption` means no race.
 * @param opts.pause - Also cut the work on pause.
 */
export function raceRunControl<A, E, R>(
  work: Effect.Effect<A, E, R>,
  ctl: RunControllerLike | null,
  opts: { readonly pause: boolean },
): Effect.Effect<RunControlRaceResult<A>, E, R> {
  const completed = Effect.map(work, (value): RunControlRaceResult<A> => ({ _tag: "completed", value }));
  if (ctl === null || ctl.onInterruption === undefined) return completed;
  const subscribe = ctl.onInterruption.bind(ctl);
  const interruption = Effect.async<RunControlRaceResult<A>>((resume) => {
    // The listener fires at most once; a request that already stands fires it
    // synchronously, so the work is cut at once.
    const off = subscribe((kind) => resume(Effect.succeed({ _tag: "interrupted", kind })), {
      pause: opts.pause,
    });
    return Effect.sync(off);
  });
  return Effect.raceFirst(completed, interruption);
}

/**
 * The run-control verb that stands on `ctl` right now (pause included), read
 * through `onInterruption`, which calls its listener at once when one stands.
 * `undefined` when none stands or the controller has no such seam.
 */
export function standingRunControl(ctl: RunControllerLike): RunControlKind | undefined {
  let kind: RunControlKind | undefined;
  const off = ctl.onInterruption?.((k) => {
    kind = k;
  }, { pause: true });
  off?.();
  return kind;
}
