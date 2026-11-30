/**
 * The one message a protocol server reports when `run()` resolves with
 * `success: false`. Shared by `agent.serveA2A()` (`a2a-executor.ts`) and
 * `agent.serveMCP()` (`serve-facade.ts`) so both protocols describe a decline
 * the same way.
 */
import type { AgentResult } from '../builder/types.js'

/**
 * Message for a graceful decline (abstention, fabrication-guard rejection,
 * empty-output-no-deliverable): the run's `error`, else the abstention reason,
 * else the partial output, else a generic decline sentence.
 */
export const declineMessage = (result: AgentResult): string =>
    result.error ??
    (result.abstention
        ? `Agent declined to complete the task: ${result.abstention.reason}`
        : result.output.length > 0
          ? result.output
          : 'Agent declined to complete the task')
