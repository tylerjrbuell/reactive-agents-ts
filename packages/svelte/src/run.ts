import { writable } from "svelte/store";
import {
  createRunDriver,
  initialRunState,
  type ConnectOptions,
  type FetchLike,
  type RunState,
} from "@reactive-agents/ui-core";

export interface CreateRunOptions {
  readonly endpoint: string;
  readonly fetchImpl?: FetchLike;
  readonly objectMode?: boolean;
}

export interface RunStore {
  subscribe: ReturnType<typeof writable<RunState>>["subscribe"];
  run: (prompt: string, body?: Record<string, unknown>) => void;
  reattach: (runId: string, cursor?: number) => void;
  cancel: () => void;
}

/**
 * A store that drives one agent run over the resumable stream: start it, follow its state, cancel
 * it, and reattach after a reload. The stream loop is ui-core's `createRunDriver`, so a stream
 * that was replaced or cancelled cannot write into the store afterwards.
 *
 * @example
 * ```ts
 * const run = createRun({ endpoint: "/api/agent" });
 * run.run("Summarise the report");
 * // in a component: {$run.text}
 * ```
 */
export function createRun(opts: CreateRunOptions): RunStore {
  const store = writable<RunState>(initialRunState());
  const driver = createRunDriver(store.set);

  const drive = (connectOpts: Omit<ConnectOptions, "signal" | "fetchImpl">) =>
    driver.start({ ...connectOpts, fetchImpl: opts.fetchImpl }, { objectMode: opts.objectMode });

  return {
    subscribe: store.subscribe,
    run: (prompt, body) => drive({ endpoint: opts.endpoint, body: { prompt, ...body } }),
    reattach: (runId, cursor) => drive({ endpoint: opts.endpoint, attach: { runId, cursor } }),
    cancel: driver.cancel,
  };
}
