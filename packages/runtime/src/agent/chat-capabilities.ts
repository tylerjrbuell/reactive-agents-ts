/**
 * Shared `ChatEngine` host capabilities for `ReactiveAgent`.
 *
 * The agent builds three ChatEngines (agent-scoped default, legacy
 * history/sessionId compat, and `session()`); the `complete` and `publishTurn`
 * capabilities were copy-pasted across all three. They live here once so the
 * three sites cannot drift.
 */
import { Effect, Option, type ManagedRuntime } from 'effect'
import { ToolService } from '@reactive-agents/tools'
import type { EnvironmentSnapshotInput } from '../chat/environment-snapshot.js'
import { EMPTY_COST_SUM, EventBus, addCost, emitErrorSwallowed, errorTag, generateTaskId, type LlmCallPurpose, type RunOrigin, type RunPosture } from '@reactive-agents/core'
import { originCarry, planPosture, seedCarry, snapshotToTodoSeed, type TodoSeedOption } from '../chat/todo-seed.js'
import { watchChecklist, type PlanRuntime } from './plan-watch.js'
import { workspaceCarry, type WorkspaceOption } from '../engine/start-run.js'
import { skillsOption, type SkillsRunOption } from '../runtime-skills-layer.js'
import type { RunHandle } from '../run-controller.js'
import type { StreamDensity } from '../stream-types.js'
import { LLMService } from '@reactive-agents/llm-provider'
import { gatewayComplete } from '@reactive-agents/reasoning'
import type { ChatEngineCapabilities, ChatEngineOptions } from '../chat/engine.js'
import type { ChatMessage, SessionOptions } from '../chat.js'
import type { AgentResult } from '../builder/types.js'
import { runFacadeEffect } from './run-facade-effect.js'
import type { TaskInput } from './task-input.js'

/** The services the chat capabilities run against (contravariant: any richer runtime fits). */
type ChatRuntime = ManagedRuntime.ManagedRuntime<LLMService | EventBus, never>

type ChatEngineComplete = ChatEngineCapabilities['complete']
/**
 * `complete` plus a per-call `thinking` override in and the emitted `thinking` text out (engine
 * ignores both), and an optional `purpose` stamped on the traced `llm-exchange` (default `'synthesize'`).
 */
export type ChatComplete = (
    params: Parameters<ChatEngineComplete>[0] & { thinking?: boolean; purpose?: LlmCallPurpose },
) => Promise<Awaited<ReturnType<ChatEngineComplete>> & { thinking?: string }>

/**
 * Plain conversational completion (no tools) through the LLM gateway.
 *
 * A failed model call rejects with the provider's own error (e.g. the typed
 * `LLMError` for a model that is not pulled), so its `message` is the cause
 * line with no class-tag prefix. It is not a run, so there is no result
 * envelope to carry the failure; `runStream()` reports the same failure as a
 * `StreamCompleted` with `success: false`.
 */
export const makeChatComplete =
    (runtime: ChatRuntime): ChatComplete =>
    async (params) => {
        const response = await runFacadeEffect(
            runtime,
            Effect.gen(function* () {
                const llm = yield* LLMService
                return yield* gatewayComplete(
                    llm,
                    { purpose: params.purpose ?? 'synthesize', budgetTokens: params.budgetTokens ?? 4096 },
                    {
                        messages: params.messages,
                        systemPrompt: params.systemPrompt,
                        // No temperature: the agent's configured default applies, as on run().
                        ...(params.thinking !== undefined ? { thinking: params.thinking } : {}),
                    },
                )
            }),
        )
        return {
            message: response.content,
            ...(response.thinking ? { thinking: response.thinking } : {}),
            tokens: response.usage?.totalTokens,
            ...(typeof response.usage?.inputTokens === 'number'
                ? { inputTokens: response.usage.inputTokens }
                : {}),
            ...(typeof response.usage?.outputTokens === 'number'
                ? { outputTokens: response.usage.outputTokens }
                : {}),
            cost: response.usage?.estimatedCost,
            // An unpriced call (or no usage) is unknown, not free (core addCost rule).
            ...(addCost(EMPTY_COST_SUM, response.usage?.estimatedCost).complete ? {} : { costComplete: false }),
        }
    }

