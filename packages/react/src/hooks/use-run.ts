import { useCallback, useEffect, useRef, useState } from "react";
import {
  createRunDriver,
  createSteer,
  initialRunState,
  type ConnectOptions,
  type FetchLike,
  type RunDriver,
  type RunState,
  type SteerAdapter,
  type SteeringReceipt,
} from "@reactive-agents/ui-core";

export interface UseRunOptions {
  readonly endpoint: string;
  readonly fetchImpl?: FetchLike;
  /** Adapter that queues a steering message on the live run (an in-process `RunHandle.steer`, or the host's own call). Wins over `steerUrl`. */
  readonly steer?: SteerAdapter;
  /** Endpoint that takes `POST { text, runId }` and answers a `SteeringReceipt` as JSON. The framework ships no such route; the host serves it. */
  readonly steerUrl?: string;
  readonly objectMode?: boolean;
  readonly auto?: { readonly prompt: string; readonly body?: Record<string, unknown> };
  readonly attach?: { readonly runId: string; readonly cursor?: number };
}

export interface UseRunReturn {
  readonly state: RunState;
  readonly run: (prompt: string, body?: Record<string, unknown>) => void;
  readonly cancel: () => void;
  readonly reattach: (runId: string, cursor?: number) => void;
  /**
   * Steer the live run: queue `text` so the kernel applies it before its next model call. Resolves
   * with the framework's `SteeringReceipt` (`{ accepted: true, id }` or `{ accepted: false, reason }`).
   * Without a `steer` adapter or `steerUrl` it answers `no-live-run`. The kernel confirms
   * application with a `SteeringApplied` event in `state.events`.
   */
  readonly steer: (text: string) => Promise<SteeringReceipt>;
}

/**
 * Drive one agent run over the resumable stream: start it, follow its state, cancel it, and
 * reattach after a reload. The stream loop is ui-core's `createRunDriver`, so a stream that was
 * replaced or cancelled cannot write into the state afterwards; this hook only holds the state.
 *
 * @example
 * ```tsx
 * const { state, run, cancel } = useRun({ endpoint: "/api/agent" });
 * return <button onClick={() => run("Summarise the report")}>{state.status}</button>;
 * ```
 */
export function useRun(opts: UseRunOptions): UseRunReturn {
  const [state, setState] = useState<RunState>(initialRunState);
  const driverRef = useRef<RunDriver | null>(null);
  const driver = (driverRef.current ??= createRunDriver(setState));

  const drive = useCallback(
    (connectOpts: Omit<ConnectOptions, "signal">) => driver.start(connectOpts, { objectMode: opts.objectMode }),
    [driver, opts.objectMode],
  );

  const run = useCallback(
    (prompt: string, body?: Record<string, unknown>) =>
      drive({ endpoint: opts.endpoint, body: { prompt, ...body }, fetchImpl: opts.fetchImpl }),
    [drive, opts.endpoint, opts.fetchImpl],
  );

  const reattach = useCallback(
    (runId: string, cursor?: number) =>
      drive({ endpoint: opts.endpoint, attach: { runId, cursor }, fetchImpl: opts.fetchImpl }),
    [drive, opts.endpoint, opts.fetchImpl],
  );

  const cancel = useCallback(() => driver.cancel(), [driver]);

  // The run id is read at call time, so a steer sent mid-run names the run in flight.
  const runIdRef = useRef<string | undefined>(undefined);
  runIdRef.current = state.runId;
  const steer = useCallback(
    (text: string) =>
      createSteer({ steer: opts.steer, steerUrl: opts.steerUrl, fetchImpl: opts.fetchImpl }, () => runIdRef.current)(text),
    [opts.steer, opts.steerUrl, opts.fetchImpl],
  );

  // auto-run / attach on mount
  useEffect(() => {
    if (opts.attach) reattach(opts.attach.runId, opts.attach.cursor);
    else if (opts.auto) run(opts.auto.prompt, opts.auto.body);
    return () => driver.dispose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return { state, run, cancel, reattach, steer };
}
