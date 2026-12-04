/**
 * Serve facade: `agent.serveA2A()` and `agent.serveMCP()`.
 *
 * Both expose one agent over a network protocol and both route every call
 * through the agent's own `run()`. A graceful `success: false` decline is
 * worded by the shared {@link declineMessage}, so an A2A caller and an MCP
 * host see the same text, and neither sees a run's error detail: that goes
 * to the server's `onError`. The class shell only delegates here.
 */
import { Effect, Layer } from 'effect'
import {
    generateAgentCard,
    createA2AServer,
    createA2AHttpServer,
    A2AHttpServer,
    A2AError,
} from '@reactive-agents/a2a'
import type { Readable, Writable } from 'node:stream'
// Type-only at module scope: the MCP server stack (MCP SDK, zod, jose) loads
// in serveMcpFacade on first use, so agents that never serve MCP skip it at
// import time (startup budget, packages/runtime/tests/startup-budget.test.ts).
import type { AgentExecutor, McpOAuthOptions, McpResponseFormat } from '@reactive-agents/mcp-server'
import type { AgentResult } from '../builder/types.js'
import { a2aResultToEffect } from './a2a-executor.js'
import { RUN_FAILED_MESSAGE, declineMessage, reportRunError, serveRunErrorLogger } from './decline-message.js'

/** What the serve facade needs from the agent: its `run()` and its build-time defaults. */
export interface ServeDeps {
    /** The agent's `run()`, narrowed to the options the servers pass. */
    readonly run: (
        input: string,
        options?: { readonly taskId?: string; readonly signal?: AbortSignal },
    ) => Promise<AgentResult>
    /** Display name: `.withName()` value, else the agent id. */
    readonly name: string
    /** Default A2A port from `.withA2A({port})`. */
    readonly a2aDefaultPort?: number
    /** Default A2A base path from `.withA2A({basePath})`. */
    readonly a2aDefaultBasePath?: string
}

/** Options for `agent.serveA2A()`. */
export interface ServeA2AOptions {
    /** Port to bind; `0` picks a free port. Defaults to `.withA2A({port})`, then `3000`. */
    readonly port?: number
    /** Agent Card description. */
    readonly description?: string
    /** Interface to bind. Defaults to loopback (or `RA_A2A_HOST`). */
    readonly hostname?: string
    /** Static bearer token required on every request (or `RA_A2A_TOKEN`). */
    readonly token?: string
    /** Overrides the Agent Card `name`; defaults to the name set via `.withName()`. */
    readonly name?: string
    /** Prefixes all A2A routes; defaults to the base path set via `.withA2A({basePath})`. */
    readonly basePath?: string
    /**
     * Receives the detail of a failed run: the error a `run()` rejection carries,
     * or the `error` string of a `success: false` result. The A2A caller only sees
     * a failed task with the generic "Agent run failed" (or the abstention reason
     * when the agent abstained). Defaults to writing one line to stderr.
     */
    readonly onError?: (error: unknown) => void
}

/** A running A2A server. */
export interface ServeA2AHandle {
    /** The bound port (the real one when `port: 0` was passed). */
    readonly port: number
    /** Stop listening. */
    stop(): Promise<void>
}

