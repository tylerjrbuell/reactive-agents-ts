import { useCallback, useEffect, useRef, useState } from "react";
import {
  createRunDriver,
  initialRunState,
  type ConnectOptions,
  type FetchLike,
  type RunDriver,
  type RunState,
} from "@reactive-agents/ui-core";

export interface UseRunOptions {
  readonly endpoint: string;
  readonly fetchImpl?: FetchLike;
  readonly objectMode?: boolean;
  readonly auto?: { readonly prompt: string; readonly body?: Record<string, unknown> };
  readonly attach?: { readonly runId: string; readonly cursor?: number };
}

export interface UseRunReturn {
  readonly state: RunState;
  readonly run: (prompt: string, body?: Record<string, unknown>) => void;
  readonly cancel: () => void;
  readonly reattach: (runId: string, cursor?: number) => void;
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

  // auto-run / attach on mount
  useEffect(() => {
    if (opts.attach) reattach(opts.attach.runId, opts.attach.cursor);
    else if (opts.auto) run(opts.auto.prompt, opts.auto.body);
    return () => driver.dispose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return { state, run, cancel, reattach };
}
