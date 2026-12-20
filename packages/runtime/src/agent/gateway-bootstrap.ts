/**
 * Gateway loop bootstrap.
 *
 * Resolves Gateway + Scheduler services from the managed runtime,
 * optionally resolves EventBus + ObservabilityService for logging,
 * builds the routing log helper, and initializes channel adapters
 * (webhook/bot integrations) registered via .withChannels().
 *
 * Used by ReactiveAgent.start() before the main heartbeat/cron loop
 * begins. The returned bundle exposes the resolved services + the
 * log helper + cleanup so the loop body can dispatch events and
 * compose policies.
 *
 * Lifted from builder.ts pre-W25 (6,232-LOC checkpoint).
 */

import { Effect, type Context, type ManagedRuntime } from 'effect'
import type { AgentEvent, EventBus } from '@reactive-agents/core'
import { generateTaskId } from '@reactive-agents/core'
import type { ChannelService } from '@reactive-agents/channels'
import type { ScheduleRegistryService } from '@reactive-agents/gateway'
import type {
    GatewayService as GatewayServiceTag,
    SchedulerService as SchedulerServiceTag,
} from '@reactive-agents/gateway'
import type { ObservabilityService as ObservabilityServiceTag } from '@reactive-agents/observability'
import type { StimulusPipeline } from '../services/stimulus-pipeline.js'
import type { RunStore } from '../services/run-store.js'
import { errorMessage } from '@reactive-agents/core'
import type { ChannelsConfig } from '../channels-config.js'
import type { ChatReply } from '../chat.js'
import { yieldService } from '../builder/helpers.js'
import { gatewayAgentPromptPrefix } from './gateway-persona.js'
import { validatePersona } from '../builder/persona.js'

/** Resolved service interface aliases for Gateway/Scheduler/EventBus/Observability. */
type GatewayService = Context.Tag.Service<typeof GatewayServiceTag>
type SchedulerService = Context.Tag.Service<typeof SchedulerServiceTag>
type EventBusService = Context.Tag.Service<typeof EventBus>
type ObservabilityServiceImpl = Context.Tag.Service<
    typeof ObservabilityServiceTag
>

/** Requirements the bootstrap effects run against (identifiers of the owning tags). */
export type BootstrapRuntimeR =
    | Context.Tag.Identifier<typeof GatewayServiceTag>
    | Context.Tag.Identifier<typeof SchedulerServiceTag>
    | Context.Tag.Identifier<typeof EventBus>
    | Context.Tag.Identifier<typeof ObservabilityServiceTag>

type GatewayLogLevel = "error" | "debug" | "info" | "warn"

export type GLog = (
    level: GatewayLogLevel,
    message: string,
    metadata?: Record<string, unknown>
) => void

/**
 * Minimal session shape needed by the channel adapter agentFactory.
 * Mirrors the AgentSession.chat() return signature without coupling to its full type.
 */
export interface ChannelSession {
    chat: (
        message: string
    ) => Promise<ChatReply>
}

/**
 * Builder hooks the bootstrap needs. Kept minimal so the module
 * doesn't reach into the full ReactiveAgent surface.
 */
export interface BootstrapDeps {
    readonly runtime: ManagedRuntime.ManagedRuntime<BootstrapRuntimeR, never>
    readonly channelsConfig: ChannelsConfig | undefined
    readonly gatewayIntervalMs: number
    /** Builds an AgentSession-like wrapper for channel adapter agentFactory. */
    readonly createSession: (sessionId: string) => {
        chat: (
            message: string
        ) => Promise<ChatReply>
    }
}

export interface GatewayBootstrapSuccess {
    readonly ok: true
    readonly gw: GatewayService
    readonly sched: SchedulerService
    readonly eb: EventBusService | null
    readonly obs: ObservabilityServiceImpl | null
    readonly glog: GLog
    readonly channelAdaptersCleanup: (() => Promise<void>) | null
    /** Durable schedule registry (null if the runtime carries none). */
    readonly registry: ScheduleRegistryService | null
    /** Channel service when `.withChannels()` is configured, for schedule result delivery. */
    readonly channelService: Pick<ChannelService, 'deliver' | 'status'> | null
    /** Optional StimulusPipeline resolved when available in the runtime. */
    readonly stimulusPipeline: StimulusPipeline | null
    /** Optional durable RunStore resolved when available in the runtime (for WorkItem tracking). */
    readonly runStore: RunStore | null
}

export interface GatewayBootstrapFailure {
    readonly ok: false
    readonly error: Error
}

export type GatewayBootstrapResult =
    | GatewayBootstrapSuccess
    | GatewayBootstrapFailure

/**
 * Resolve gateway + scheduler + (optional) eventbus/obs services and
 * initialize channel adapters. Returns a discriminated union so the
 * caller can propagate the gateway-not-configured error path with
 * byte-identical behavior.
 */
