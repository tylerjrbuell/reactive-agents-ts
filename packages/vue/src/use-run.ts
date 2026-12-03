import { shallowReadonly, shallowRef, type Ref } from "vue";
import {
  connectRunStream,
  initialRunState,
  reduceRunState,
  type ConnectOptions,
  type FetchLike,
  type RunState,
} from "@reactive-agents/ui-core";
import { messageOf, onClientStart, onDispose } from "./lifecycle.js";

/** Options for {@link useRun}. Same names as the React hook's. */
export interface UseRunOptions {
  /** The run endpoint: `POST` starts a run, `GET <endpoint>/<runId>?cursor=N` reattaches. */
  readonly endpoint: string;
  /** Custom transport (auth headers, a test fixture). Defaults to the global `fetch`. */
  readonly fetchImpl?: FetchLike;
  /** Parse the streamed text as a partial JSON object into `state.object`. */
  readonly objectMode?: boolean;
  /** Start this run once mounted. */
  readonly auto?: { readonly prompt: string; readonly body?: Record<string, unknown> };
  /** Reattach to this durable run once mounted (wins over `auto`). */
  readonly attach?: { readonly runId: string; readonly cursor?: number };
}

/** What {@link useRun} returns. Same fields as the React hook's, with `state` as a read-only ref. */
export interface UseRunReturn {
  /** The run state (status, text, output, pending approval or question, cost, events). Replaced whole on every event. */
  readonly state: Readonly<Ref<RunState>>;
  /** Start a new run; a run in flight is aborted first. */
  readonly run: (prompt: string, body?: Record<string, unknown>) => void;
  /** Abort the stream and mark the run cancelled. The server-side run is not stopped. */
  readonly cancel: () => void;
  /** Reattach to a durable run, replaying events after `cursor` (the last `seq` seen). */
  readonly reattach: (runId: string, cursor?: number) => void;
}

/**
 * Drive one agent run over the resumable stream: start it, follow its state, and reattach after a
 * reload. The stream client (`connectRunStream`) and the state machine (`reduceRunState`) are
 * ui-core's; this composable only holds the state in a ref and aborts the stream when its scope
 * is disposed. `auto` and `attach` start after mount, so a server render opens no stream.
 *
 * @example
 * ```vue
 * <script setup lang="ts">
 * import { useRun } from "@reactive-agents/vue";
 * const { state, run, cancel } = useRun({ endpoint: "/api/agent" });
 * </script>
 * <template>
 *   <button @click="run('Summarise the report')">Ask</button>
 *   <button v-if="state.status === 'streaming'" @click="cancel">Stop</button>
 *   <p>{{ state.text }}</p>
 *   <p v-if="state.status === 'awaiting-approval'">Approve {{ state.pendingApproval?.toolName }}?</p>
 * </template>
 * ```
 */
export function useRun(opts: UseRunOptions): UseRunReturn {
  const state = shallowRef<RunState>(initialRunState());
  let controller: AbortController | null = null;

  const drive = (connectOpts: Omit<ConnectOptions, "signal" | "fetchImpl">): void => {
    controller?.abort();
    const mine = new AbortController();
    controller = mine;
    state.value = initialRunState();
    void (async () => {
      let next = initialRunState();
      try {
        for await (const event of connectRunStream({ ...connectOpts, fetchImpl: opts.fetchImpl, signal: mine.signal })) {
          // A newer run (or a disposed scope) owns the state now: drop this stream's events.
          if (controller !== mine) return;
          next = reduceRunState(next, event, { objectMode: opts.objectMode });
          state.value = next;
        }
      } catch (err) {
        if (mine.signal.aborted || controller !== mine) return;
        state.value = { ...state.value, status: "error", error: messageOf(err) };
      }
    })();
  };

  const run = (prompt: string, body?: Record<string, unknown>): void =>
    drive({ endpoint: opts.endpoint, body: { prompt, ...body } });

  const reattach = (runId: string, cursor?: number): void =>
    drive({ endpoint: opts.endpoint, attach: { runId, cursor } });

  const cancel = (): void => {
    controller?.abort();
    state.value = { ...state.value, status: "cancelled" };
  };

  if (opts.attach || opts.auto) {
    onClientStart(() => {
      if (opts.attach) reattach(opts.attach.runId, opts.attach.cursor);
      else if (opts.auto) run(opts.auto.prompt, opts.auto.body);
    });
  }
  onDispose(() => {
    controller?.abort();
    controller = null;
  });

  return { state: shallowReadonly(state), run, cancel, reattach };
}
