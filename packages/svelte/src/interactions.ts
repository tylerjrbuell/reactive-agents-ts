// packages/svelte/src/interactions.ts
import { writable } from "svelte/store";
import { respondToInteraction, type FetchLike } from "@reactive-agents/ui-core";

export interface CreateInteractionsOptions {
  readonly interactionEndpoint: string;
  readonly fetchImpl?: FetchLike;
}
export interface InteractionsStore {
  subscribe: ReturnType<typeof writable<{ pending: boolean; error: string | null }>>["subscribe"];
  respond: (runId: string, interactionId: string, value: unknown) => Promise<{ success: boolean; output: string }>;
}

/**
 * Answer a run's pending question (`pendingInteraction` on the run state); the run resumes on the
 * server. The request is ui-core's `respondToInteraction`. `respond` never rejects: a failure
 * resolves `{ success: false }` and sets the store's `error`.
 *
 * The stream that reported the pause has already ended (a pause arrives as the stream's last
 * event), so after a successful answer call the run store's `reattach(runId, lastSeq)` to follow
 * the rest of the run. The same holds after `decideApproval` on an approval gate.
 *
 * @example
 * ```ts
 * const interactions = createInteractions({ interactionEndpoint: "/api/interaction" });
 * const { success } = await interactions.respond(ask.runId, ask.interactionId, "blue");
 * if (success) run.reattach(ask.runId, get(run).lastSeq);
 * ```
 */
export function createInteractions(opts: CreateInteractionsOptions): InteractionsStore {
  const store = writable<{ pending: boolean; error: string | null }>({ pending: false, error: null });
  const respond = async (runId: string, interactionId: string, value: unknown) => {
    store.set({ pending: true, error: null });
    const result = await respondToInteraction({
      endpoint: opts.interactionEndpoint,
      runId,
      interactionId,
      value,
      fetchImpl: opts.fetchImpl,
    });
    store.set({ pending: false, error: result.error ?? null });
    return { success: result.success, output: result.output };
  };
  return { subscribe: store.subscribe, respond };
}