/**
 * Publish a `ChatTurn` event on the agent's EventBus. With `swallowSite`, a
 * publish failure is recorded as a swallowed error (the turn already
 * succeeded); without it the failure propagates (legacy compat behavior).
 */
export const makeChatPublishTurn =
    (runtime: ChatRuntime, swallowSite?: string): NonNullable<ChatEngineCapabilities['publishTurn']> =>
    async (turn) => {
        const publish = EventBus.pipe(Effect.flatMap((bus) => bus.publish(turn)))
        await runtime.runPromise(
            swallowSite === undefined
                ? publish
                : publish.pipe(
                      Effect.catchAll((err) =>
                          emitErrorSwallowed({ site: swallowSite, tag: errorTag(err) }),
                      ),
                  ),
        )
    }

/** Publish an `EnvironmentChanged` event on the agent's EventBus (failure swallowed: the turn must not fail). */
export const makeChatPublishEnvironment =
    (runtime: ChatRuntime, swallowSite: string): NonNullable<ChatEngineCapabilities['publishEnvironment']> =>
    async (event) => {
        await runtime.runPromise(
            EventBus.pipe(
                Effect.flatMap((bus) => bus.publish(event)),
                Effect.catchAll((err) => emitErrorSwallowed({ site: swallowSite, tag: errorTag(err) })),
            ),
        )
    }

/** Publish a `ChatModeChanged` event on the agent's EventBus (the engine swallows a failed publish). */
export const makeChatPublishMode =
    (runtime: ChatRuntime): NonNullable<ChatEngineCapabilities['publishMode']> =>
    (event) => runtime.runPromise(EventBus.pipe(Effect.flatMap((bus) => bus.publish(event))))

/** Publish a `PlanRecorded` event on the agent's EventBus (the engine swallows a failed publish). */
export const makeChatPublishPlan =
    (runtime: ChatRuntime): NonNullable<ChatEngineCapabilities['publishPlan']> =>
    (event) => runtime.runPromise(EventBus.pipe(Effect.flatMap((bus) => bus.publish(event))))

/**
 * Names of the tools actually registered on the agent's `ToolService`, read
 * synchronously (the registry is Ref-backed). `[]` when the agent has no tools
 * layer or the read cannot complete synchronously — never throws.
 */
export const registeredToolNames = (runtime: ChatRuntime): string[] => {
    try {
        return runtime.runSync(
            Effect.serviceOption(ToolService).pipe(
                Effect.flatMap((o) =>
                    Option.isSome(o)
                        ? o.value.listTools().pipe(Effect.map((ts) => ts.map((t) => t.name)))
                        : Effect.succeed<string[]>([]),
                ),
            ),
        )
    } catch {
        return []
    }
}

/**
 * Default tool-loop routing for a chat turn, from the agent's capability (not the
 * message wording). Precedence per turn, applied by the engine: explicit
 * `useTools` > `.withToolIntent()` classifier > this: tool loop iff the agent
 * has capability tools. A tools agent still answers a trivial message in one
 * iteration via `final-answer`; a tool-less agent stays on the direct path.
 */
export const makeChatToolIntent =
    (config: { toolIntentClassifier?: (message: string) => boolean; hasCapabilityTools?: boolean } | undefined): ChatEngineCapabilities['toolIntent'] =>
    (message) => (config?.toolIntentClassifier ?? (() => config?.hasCapabilityTools === true))(message)

/** Fill `toolNames` from the runtime's real tool registry when the host omitted it. */
const withRuntimeTools = (runtime: ChatRuntime, input: EnvironmentSnapshotInput): EnvironmentSnapshotInput =>
    input.toolNames !== undefined ? input : { ...input, toolNames: registeredToolNames(runtime) }

/**
 * Environment ports for `session()`. A host supplying `environment` without its
 * own `publishEnvironment` gets the EventBus publisher, so trace bridges see it.
 * A host that omits `toolNames` gets the agent's real registered tool set.
 */