/** Options for `agent.serveMCP()` over streamable HTTP (the default transport). */
export interface ServeMcpOptions extends ServeMcpRunOptions {
    /** Transport. Omit or `'http'` for streamable HTTP; see {@link ServeMcpStdioOptions} for stdio. */
    readonly transport?: 'http'
    /** Port to bind; `0` picks a free port. Defaults to `3001` (A2A uses `3000`, so both can run). */
    readonly port?: number
    /** Tool description the MCP host's model reads. Defaults to `Runs the <name> agent on a task ...`. */
    readonly description?: string
    /** Interface to bind. Defaults to `127.0.0.1`. A non-loopback bind requires `token` or `oauth`. */
    readonly hostname?: string
    /**
     * Static bearer token required on every request (`Authorization: Bearer <token>`).
     * It authenticates the HTTP request only: it never reaches the agent, its tools or its trace.
     * Exclusive with `oauth`: passing both rejects with `McpServerConfigError`.
     */
    readonly token?: string
    /**
     * OAuth 2.1 resource-server mode: every request needs an access token minted by an
     * external authorization server for `oauth.resource` (JWT checked against `jwksUri`,
     * or a custom `verifier`). Unauthenticated requests get 401 with an RFC 9728
     * `resource_metadata` challenge. Like `token`, the access token never reaches the agent.
     * Exclusive with `token`.
     */
    readonly oauth?: McpOAuthOptions
    /** Server name and tool title. Defaults to the name set via `.withName()`, else the agent id. */
    readonly name?: string
    /** Tool name. Defaults to `run_agent`. */
    readonly toolName?: string
    /** Endpoint path. Defaults to `/mcp`. */
    readonly path?: string
    /** Hostnames accepted in the `Host` header (DNS-rebinding protection). Defaults from the bind address. */
    readonly allowedHosts?: readonly string[]
    /** Exact `Origin` values accepted from browser clients. Defaults to none. */
    readonly allowedOrigins?: readonly string[]
}

/** Run limits and failure reporting shared by both `serveMCP()` transports. */
export interface ServeMcpRunOptions {
    /**
     * Most agent runs in flight at once. A call past the limit gets the tool error
     * "Server busy" and does not start a run. A positive integer; defaults to `4`.
     * Over HTTP the limit spans all requests.
     */
    readonly maxConcurrentRuns?: number
    /**
     * Wall-clock budget for one run, in milliseconds. When it elapses the run's
     * abort signal fires and the caller gets the "Agent run timed out" tool error.
     * A positive integer no larger than 2147483647; defaults to five minutes.
     */
    readonly runTimeoutMs?: number
    /**
     * How a successful run's text content block is rendered. `'text'` (the default)
     * is the plain answer; `'json'` is the JSON serialization of `structuredContent`
     * (`answer`, `runId`, ...), so a text-only host can pipe it to `jq`.
     */
    readonly responseFormat?: McpResponseFormat
    /**
     * Receives the detail of a failed run: the error a `run()` rejection carries,
     * or the `error` string of a `success: false` result. The MCP caller only sees
     * the generic "Agent run failed" (or the abstention reason when the agent
     * abstained). Defaults to writing one line to stderr (off the stdio protocol stream).
     */
    readonly onError?: (error: unknown) => void
}

/** A running MCP server. */
export interface ServeMcpHandle {
    /** The bound port (the real one when `port: 0` was passed). */
    readonly port: number
    /** Full endpoint URL, for example `http://127.0.0.1:3001/mcp`. */
    readonly url: string
    /** Stop listening and close open connections. */
    stop(): Promise<void>
}

/**
 * Options for `agent.serveMCP({ transport: 'stdio' })`: the MCP host spawns
 * this process and speaks JSON-RPC over its stdin and stdout.
 *
 * stdout carries protocol messages only. Anything else the process prints
 * there (logs, status output) corrupts the stream, so route it to stderr or
 * pass a dedicated `stdout` stream.
 */
export interface ServeMcpStdioOptions extends ServeMcpRunOptions {
    /** Selects the stdio transport. */
    readonly transport: 'stdio'
    /** Tool description the MCP host's model reads. Defaults to `Runs the <name> agent on a task ...`. */
    readonly description?: string
    /** Server name and tool title. Defaults to the name set via `.withName()`, else the agent id. */
    readonly name?: string
    /** Tool name. Defaults to `run_agent`. */
    readonly toolName?: string
    /** Stream the host writes requests to. Defaults to `process.stdin`. */
    readonly stdin?: Readable
    /** Stream the server writes responses to. Defaults to `process.stdout`. */
    readonly stdout?: Writable
}

/** A running MCP stdio server. */
export interface ServeMcpStdioHandle {
    /** Close the transport. In-flight tool calls see their abort signal fire, which stops their runs. */
    stop(): Promise<void>
}

/** Default MCP tool description for an agent called `name`. */
export const defaultMcpDescription = (name: string): string =>
    `Runs the ${name} agent on a task and returns its answer. Pass the task in plain language as \`input\`.`

