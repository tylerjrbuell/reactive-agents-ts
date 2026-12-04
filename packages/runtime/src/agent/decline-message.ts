/**
 * What a protocol server tells a remote caller when `run()` does not succeed.
 * Shared by `agent.serveA2A()` (`a2a-executor.ts`) and `agent.serveMCP()`
 * (`serve-facade.ts`): both report {@link declineMessage}, which never carries
 * the run's `error` text, and both hand the detail to the server's `onError`
 * through {@link reportRunError}. When the caller passes no `onError`, both
 * servers use {@link serveRunErrorLogger}.
 */
import { Effect, Logger } from 'effect'
import { errorMessage } from '@reactive-agents/core'
import type { AgentResult } from '../builder/types.js'

/**
 * Text a remote caller gets for a failed run (a `run()` rejection, or a
 * `success: false` result with an `error`). The detail goes to the server's
 * `onError` hook. Same text `@reactive-agents/mcp-server` reports when the
 * executor throws.
 */
export const RUN_FAILED_MESSAGE = 'Agent run failed'

/**
 * Message a remote caller gets for a `success: false` run: the abstention
 * reason when the agent abstained, else {@link RUN_FAILED_MESSAGE} when the run
 * carries an `error`, else the partial output, else a generic decline
 * sentence. Internal error text never reaches a remote caller.
 */
export const declineMessage = (
    result: Pick<AgentResult, 'output' | 'error'> & { readonly abstention?: { readonly reason: string } },
): string =>
    result.abstention
        ? `Agent declined to complete the task: ${result.abstention.reason}`
        : result.error !== undefined
          ? RUN_FAILED_MESSAGE
          : result.output.length > 0
            ? result.output
            : 'Agent declined to complete the task'

/**
 * Hand a failed run's detail to a serve `onError` hook. A throwing hook is
 * swallowed: it must not replace the text the caller gets.
 */
export const reportRunError = (onError: (error: unknown) => void, error: unknown): void => {
    try {
        onError(error)
    } catch {
        // A throwing reporter must not replace the caller's decline text.
    }
}

/**
 * Renders each log record as its message text on stderr (Effect's
 * `Logger.withConsoleError`). Effect's default logger writes logfmt to stdout,
 * which would corrupt an MCP stdio protocol stream.
 */
const serveErrorLayer = Logger.replace(
    Logger.defaultLogger,
    Logger.withConsoleError(
        Logger.make(({ message }) =>
            (Array.isArray(message) ? message : [message]).map((part) => (typeof part === 'string' ? part : String(part))).join(' '),
        ),
    ),
)

/**
 * The default `onError` of `agent.serveMCP()` and `agent.serveA2A()`: an
 * `Effect.logError` record, printed as one stderr line
 * (`[<server>] agent run failed: <detail>`), never on stdout.
 *
 * @param server - Label that opens the line (`serveMCP` or `serveA2A`).
 * @returns The reporter both servers call with a failed run's detail.
 */
export const serveRunErrorLogger =
    (server: 'serveMCP' | 'serveA2A') =>
    (error: unknown): void => {
        Effect.runSync(
            Effect.logError(`[${server}] agent run failed: ${errorMessage(error)}`).pipe(Effect.provide(serveErrorLayer)),
        )
    }
