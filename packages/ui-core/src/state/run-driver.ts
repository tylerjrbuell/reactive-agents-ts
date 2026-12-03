/**
 * The one loop that follows a run stream into a `RunState`. The bindings (React `useRun`, Svelte
 * `createRun`, Vue `useRun`) hold the state in their own container and hand this driver a
 * `publish` callback; starting, superseding, cancelling and the stale-stream guard live here.
 */
import { connectRunStream, type ConnectOptions } from "../stream/connect.js";
import { initialRunState, reduceRunState, type ReduceOptions, type RunState } from "./run-machine.js";

/** What {@link createRunDriver} returns. */
export interface RunDriver {
  /**
   * Follow a new stream from a fresh state. The stream in flight (if any) is aborted first and
   * loses the state: nothing it yields afterwards is published.
   */
  readonly start: (connect: Omit<ConnectOptions, "signal">, reduce?: ReduceOptions) => void;
  /**
   * Abort the stream and publish the current state with status `cancelled`. Events the stream
   * yields afterwards are dropped, so a late completion cannot undo the cancel. The server-side
   * run is not stopped.
   */
  readonly cancel: () => void;
  /** Abort the stream and publish nothing more (component unmount, scope disposal). */
  readonly dispose: () => void;
}

/**
 * Create the driver for one run slot. `publish` receives every new `RunState`, whole; the driver
 * is the only writer, so the binding's container always equals the last published state.
 *
 * Only the latest `start` owns the state. A superseded, cancelled or disposed stream can still
 * yield (a transport that ignores the abort signal, or the `StreamCancelled` the stream client
 * emits on abort); those events are dropped instead of overwriting the newer run.
 *
 * @example
 * ```ts
 * let state = initialRunState();
 * const driver = createRunDriver((next) => { state = next; render(state); });
 * driver.start({ endpoint: "/api/agent", body: { prompt: "Summarise the report" } });
 * // later
 * driver.cancel();
 * ```
 */
export const createRunDriver = (publish: (state: RunState) => void): RunDriver => {
  let owner: AbortController | null = null;
  let current: RunState = initialRunState();

  const set = (state: RunState): void => {
    current = state;
    publish(state);
  };

  /** Abort the stream in flight and take the state away from it. */
  const release = (): void => {
    owner?.abort();
    owner = null;
  };

  const start: RunDriver["start"] = (connect, reduce) => {
    release();
    const mine = new AbortController();
    owner = mine;
    set(initialRunState());
    void (async () => {
      try {
        for await (const event of connectRunStream({ ...connect, signal: mine.signal })) {
          if (owner !== mine) return;
          set(reduceRunState(current, event, reduce));
        }
      } catch (err) {
        if (owner !== mine) return;
        set({ ...current, status: "error", error: err instanceof Error ? err.message : String(err) });
      }
    })();
  };

  return {
    start,
    cancel: () => {
      release();
      set({ ...current, status: "cancelled" });
    },
    dispose: release,
  };
};
