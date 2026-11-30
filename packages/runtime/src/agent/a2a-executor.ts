/**
 * A2A executor result mapping.
 *
 * Extracted verbatim from `ReactiveAgent.serveA2A()`: maps a resolved
 * `run()` result onto the A2A executor's `Effect<string, A2AError>` seam.
 */
import { Effect } from 'effect'
import { A2AError } from '@reactive-agents/a2a'
import type { AgentResult } from '../builder/types.js'
import { declineMessage, reportRunError } from './decline-message.js'

/**
 * A graceful `success: false` decline (abstention, fabrication-guard rejection,
 * empty-output-no-deliverable) must surface to an A2A caller as a failed task,
 * not `state: "completed"`. The run's `error` goes to `onError`; the caller
 * gets {@link declineMessage}, which never carries it.
 */
export const a2aResultToEffect = (
    result: AgentResult,
    onError: (error: unknown) => void,
): Effect.Effect<string, A2AError> => {
    // `run()`'s documented contract (see agent/run-contract.ts): abstention, fabrication-guard rejection, and
    // empty-output-no-deliverable all resolve with `success: false`
    // WITHOUT throwing — the agent completed and was graded, not a
    // runtime failure. If this executor only read `.output`, those
    // graceful declines would surface to an A2A caller as
    // `state: "completed"`, indistinguishable from a real answer.
    // Branch on `success` and fail the Effect so
    // `createTaskHandler`'s `Effect.catchAll` (task-handler.ts)
    // maps it to `state: "failed"` instead.
    if (result.success) return Effect.succeed(result.output)

    // Shared with `agent.serveMCP()` so both protocols word a decline alike.
    const message = declineMessage(result)

    // No dedicated "agent declined" code exists in A2AError's
    // code family (see errors.ts) and the finding's constraint is
    // not to invent one. `INTERNAL_ERROR` is the same generic
    // bucket `ReactiveAgent.serveA2A`'s executor `catch` already uses for
    // genuine execution failures, and what `A2AError.parse`
    // defaults to — reusing it keeps the code space unchanged;
    // `message` carries the distinguishing content.
    return Effect.sync(() => {
        if (result.error !== undefined) reportRunError(onError, result.error)
    }).pipe(
        Effect.zipRight(
            Effect.fail(
                new A2AError({
                    code: 'INTERNAL_ERROR',
                    message,
                }),
            ),
        ),
    )
}