export const sessionEnvironmentPorts = (
    runtime: ChatRuntime,
    options: SessionOptions | undefined,
): Pick<ChatEngineCapabilities, 'environment' | 'publishEnvironment'> => ({
    ...(options?.environment ? { environment: () => withRuntimeTools(runtime, options.environment!()) } : {}),
    ...(options?.environment
        ? { publishEnvironment: options.publishEnvironment ?? makeChatPublishEnvironment(runtime, 'runtime/src/reactive-agent.ts:session-environment') }
        : {}),
})

/**
 * Engine options for the environment: the `environmentUpdates` opt-out and the
 * `initialEnvironment` seed (absent unless the host set them). A seed without
 * `toolNames` is filled with the current registry so it cannot fabricate a
 * "tools added" diff.
 */
export const sessionEnvironmentOption = (
    runtime: ChatRuntime,
    options: SessionOptions | undefined,
): Pick<ChatEngineOptions, 'environmentUpdates' | 'initialEnvironment'> => ({
    ...(options?.environmentUpdates !== undefined ? { environmentUpdates: options.environmentUpdates } : {}),
    ...(options?.initialEnvironment ? { initialEnvironment: withRuntimeTools(runtime, options.initialEnvironment) } : {}),
})

/** Per-turn options every chat path forwards to the run (posture, origin, environment notice, workspace, skill pins). */
type TurnRunOptions = { environmentUpdate?: string; posture?: RunPosture; origin?: RunOrigin } & WorkspaceOption & SkillsRunOption

const turnRunOptions = (opts: TurnRunOptions | undefined): TurnRunOptions => ({
    ...(opts?.environmentUpdate ? { environmentUpdate: opts.environmentUpdate } : {}),
    ...planPosture(opts?.posture),
    ...originCarry(opts?.origin),
    ...workspaceCarry(opts?.workspace),
    ...skillsOption(opts?.skills),
})

/**
 * `runTask` adapter for every agent ChatEngine (`chat()`, legacy chat,
 * `session()`): forwards history, iteration cap, the to-do seed and the per-turn
 * options to `run()`. With a `runtime` and a turn that reports its list
 * (`onTodo`), it watches the run's checklist on the bus and hands the final list
 * back, so a buffered turn carries the to-do list exactly as a streamed one does.
 */
export const makeSessionRunTask =
    (
        run: (input: TaskInput, o: { history?: ChatMessage[]; maxIterations?: number; taskId?: string } & TodoSeedOption & TurnRunOptions) => Promise<AgentResult>,
        runtime?: PlanRuntime,
    ): NonNullable<ChatEngineCapabilities['runTask']> =>
    async (input, opts) => {
        const taskId = runtime && opts?.onTodo ? String(generateTaskId()) : undefined
        const watch = runtime && taskId ? await watchChecklist(runtime, taskId) : undefined
        try {
            const result = await run(input, {
                ...(opts?.history ? { history: [...opts.history] } : {}),
                ...(opts?.maxIterations !== undefined ? { maxIterations: opts.maxIterations } : {}),
                ...(taskId ? { taskId } : {}),
                ...seedCarry(opts),
                ...turnRunOptions(opts),
            })
            const seen = watch?.result()
            if (seen?.snapshot) opts?.onTodo?.(snapshotToTodoSeed(seen.snapshot))
            if (seen && seen.findings.length > 0) opts?.onFindings?.(seen.findings)
            return result
        } finally {
            await watch?.stop()
        }
    }

/** `runStreamTask` adapter for `session()`: forwards history, density, signal, to-do seed and the per-turn options to `runStream()`. */
export const makeSessionRunStreamTask =
    (
        runStream: (
            input: TaskInput,
            o: { history?: ChatMessage[]; density?: StreamDensity; signal?: AbortSignal } & TodoSeedOption & TurnRunOptions,
        ) => RunHandle,
    ): NonNullable<ChatEngineCapabilities['runStreamTask']> =>
    (input, opts) =>
        runStream(input, {
            history: opts.history ? [...opts.history] : undefined,
            density: opts.density,
            signal: opts.signal,
            ...seedCarry(opts),
            ...turnRunOptions(opts),
        })
