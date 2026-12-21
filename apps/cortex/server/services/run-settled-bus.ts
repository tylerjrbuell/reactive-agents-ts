/**
 * Lightweight in-process completion notifier for Cortex desk runs so
 * `EvalRunService` (and other waiters) wake immediately when a run finishes
 * teardown or pauses at a durable gate, without polling with `sleep()`.
 */
export interface RunSettledBus {
  readonly notify: (runId: string) => void;
  readonly subscribe: (runId: string, isActive: boolean, cb: () => void) => () => void;
}

/** Create a per-runner `RunSettledBus` instance. */
export function createRunSettledBus(): RunSettledBus {
  const listeners = new Map<string, Set<() => void>>();

  const notify = (runId: string): void => {
    const bucket = listeners.get(runId);
    if (!bucket) return;
    listeners.delete(runId);
    for (const fn of bucket) {
      try {
        fn();
      } catch {
        // fire-and-forget: listener error must not block runner teardown
      }
    }
  };

  const subscribe = (runId: string, isActive: boolean, cb: () => void): (() => void) => {
    if (!isActive) {
      queueMicrotask(() => {
        try {
          cb();
        } catch {
          // ignore
        }
      });
      return () => {};
    }
    let bucket = listeners.get(runId);
    if (!bucket) {
      bucket = new Set();
      listeners.set(runId, bucket);
    }
    bucket.add(cb);
    return () => {
      const cur = listeners.get(runId);
      if (!cur) return;
      cur.delete(cb);
      if (cur.size === 0) listeners.delete(runId);
    };
  };

  return { notify, subscribe };
}
