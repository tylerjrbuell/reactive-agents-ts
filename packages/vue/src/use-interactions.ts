import { readonly, ref, type Ref } from "vue";
import { respondToInteraction, type FetchLike } from "@reactive-agents/ui-core";

/** Options for {@link useInteractions}. Same names as the React hook's. */
export interface UseInteractionsOptions {
  /** The endpoint that takes `{ runId, interactionId, value }` and resumes the run. */
  readonly interactionEndpoint: string;
  /** Custom transport. Defaults to the global `fetch`. */
  readonly fetchImpl?: FetchLike;
}

/** What {@link useInteractions} returns. Same fields as the React hook's, with refs for the state. */
export interface UseInteractionsReturn {
  /** Answer a pending interaction. Never rejects: a failure resolves `{ success: false }` and sets `error`. */
  readonly respond: (runId: string, interactionId: string, value: unknown) => Promise<{ success: boolean; output: string }>;
  /** True while an answer is being sent. */
  readonly pending: Readonly<Ref<boolean>>;
  /** The last answer's failure message, or `null`. */
  readonly error: Readonly<Ref<string | null>>;
}

/**
 * Answer a run's pending question (`state.pendingInteraction` from `useRun`); the run resumes on
 * the server. The request is ui-core's `respondToInteraction`. For an approval gate
 * (`state.pendingApproval`) call `decideApproval`, re-exported from this package.
 *
 * The stream that reported the pause has already ended: a pause arrives as the stream's last
 * event. So after either answer succeeds, call `reattach(runId, state.value.lastSeq)` from
 * `useRun` to follow the rest of the run; the state stays `awaiting-interaction` or
 * `awaiting-approval` until you do.
 *
 * @example
 * ```vue
 * <script setup lang="ts">
 * import { useInteractions, useRun } from "@reactive-agents/vue";
 * const { state, reattach } = useRun({ endpoint: "/api/agent", auto: { prompt: "Plan my trip" } });
 * const { respond, pending, error } = useInteractions({ interactionEndpoint: "/api/interaction" });
 * const answer = async (value: string) => {
 *   const ask = state.value.pendingInteraction;
 *   if (!ask) return;
 *   const { success } = await respond(ask.runId, ask.interactionId, value);
 *   if (success) reattach(ask.runId, state.value.lastSeq);
 * };
 * </script>
 * ```
 */
export function useInteractions(opts: UseInteractionsOptions): UseInteractionsReturn {
  const pending = ref(false);
  const error = ref<string | null>(null);

  const respond = async (runId: string, interactionId: string, value: unknown): Promise<{ success: boolean; output: string }> => {
    pending.value = true;
    error.value = null;
    const result = await respondToInteraction({
      endpoint: opts.interactionEndpoint,
      runId,
      interactionId,
      value,
      fetchImpl: opts.fetchImpl,
    });
    if (result.error) error.value = result.error;
    pending.value = false;
    return { success: result.success, output: result.output };
  };

  return { respond, pending: readonly(pending), error: readonly(error) };
}
