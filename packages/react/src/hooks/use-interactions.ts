import { useCallback, useState } from "react";
import { respondToInteraction, type FetchLike } from "@reactive-agents/ui-core";

export interface UseInteractionsOptions {
  readonly interactionEndpoint: string;
  readonly fetchImpl?: FetchLike;
}
export interface UseInteractionsReturn {
  readonly respond: (runId: string, interactionId: string, value: unknown) => Promise<{ success: boolean; output: string }>;
  readonly pending: boolean;
  readonly error: string | null;
}

/**
 * Answer a run's pending question (`state.pendingInteraction` from `useRun`); the run resumes on
 * the server. The request is ui-core's `respondToInteraction`. `respond` never rejects: a failure
 * resolves `{ success: false }` and sets `error`.
 *
 * The stream that reported the pause has already ended (a pause arrives as the stream's last
 * event), so after a successful answer call `reattach(runId, state.lastSeq)` from `useRun` to
 * follow the rest of the run. The same holds after `decideApproval` on an approval gate.
 *
 * @example
 * ```tsx
 * const { state, reattach } = useRun({ endpoint: "/api/agent" });
 * const { respond } = useInteractions({ interactionEndpoint: "/api/interaction" });
 * const answer = async (value: string) => {
 *   const ask = state.pendingInteraction;
 *   if (!ask) return;
 *   const { success } = await respond(ask.runId, ask.interactionId, value);
 *   if (success) reattach(ask.runId, state.lastSeq);
 * };
 * ```
 */
export function useInteractions(opts: UseInteractionsOptions): UseInteractionsReturn {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fetchImpl = opts.fetchImpl ?? fetch;

  const respond = useCallback(
    async (runId: string, interactionId: string, value: unknown) => {
      setPending(true);
      setError(null);
      const result = await respondToInteraction({
        endpoint: opts.interactionEndpoint,
        runId,
        interactionId,
        value,
        fetchImpl,
      });
      if (result.error) setError(result.error);
      setPending(false);
      return { success: result.success, output: result.output };
    },
    [fetchImpl, opts.interactionEndpoint],
  );

  return { respond, pending, error };
}