/** Default {@link ServeMcpRunOptions.onError}: one stderr line via {@link serveRunErrorLogger}, the shape `@reactive-agents/mcp-server` uses. */
export const defaultMcpOnError = serveRunErrorLogger('serveMCP')

/** Default {@link ServeA2AOptions.onError}: one stderr line via {@link serveRunErrorLogger}. */
export const defaultA2AOnError = serveRunErrorLogger('serveA2A')

/** The receipt as a plain JSON object (a JSON round trip drops anything that is not data), or `undefined` when absent or not serializable. */
const jsonObjectOf = (value: unknown): Readonly<Record<string, unknown>> | undefined => {
    if (value === undefined) return undefined
    try {
        const parsed: unknown = JSON.parse(JSON.stringify(value))
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : undefined
    } catch {
        return undefined
    }
}

/**
 * The run's own data for an MCP host: `runId` (the trace id, else the durable
 * run id, else the task id, which is the same id), the trust `receipt` as a JSON
 * object, `tool_calls` (tool names in call order) and `unknowns` (what an
 * abstention said was missing, else the contract criteria left outstanding).
 * The run result carries no source list, so `sources` is not reported. The
 * server sends the heavy fields only when the call asks for them with `include`.
 */
export const mcpStructuredOf = (result: AgentResult): NonNullable<Awaited<ReturnType<AgentExecutor>>['structured']> => {
    const unknowns = result.abstention?.missing ?? result.metadata?.outstandingCriteria
    const toolCalls = result.metadata?.toolCalls
    const receipt = jsonObjectOf(result.receipt)
    return {
        runId: result.runId ?? result.metadata?.runId ?? result.taskId,
        ...(receipt === undefined ? {} : { receipt }),
        ...(toolCalls === undefined ? {} : { tool_calls: toolCalls.map((c) => c.name) }),
        ...(unknowns === undefined || unknowns.length === 0 ? {} : { unknowns: [...unknowns] }),
    }
}

/**
 * The one `run_agent` executor both MCP transports use. `run()` gets the input
 * text and the call's abort signal only (no transport or auth data), so a host
 * cancel or a closed connection stops the run. `success: false` is reported
 * with {@link declineMessage}: a run `error` goes to `onError`, never to the
 * caller.
 */
export const mcpExecutor =
    (run: ServeDeps['run'], onError: (error: unknown) => void = defaultMcpOnError): AgentExecutor =>
    async (input, context) => {
        const result = await run(input, context?.signal ? { signal: context.signal } : undefined)
        if (result.success) return { output: result.output, success: true, structured: mcpStructuredOf(result) }
        if (result.error !== undefined) reportRunError(onError, result.error)
        return { output: declineMessage(result), success: false }
    }

/**
 * The A2A executor: `(input, taskId) => Effect<string, A2AError>`. Threads
 * A2A's taskId into `run()` so `cancel()` correlation holds. A `run()`
 * rejection becomes an `A2AError` with {@link RUN_FAILED_MESSAGE}, and a
 * `success: false` result one with {@link declineMessage}; the detail of
 * either goes to `onError`, never to the caller.
 */
export const a2aExecutor =
    (run: ServeDeps['run'], onError: (error: unknown) => void = defaultA2AOnError) =>
    (input: string, taskId: string): Effect.Effect<string, A2AError> =>
        Effect.tryPromise({
            try: () => run(input, { taskId }),
            catch: (e) => e,
        }).pipe(
            Effect.tapError((e) => Effect.sync(() => reportRunError(onError, e))),
            Effect.mapError(() => new A2AError({ code: 'INTERNAL_ERROR', message: RUN_FAILED_MESSAGE })),
            Effect.flatMap((result) => a2aResultToEffect(result, onError)),
        )

/**
 * Serve the agent over A2A (body of `ReactiveAgent.serveA2A()`, moved verbatim).
 *
 * Cancel correlation: A2A's minted `taskId` is passed into `run()`'s
 * `options.taskId`, so the id `agent.cancel(taskId)` expects is the id A2A
 * already knows.
 */
