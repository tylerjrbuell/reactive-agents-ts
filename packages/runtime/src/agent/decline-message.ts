/**
 * The messages a protocol server reports when `run()` resolves with
 * `success: false`. `agent.serveA2A()` (`a2a-executor.ts`) reports
 * {@link declineMessage}; `agent.serveMCP()` (`serve-facade.ts`) reports
 * {@link mcpDeclineMessage}, which never carries the run's `error` text.
 */
import type { AgentResult } from '../builder/types.js'

/**
 * MCP tool error text for a failed run. The run's error goes to the
 * `serveMCP({ onError })` hook, never to the caller. Same text
 * `@reactive-agents/mcp-server` reports when the executor throws.
 */
export const MCP_RUN_FAILED_MESSAGE = 'Agent run failed'

/**
 * Decline wording without the run's `error`: the abstention reason, else the
 * partial output, else a generic decline sentence.
 */
const declineReason = (result: AgentResult): string =>
    result.abstention
        ? `Agent declined to complete the task: ${result.abstention.reason}`
        : result.output.length > 0
          ? result.output
          : 'Agent declined to complete the task'

/**
 * Message for a graceful decline (abstention, fabrication-guard rejection,
 * empty-output-no-deliverable): the run's `error`, else the abstention reason,
 * else the partial output, else a generic decline sentence.
 */
export const declineMessage = (result: AgentResult): string => result.error ?? declineReason(result)

/**
 * Message an MCP caller gets for a `success: false` run. A run with an `error`
 * reports {@link MCP_RUN_FAILED_MESSAGE} (or its abstention reason, when it
 * abstained), so internal error text never reaches a remote caller. A run
 * without an `error` is worded as {@link declineMessage} words it.
 */
export const mcpDeclineMessage = (result: AgentResult): string =>
    result.error !== undefined && !result.abstention ? MCP_RUN_FAILED_MESSAGE : declineReason(result)
