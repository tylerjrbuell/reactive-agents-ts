/**
 * Live transcript of one run for `SubAgentSessionSheet` (kind `run`): hydrates the run's stored
 * events (`GET /api/runs/:id` for its agent id, `GET /api/runs/:id/events` for the history), then
 * follows the same live socket the run view uses, folding every event with the pure reducer in
 * `run-transcript.ts`. Works mid-run, after the run finished or failed, and after a reload.
 */
import { writable, type Readable } from "svelte/store";
import { CORTEX_SERVER_URL } from "../constants.js";
import { eventDedupeKey } from "../event-key.js";
import {
  addOptimisticSteer,
  dropOptimisticSteers,
  foldRunTranscriptEvent,
  initialRunTranscript,
  parseRunEventRow,
  type RunTranscriptEvent,
  type RunTranscriptState,
} from "../run-transcript.js";
import { createWsClient } from "./ws-client.js";

/** Where the transcript is in loading. */
export type RunTranscriptLoad = "loading" | "ready" | "missing" | "error";

/** Store value: the folded transcript plus load state. */
export interface RunTranscriptView {
  readonly load: RunTranscriptLoad;
  readonly state: RunTranscriptState;
}

/** Injected ports (tests pass fakes). */
export interface RunTranscriptDeps {
  readonly fetchFn?: typeof fetch;
  readonly connect?: (path: string) => { onMessage: (cb: (raw: unknown) => void) => () => void; close: () => void };
}

/** Handle returned by {@link createRunTranscriptStore}. */
export interface RunTranscriptStore extends Readable<RunTranscriptView> {
  /** Show a steer right away; it is replaced by the server's own steer event when that arrives. */
  readonly addSteer: (text: string) => void;
  /** Remove steers whose send failed. */
  readonly dropFailedSteers: () => void;
  readonly destroy: () => void;
}

const isEventLike = (raw: unknown): raw is { ts: number; type: string; payload: Record<string, unknown>; runId?: string } =>
  typeof raw === "object" && raw !== null && typeof (raw as { type?: unknown }).type === "string" && typeof (raw as { ts?: unknown }).ts === "number";

/** Create the transcript store of `runId`. Call `destroy()` when the sheet closes. */
export function createRunTranscriptStore(runId: string, deps: RunTranscriptDeps = {}): RunTranscriptStore {
  const fetchFn = deps.fetchFn ?? fetch;
  const connect = deps.connect ?? ((path: string) => createWsClient(path));
  const view = writable<RunTranscriptView>({ load: "loading", state: initialRunTranscript(runId) });
  const seen = new Set<string>();
  let unsub: (() => void) | null = null;
  let ws: { close: () => void } | null = null;
  let destroyed = false;

  const fold = (e: RunTranscriptEvent): void => {
    const key = eventDedupeKey(e);
    if (seen.has(key)) return;
    seen.add(key);
    view.update((v) => ({ ...v, state: foldRunTranscriptEvent(v.state, e) }));
  };

  async function init(): Promise<void> {
    try {
      const res = await fetchFn(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(runId)}`);
      if (!res.ok) {
        view.update((v) => ({ ...v, load: res.status === 404 ? "missing" : "error" }));
        return;
      }
      const run = (await res.json()) as { agentId?: string; startedAt?: number };
      const eventsRes = await fetchFn(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(runId)}/events`, { cache: "no-store" });
      if (destroyed) return;
      if (eventsRes.ok) {
        const rows = (await eventsRes.json()) as readonly { ts: number; type: string; payload: unknown }[];
        for (const row of rows) fold(parseRunEventRow(row));
      }
      view.update((v) => ({
        load: "ready",
        state: v.state.startedAt === undefined && typeof run.startedAt === "number" ? { ...v.state, startedAt: run.startedAt } : v.state,
      }));
      if (run.agentId && !destroyed) {
        const client = connect(`/ws/live/${encodeURIComponent(run.agentId)}?runId=${encodeURIComponent(runId)}`);
        ws = client;
        unsub = client.onMessage((raw) => {
          if (!isEventLike(raw)) return;
          if (raw.runId && raw.runId !== runId) return;
          fold({ ts: raw.ts, type: raw.type, payload: raw.payload ?? {} });
        });
      }
    } catch {
      view.update((v) => ({ ...v, load: "error" }));
    }
  }
  void init();

  return {
    subscribe: view.subscribe,
    addSteer: (text) => view.update((v) => ({ ...v, state: addOptimisticSteer(v.state, text, Date.now()) })),
    dropFailedSteers: () => view.update((v) => ({ ...v, state: dropOptimisticSteers(v.state) })),
    destroy: () => {
      destroyed = true;
      unsub?.();
      unsub = null;
      ws?.close();
      ws = null;
    },
  };
}
