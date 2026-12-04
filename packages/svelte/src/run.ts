import { get, writable } from "svelte/store";
import {
  createRunDriver,
  createSteer,
  initialRunState,
  type ConnectOptions,
  type FetchLike,
  type RunState,
  type SteerAdapter,
  type SteeringReceipt,
} from "@reactive-agents/ui-core";

export interface CreateRunOptions {
  readonly endpoint: string;
  readonly fetchImpl?: FetchLike;
  readonly objectMode?: boolean;
  /** Adapter that queues a steering message on the live run (an in-process `RunHandle.steer`, or the host's own call). Wins over `steerUrl`. */
  readonly steer?: SteerAdapter;
  /** Endpoint that takes `POST { text, runId }` and answers a `SteeringReceipt` as JSON. The framework ships no such route; the host serves it. */
  readonly steerUrl?: string;
}

export interface RunStore {
  subscribe: ReturnType<typeof writable<RunState>>["subscribe"];
  run: (prompt: string, body?: Record<string, unknown>) => void;
  reattach: (runId: string, cursor?: number) => void;
  cancel: () => void;
  /**
   * Steer the live run: queue `text` so the kernel applies it before its next model call. Resolves
   * with the framework's `SteeringReceipt`. Without a `steer` adapter or `steerUrl` it answers
   * `no-live-run`. The kernel confirms application with a `SteeringApplied` event in `events`.
   */
  steer: (text: string) => Promise<SteeringReceipt>;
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

  const steer = createSteer({ steer: opts.steer, steerUrl: opts.steerUrl, fetchImpl: opts.fetchImpl }, () => get(store).runId);

  return {
    subscribe: store.subscribe,
    steer,
    run: (prompt, body) => drive({ endpoint: opts.endpoint, body: { prompt, ...body } }),
    reattach: (runId, cursor) => drive({ endpoint: opts.endpoint, attach: { runId, cursor } }),
    cancel: driver.cancel,
  };
}