export async function serveA2AFacade(deps: ServeDeps, options?: ServeA2AOptions): Promise<ServeA2AHandle> {
    const port = options?.port ?? deps.a2aDefaultPort ?? 3000
    const name = options?.name ?? deps.name
    const basePath = options?.basePath ?? deps.a2aDefaultBasePath

    // Executor seam (see a2aExecutor): run() failures surface as A2AError
    // with generic text; their detail goes to onError.
    const executor = a2aExecutor(deps.run, options?.onError ?? defaultA2AOnError)

    const agentCard = generateAgentCard({
        name,
        description: options?.description,
        // Actual bound port isn't known until `start()` resolves (esp. with
        // `port: 0`), so the card's `url` uses the requested port; callers
        // that need the resolved port read `handle.port`. Includes
        // `basePath` when set, since that's where the routes actually live.
        url: `http://${options?.hostname ?? '127.0.0.1'}:${port}${basePath ?? ''}`,
    })

    // Pass hostname/token as explicit per-call parameters (never a
    // process.env mutation — that would leak across concurrent/sequential
    // serveA2A() calls in the same process, see the A2A repair plan's
    // final-review C1 finding). createA2AHttpServer falls back to
    // RA_A2A_HOST/RA_A2A_TOKEN itself when neither is given here, which
    // preserves `rax serve`'s env-driven behavior.
    const serverLayer = createA2AHttpServer(port, executor, basePath, {
        hostname: options?.hostname,
        token: options?.token,
    }).pipe(Layer.provide(createA2AServer(agentCard)))

    const { boundPort, stop } = await Effect.runPromise(
        Effect.gen(function* () {
            const server = yield* A2AHttpServer
            const boundPort = yield* server.start()
            return { boundPort, stop: () => Effect.runPromise(server.stop()) }
        }).pipe(Effect.provide(serverLayer)),
    )

    return {
        port: boundPort,
        stop: async () => {
            await stop()
        },
    }
}

/**
 * Serve the agent as one MCP tool (`@reactive-agents/mcp-server`) over
 * streamable HTTP, or over stdio with `{ transport: 'stdio' }`.
 *
 * Both transports use {@link mcpExecutor} and {@link defaultMcpDescription},
 * so a host sees the same tool and the same decline text either way. The HTTP
 * bearer token stays in the HTTP layer (`secureServe`), so it never reaches
 * the agent (MCP security best practices: no token passthrough). A `run()`
 * rejection or a run `error` becomes `isError: true` with the generic
 * "Agent run failed"; the detail goes to `onError`.
 *
 * Cancellation: the call's abort signal (host cancel, closed connection,
 * `stop()`) is passed to `run()`, which interrupts the run. Durable agents
 * (`.withDurableRuns()`) and plan runs do not honor it yet.
 */
export async function serveMcpFacade(
    deps: ServeDeps,
    options?: ServeMcpOptions | ServeMcpStdioOptions,
): Promise<ServeMcpHandle | ServeMcpStdioHandle> {
    const name = options?.name ?? deps.name
    const description = options?.description ?? defaultMcpDescription(name)
    const onError = options?.onError ?? defaultMcpOnError
    const executor = mcpExecutor(deps.run, onError)
    const maxConcurrentRuns = options?.maxConcurrentRuns
    const runTimeoutMs = options?.runTimeoutMs
    const responseFormat = options?.responseFormat
    const { createAgentMcpServer, serveAgentMcpHttp } = await import('@reactive-agents/mcp-server')
    if (options?.transport === 'stdio') {
        const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js')
        const server = createAgentMcpServer({ name, description, executor, toolName: options.toolName, maxConcurrentRuns, runTimeoutMs, responseFormat, onError })
        await server.connect(new StdioServerTransport(options.stdin, options.stdout))
        return { stop: () => server.close() }
    }
    return serveAgentMcpHttp({
        name,
        description,
        executor,
        // Unset options stay undefined, so serveAgentMcpHttp applies its own defaults.
        toolName: options?.toolName,
        port: options?.port,
        hostname: options?.hostname,
        token: options?.token,
        oauth: options?.oauth,
        path: options?.path,
        allowedHosts: options?.allowedHosts,
        allowedOrigins: options?.allowedOrigins,
        maxConcurrentRuns,
        runTimeoutMs,
        responseFormat,
        onError,
    })
}
