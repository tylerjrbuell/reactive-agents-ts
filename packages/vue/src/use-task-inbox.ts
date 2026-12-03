import { readonly, ref, shallowReadonly, shallowRef, type Ref } from "vue";
import { fetchInbox, type FetchLike, type InboxRun } from "@reactive-agents/ui-core";
import { messageOf, onClientStart, onDispose } from "./lifecycle.js";

export type { InboxRun } from "@reactive-agents/ui-core";

/** Options for {@link useTaskInbox}. Same names as the React hook's. */
export interface UseTaskInboxOptions {
  /** The inbox endpoint (`GET` returns the caller's durable runs). */
  readonly endpoint: string;
  /** Custom transport. Defaults to the global `fetch`. */
  readonly fetchImpl?: FetchLike;
  /** Refresh every this many milliseconds. Off when absent or 0. */
  readonly pollMs?: number;
}

/** What {@link useTaskInbox} returns. Same fields as the React hook's, as read-only refs. */
export interface UseTaskInboxReturn {
  /** The durable runs, as the endpoint ordered them. Keeps the last good list when a refresh fails. */
  readonly runs: Readonly<Ref<readonly InboxRun[]>>;
  /** True while a fetch is in flight. */
  readonly loading: Readonly<Ref<boolean>>;
  /** The last fetch's failure message, or `null`. */
  readonly error: Readonly<Ref<string | null>>;
  /** Fetch the list again now. */
  readonly refresh: () => void;
}

/**
 * List the caller's durable runs (running, waiting on an approval or a question, finished), so a
 * user can pick one up again. Fetches once mounted (ui-core's `fetchInbox`), then every `pollMs`
 * when set; the timer stops when the scope is disposed.
 *
 * @example
 * ```vue
 * <script setup lang="ts">
 * import { useTaskInbox } from "@reactive-agents/vue";
 * const { runs, loading, refresh } = useTaskInbox({ endpoint: "/api/inbox", pollMs: 5000 });
 * </script>
 * <template>
 *   <button :disabled="loading" @click="refresh">Refresh</button>
 *   <ul><li v-for="r in runs" :key="r.runId">{{ r.task }} ({{ r.status }})</li></ul>
 * </template>
 * ```
 */
export function useTaskInbox(opts: UseTaskInboxOptions): UseTaskInboxReturn {
  const runs = shallowRef<readonly InboxRun[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  let timer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;

  const refresh = (): void => {
    loading.value = true;
    error.value = null;
    void (async () => {
      try {
        const next = await fetchInbox({ endpoint: opts.endpoint, fetchImpl: opts.fetchImpl });
        if (!disposed) runs.value = next;
      } catch (err) {
        if (!disposed) error.value = messageOf(err);
      } finally {
        loading.value = false;
      }
    })();
  };

  onClientStart(() => {
    refresh();
    if (opts.pollMs) timer = setInterval(refresh, opts.pollMs);
  });
  onDispose(() => {
    disposed = true;
    if (timer !== undefined) clearInterval(timer);
  });

  return { runs: shallowReadonly(runs), loading: readonly(loading), error: readonly(error), refresh };
}
