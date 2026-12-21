/**
 * process-watcher.ts — app-wide live store for Cortex background processes.
 *
 * Fetches `GET /api/processes` on mount, on `cortex.resource.changed`
 * (`resource: "processes"`) WebSocket push invalidation, and on WebSocket
 * reconnect. Uses ZERO `setInterval` HTTP polling.
 */
import { writable } from "svelte/store";
import { CORTEX_SERVER_URL } from "../constants.js";

/** Runtime state of a background process returned by `/api/processes`. */
export type BackgroundProcessWireStatus =
  | "running"
  | "completed"
  | "failed"
  | "stopped"
  | "timed_out";

/** Wire representation of a single background process from `GET /api/processes`. */
export interface BackgroundProcessWire {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly cwd?: string;
  readonly isDaemon: boolean;
  readonly status: BackgroundProcessWireStatus;
  readonly exitCode?: number;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly durationMs: number;
  readonly sessionId?: string;
  readonly botId?: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly lastLine: string;
  readonly tail: string;
  readonly truncated: boolean;
  readonly canStop: boolean;
}

/** Wire representation returned by `GET /api/processes/:id/output`. */
export interface BackgroundProcessOutputWire {
  readonly processId: string;
  readonly status: BackgroundProcessWireStatus;
  readonly lines: readonly string[];
  readonly tail: string;
  readonly truncated: boolean;
}

/** Shared store of active and recent background processes, updated via WS invalidation. */
export const backgroundProcesses = writable<readonly BackgroundProcessWire[]>([]);

let inFlight: Promise<void> | null = null;

/** Fetch `GET /api/processes` once. Concurrent calls share one request. Never throws. */
export function refreshProcesses(
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const res = await fetchImpl(`${CORTEX_SERVER_URL}/api/processes`);
      if (!res.ok) return;
      const body = (await res.json()) as {
        processes?: readonly BackgroundProcessWire[];
      };
      backgroundProcesses.set(body.processes ?? []);
    } catch {
      /* server unreachable — reconnect resync will retry */
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Fetch bounded stdout/stderr tail for a single process from `GET /api/processes/:id/output`. */
export async function fetchProcessOutput(
  processId: string,
  tailLines = 100,
  fetchImpl: typeof fetch = fetch,
): Promise<BackgroundProcessOutputWire | null> {
  try {
    const res = await fetchImpl(
      `${CORTEX_SERVER_URL}/api/processes/${encodeURIComponent(processId)}/output?tailLines=${tailLines}`,
    );
    if (!res.ok) return null;
    return (await res.json()) as BackgroundProcessOutputWire;
  } catch {
    return null;
  }
}

/** Stop a running background process via `POST /api/processes/:id/stop` and refresh the list. */
export async function stopBackgroundProcess(
  processId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ readonly ok: boolean; readonly stopped: boolean; readonly error?: string }> {
  try {
    const res = await fetchImpl(
      `${CORTEX_SERVER_URL}/api/processes/${encodeURIComponent(processId)}/stop`,
      { method: "POST" },
    );
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, stopped: false, error: body.error ?? `HTTP ${res.status}` };
    }
    const body = (await res.json()) as { stopped?: boolean };
    void refreshProcesses(fetchImpl);
    return { ok: true, stopped: body.stopped === true };
  } catch (err) {
    return {
      ok: false,
      stopped: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Options for {@link startProcessWatcher}. */
export interface ProcessWatcherOptions {
  readonly subscribe?: (onPush: () => void) => () => void;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Start watching background processes via initial fetch + `cortex.resource.changed`
 * (`resource: "processes"`) WS invalidation + reconnect resync (zero `setInterval` polling).
 */
export function startProcessWatcher(opts?: ProcessWatcherOptions): () => void {
  const fetchFn = opts?.fetchImpl ?? fetch;
  const onResourceChanged = (e: Event): void => {
    const detail = (e as CustomEvent<{ resource?: string }>).detail;
    if (detail?.resource === "processes") void refreshProcesses(fetchFn);
  };
  const onReconnected = (): void => {
    void refreshProcesses(fetchFn);
  };

  if (typeof window !== "undefined") {
    window.addEventListener("cortex:resource-changed", onResourceChanged);
    window.addEventListener("cortex:ws-reconnected", onReconnected);
  }
  const offCustom = opts?.subscribe?.(() => void refreshProcesses(fetchFn));

  void refreshProcesses(fetchFn);
  return () => {
    offCustom?.();
    if (typeof window !== "undefined") {
      window.removeEventListener("cortex:resource-changed", onResourceChanged);
      window.removeEventListener("cortex:ws-reconnected", onReconnected);
    }
  };
}