export const bootstrapGateway = async (
    deps: BootstrapDeps
): Promise<GatewayBootstrapResult> => {
    const { runtime, channelsConfig, gatewayIntervalMs, createSession } = deps

    let gw: GatewayService
    let sched: SchedulerService
    let eb: EventBusService | null = null
    let obs: ObservabilityServiceImpl | null = null

    try {
        const services = await runtime.runPromise(
            Effect.gen(function* () {
                const gwMod = yield* Effect.promise(
                    () => import('@reactive-agents/gateway')
                )
                const g = yield* yieldService(gwMod.GatewayService)
                const s = yield* yieldService(gwMod.SchedulerService)
                return { gw: g, sched: s }
            })
        )
        gw = services.gw
        sched = services.sched
    } catch {
        return {
            ok: false,
            error: new Error(
                'Gateway not configured. Call .withGateway() before .start()'
            ),
        }
    }

    // Resolve the durable schedule registry (optional: absent only in stripped test runtimes)
    let registry: ScheduleRegistryService | null = null
    try {
        registry = await runtime.runPromise(
            Effect.gen(function* () {
                const gwMod = yield* Effect.promise(
                    () => import('@reactive-agents/gateway')
                )
                const opt = yield* Effect.serviceOption(gwMod.ScheduleRegistry)
                return opt._tag === 'Some' ? opt.value : null
            })
        )
    } catch {
        /* no registry: schedule outcomes are not recorded */
    }

    // Resolve optional StimulusPipeline + RunStore for Gateway -> StimulusPipeline -> WakeupBoundary -> WorkItem
    let stimulusPipeline: StimulusPipeline | null = null
    let runStore: RunStore | null = null
    try {
        const convergence = await runtime.runPromise(
            Effect.gen(function* () {
                const [pipelineMod, storeMod] = yield* Effect.all([
                    Effect.promise(() => import('../services/stimulus-pipeline.js')),
                    Effect.promise(() => import('../services/run-store.js')),
                ])
                const pipelineOpt = yield* Effect.serviceOption(pipelineMod.StimulusPipelineService)
                const storeOpt = yield* Effect.serviceOption(storeMod.RunStoreService)
                return {
                    stimulusPipeline: pipelineOpt._tag === 'Some' ? pipelineOpt.value : null,
                    runStore: storeOpt._tag === 'Some' ? storeOpt.value : null,
                }
            })
        )
        stimulusPipeline = convergence.stimulusPipeline
        runStore = convergence.runStore
    } catch {
        /* optional convergence services absent */
    }

    // Resolve EventBus for observability (optional)
    try {
        eb = await runtime.runPromise(
            Effect.gen(function* () {
                const coreMod = yield* Effect.promise(
                    () => import('@reactive-agents/core')
                )
                return yield* yieldService(coreMod.EventBus)
            })
        )
    } catch {
        /* EventBus not in runtime — no observability */
    }

    // Resolve ObservabilityService for structured logging (optional)
    try {
        obs = await runtime.runPromise(
            Effect.gen(function* () {
                const obsMod = yield* Effect.promise(
                    () => import('@reactive-agents/observability')
                )
                return yield* yieldService(obsMod.ObservabilityService)
            })
        )
    } catch {
        /* ObservabilityService not in runtime — no logging */
    }

    // Gateway log helper — routes through ObservabilityService when available
    const glog: GLog = (level, message, metadata) => {
        if (!obs) return
        runtime
            .runPromise(
                obs.log(level, `◉ [gateway] ${message}`, metadata ?? {})
            )
            .catch(() => {})
    }

    glog('info', `started (interval=${gatewayIntervalMs}ms)`)

    let channelAdaptersCleanup: (() => Promise<void>) | null = null
    let channelService: Pick<ChannelService, 'deliver' | 'status'> | null = null

    if (channelsConfig?.adapters && channelsConfig.adapters.length > 0) {
        try {
            const chMod = await import('@reactive-agents/channels')
            const triggers = new chMod.TriggerRegistry()
            for (const t of channelsConfig.triggers ?? []) {
                triggers.register(t)
            }
            if (channelsConfig.defaultAgent) {
                triggers.setDefaultAgent(channelsConfig.defaultAgent)
            }
            const sessions = new chMod.SessionBridge({
                agentFactory: async (agentConfig, sessionId) => {
                    // A trigger's derive() merges per message, after the start() check ran,
                    // so a bad persona rejects this turn here instead of reaching the prompt.
                    const persona = agentConfig?.persona
                    if (persona) {
                        validatePersona(
                            persona,
                            'withChannels() trigger agent persona (after derive())'
                        )
                    }
                    const session = createSession(sessionId)
                    const prefix = gatewayAgentPromptPrefix(agentConfig)
                    return {
                        chat: async (message: string) => {
                            const r = await session.chat(
                                `${prefix}${message}`
                            )
                            return {
                                message: r.message,
                                tokens: r.tokens,
                            }
                        },
                    }
                },
            })
            const channelSvc = new chMod.ChannelService({
                triggers,
                sessions,
                evaluatePolicy: (event) => gw.processEvent(event),
                taskId: () => generateTaskId(),
                eventBus:
                    eb !== null
                        ? {
                              publish: (e: AgentEvent) =>
                                  eb.publish(e) as Effect.Effect<
                                      void,
                                      never
                                  >,
                          }
                        : undefined,
            })
            for (const adapter of channelsConfig.adapters) {
                await Effect.runPromise(
                    channelSvc.registerAdapter(adapter)
                )
            }
            channelService = channelSvc
            glog(
                'info',
                `channels: started ${channelsConfig.adapters.length} adapter(s)`
            )
            channelAdaptersCleanup = async () => {
                try {
                    await Effect.runPromise(channelSvc.shutdown())
                } catch {
                    /* ignore */
                }
                // shutdown() only owns canonical adapters; legacy ones still disconnect here.
                for (const adapter of channelsConfig.adapters) {
                    if (chMod.isChannelAdapter(adapter)) continue
                    try {
                        await Effect.runPromise(adapter.disconnect())
                    } catch {
                        /* ignore */
                    }
                }
            }
        } catch (err) {
            glog(
                'error',
                `channels: failed to start — ${errorMessage(err)}`
            )
        }
    }

    return {
        ok: true,
        gw,
        sched,
        eb,
        obs,
        glog,
        channelAdaptersCleanup,
        registry,
        channelService,
        stimulusPipeline,
        runStore,
    }
}
