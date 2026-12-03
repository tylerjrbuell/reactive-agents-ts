import type { FetchLike } from "@reactive-agents/ui-core";
import { useRun, type UseRunReturn } from "./use-run.js";

/** Options for {@link useResumableRun}. Same names as the React hook's. */
export interface UseResumableRunOptions {
  /** The run endpoint; the reattach request is `GET <endpoint>/<runId>?cursor=N`. */
  readonly endpoint: string;
  /** The durable run to reattach to (keep it across reloads, e.g. in the URL or `localStorage`). */
  readonly runId: string;
  /** The last event `seq` already shown (`state.lastSeq`); the server replays what came after. */
  readonly cursor?: number;
  /** Custom transport. Defaults to the global `fetch`. */
  readonly fetchImpl?: FetchLike;
  /** Parse the streamed text as a partial JSON object into `state.object`. */
  readonly objectMode?: boolean;
}

/**
 * Reattach to a durable run once mounted, replaying from the given cursor: the composable for a
 * page reload in the middle of a run, or a run that waits on an approval or a question.
 *
 * @example
 * ```vue
 * <script setup lang="ts">
 * import { useResumableRun } from "@reactive-agents/vue";
 * const props = defineProps<{ runId: string }>();
 * const { state } = useResumableRun({ endpoint: "/api/agent", runId: props.runId });
 * </script>
 * <template>
 *   <p>{{ state.status }}: {{ state.text }}</p>
 * </template>
 * ```
 */
export function useResumableRun(opts: UseResumableRunOptions): UseRunReturn {
  return useRun({
    endpoint: opts.endpoint,
    fetchImpl: opts.fetchImpl,
    objectMode: opts.objectMode,
    attach: { runId: opts.runId, cursor: opts.cursor },
  });
}
