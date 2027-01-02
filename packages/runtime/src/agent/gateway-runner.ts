/**
 * Gateway lifecycle helpers (W26-D step 1).
 *
 * Extracted from reactive-agent.ts. `startGateway` runs the persistent
 * gateway loop (heartbeats + crons + channel subscriptions) and returns a
 * GatewayHandle. `queryGatewayStatus` peeks at the current GatewayStatus
 * if the gateway service is available, otherwise returns null.
 *
 * Both functions take a typed view of the ReactiveAgent's internal state
 * via `ReactiveAgentGatewayView` so the methods stay thin wrappers (one-liners).
 */
import { Effect, ManagedRuntime } from "effect";
import type { AgentEvent } from "@reactive-agents/core";
import type { AgentSession, SessionOptions } from "../chat.js";
import {
  bootstrapGateway,
  type GLog,
  type BootstrapRuntimeR,
} from "./gateway-bootstrap.js";
import { makeExecuteEvent } from "./execute-event.js";
import { validateGatewayPersonas } from "./gateway-persona.js";
import {
  makeGatewayInboundQueue,
  type GatewayInboundQueue,
  type InboundQueueOverflow,
} from "./gateway-inbound-queue.js";
import type { ChannelService, RouterStatus } from "@reactive-agents/channels";
import { startChannelRouterHost, type ChannelRouterHost } from "./channel-router-host.js";
import { makeScheduleReporter } from "./gateway-schedule-report.js";
import { startRuntimeIngress } from "./gateway-ingress.js";
import type { GatewayEvent } from "@reactive-agents/gateway";
import { makeGatewayTick } from "./gateway-tick.js";
import { makeGatewayLifecycle } from "./gateway-lifecycle.js";
import {
  subscribeChannelHandler,
  buildGatewayHandle,
  channelOwnedAdapterIds,
} from "./gateway-driver.js";
import { createChatManager } from "./chat-manager-factory.js";
import {
  channelOutboundToolGuidance,
} from "../gateway-context-formatting.js";
import type { ChannelsConfig } from "../channels-config.js";
import type { GatewaySummary, GatewayHandle } from "../builder/types.js";

/**
 * Typed view of the ReactiveAgent internals consumed by the gateway runner.
 * Mirrors private fields that were accessed via `self.*` inside the original
 * `start()` method body.
 */
export interface ReactiveAgentGatewayView {
  // The view's runtime is read directly (requirement-free effects: the
  // `queryGatewayStatus` gen is seam-cast to `Effect<any>`, `eb.publish` is
  // `R = never`) AND forwarded to `bootstrapGateway` (needs the gateway
  // services) / `createChatManager` (requirement-free). ManagedRuntime is
  // contravariant in R, so the bootstrap's requirement set is the tightest
  // type that flows into both; the agent's `ManagedRuntime<ReactiveAgentRuntimeR, never>`
  // is assignable to it.
  readonly runtime: ManagedRuntime.ManagedRuntime<BootstrapRuntimeR, never>;
  readonly engine: {
    execute: (task: any) => Effect.Effect<any, any>;
  };
  readonly agentId?: string;
  readonly _channelsConfig?: ChannelsConfig;
  readonly _gatewayEnabled?: boolean;
  readonly _gatewayIntervalMs?: number;
  readonly _hasCustomHeartbeatInstruction?: boolean;
  readonly _gatewayPersistMemory?: boolean;
  readonly _sessionPersist?: boolean;
  session: (
    options?: SessionOptions & {
      persist?: boolean;
      id?: string;
      maxAgeDays?: number;
    },
  ) => AgentSession;
}

/**
 * Peek at the gateway service status. Returns `null` when the gateway service
 * is not wired or any error occurs (service unavailable, runtime in shutdown,
 * etc.) — callers treat null as "no gateway info available."
 */
export const queryGatewayStatus = async (
  self: ReactiveAgentGatewayView,
): Promise<import("@reactive-agents/gateway").GatewayStatus | null> => {
  try {
    const gwMod = await import("@reactive-agents/gateway");
    const status: import("@reactive-agents/gateway").GatewayStatus =
      await self.runtime.runPromise(
        Effect.gen(function* () {
          const gw = yield* gwMod.GatewayService;
          return yield* gw.status();
        }) as Effect.Effect<any>,
      );
    const live = liveGateway.get(self);
    return live ? gwMod.withInboundQueue(status, live.queue.stats()) : status;
  } catch {
    return null;
  }
};

/** The `.withGateway()` options the runner reads (queue, ingress, chat mode). */
export interface RunnerGatewayOptions {
  accessControl?: { mode?: "chat" | "task"; sessionTtlDays?: number };
  port?: number;
  webhooks?: readonly {
    path: string;
    adapter: string;
    secret?: string;
    events?: readonly string[];
  }[];
  queue?: { capacity?: number; overflow?: InboundQueueOverflow };
  ingress?: { channels?: false | readonly string[] };
}

const gatewayOptionsByAgent = new WeakMap<object, RunnerGatewayOptions>();

/**
 * Hand an agent's `.withGateway()` options to the runner. The agent class never
 * carried them, so queue/port/webhooks/chat-mode config silently fell back to defaults.
 */
export const bindGatewayOptions = (
  agent: object,
  options: RunnerGatewayOptions,
): void => {
  gatewayOptionsByAgent.set(agent, options);
};

/** Runtime-owned pieces of a started gateway, keyed by agent (set by `startGateway`). */
const liveGateway = new WeakMap<
  object,
  {
    readonly queue: GatewayInboundQueue;
    readonly channels: Pick<ChannelService, "status"> | null;
  }
>();

/** Channel routers started by `startGateway`, keyed by agent. */
const routerHosts = new WeakMap<object, ChannelRouterHost>();

/** Router status (channels, route and drop counts, active sessions); `null` when no router is running. */
export const queryChannelRouterStatus = async (self: object): Promise<RouterStatus | null> => {
  const host = routerHosts.get(self);
  return host ? Effect.runPromise(host.router.status) : null;
};

/**
 * Channel snapshot (adapters, sessions, message counters) once the gateway has started with
 * `.withChannels()`. `null` before start or when no channels are configured.
 */
export const queryChannelStatus = (
  self: object,
): import("@reactive-agents/channels").ChannelStatus | null =>
  liveGateway.get(self)?.channels?.status() ?? null;

/**
 * Start the persistent gateway loop (heartbeats + crons + channel handlers).
 *
 * Requires `.withGateway()` configured at build time. Throws when not enabled.
 * Returns a GatewayHandle whose `.stop()` ends the loop and `.done` resolves
 * with a GatewaySummary once the loop exits.
 */
export const startGateway = (self: ReactiveAgentGatewayView): GatewayHandle => {
  if (!self._gatewayEnabled) {
    throw new Error(
      "Gateway not configured. Call .withGateway() before .start()",
    );
  }
  // Trigger-path personas fail here, synchronously, not in a prompt.
  validateGatewayPersonas(self._channelsConfig);

  let stopped = false;
  let heartbeatsFired = 0;
  let totalRuns = 0;
  let cronChecks = 0;
  let chatTurns = 0;
  let lastCompactionAt = 0;
  let resolveStop: ((summary: GatewaySummary) => void) | null = null;
  let startupLog: GLog | null = null;
  // One scope for everything startup acquires: stop() closes it at any point, and a resource
  // that lands after stop() is torn down on registration.
  const lifecycle = makeGatewayLifecycle((label, err) =>
    startupLog?.("warn", `gateway cleanup "${label}" failed: ${String(err)}`),
  );

  const stopPromise = new Promise<GatewaySummary>((resolve) => {
    resolveStop = resolve;
  });

  const gatewayIntervalMs = self._gatewayIntervalMs ?? 60_000;

  // Start the loop asynchronously
  const loopPromise = (async () => {
    const channelsCfg = self._channelsConfig;
    const bootstrap = await bootstrapGateway({
      runtime: self.runtime,
      // Routed channels run through the router host, never the legacy trigger path.
      channelsConfig: channelsCfg?.routes?.length ? undefined : channelsCfg,
      gatewayIntervalMs,
      createSession: (sessionId) =>
        self.session({
          id: sessionId,
          persist: self._sessionPersist,
        }),
    });

    if (!bootstrap.ok) {
      const summary: GatewaySummary = {
        heartbeatsFired,
        totalRuns,
        cronChecks,
        chatTurns,
        error: bootstrap.error.message,
      };
      (resolveStop as ((s: GatewaySummary) => void) | null)?.(summary);
      throw bootstrap.error;
    }

    const { gw, sched, eb, glog } = bootstrap;
    startupLog = glog;
    const adaptersCleanup = bootstrap.channelAdaptersCleanup;
    if (adaptersCleanup) await lifecycle.onClose("channel-adapters", adaptersCleanup);
    if (stopped) return;
    if (channelsCfg?.routes && channelsCfg.routes.length > 0) {
      try {
        const host = await startChannelRouterHost({
          config: channelsCfg,
          log: glog,
          ...(eb !== null ? { eventBus: { publish: (e: AgentEvent) => eb.publish(e) as Effect.Effect<void, never> } } : {}),
        });
        routerHosts.set(self, host);
        await lifecycle.onClose("channel-router", async () => {
          routerHosts.delete(self);
          await host.stop();
        });
      } catch (err) {
        // Routes are configured, so the router is the inbound path: a gateway without it would
        // look healthy while receiving nothing. Fail closed and report why in the summary.
        const message = `channel router failed to start: ${String(err)}`;
        glog("error", message);
        stopped = true;
        await lifecycle.close();
        (resolveStop as ((s: GatewaySummary) => void) | null)?.({
          heartbeatsFired,
          totalRuns,
          cronChecks,
          chatTurns,
          error: message,
        });
        throw err;
      }
    }
    if (stopped) return;

    // Helper to publish events safely
    const publish = async (event: AgentEvent) => {
      if (!eb) return;
      try {
        await self.runtime.runPromise(eb.publish(event));
      } catch {
        /* observability errors don't kill the loop */
      }
    };

    // Helper to run an event through the gateway and execute if approved.
    // Guarded by `isExecuting` to prevent overlapping agent runs.
    // Each execution uses a unique agentId suffix so it bootstraps with empty
    // memory — gateway runs are stateless and don't carry context from prior runs.
    const runEvent = makeExecuteEvent({
      publish,
      glog,
      engine: self.engine,
      runtime: self.runtime,
      gw,
      agentId: self.agentId ?? "unknown",
      persistMemory: self._gatewayPersistMemory ?? false,
      incrementTotalRuns: () => {
        totalRuns++;
      },
      stimulusPipeline: bootstrap.stimulusPipeline,
      workItems: bootstrap.runStore,
    });

    // Inbound queue: one worker runs events in order, so overlapping events
    // wait instead of being dropped; policy `queue` decisions are held here
    // and re-evaluated once a limit window rolls (gateway-inbound-queue.ts).
    const gwOpts = gatewayOptionsByAgent.get(self);
    const reportSchedule =
      bootstrap.registry === null
        ? undefined
        : makeScheduleReporter({
            runtime: self.runtime,
            registry: bootstrap.registry,
            channels: bootstrap.channelService,
            deliver: (await import("@reactive-agents/channels")).deliverScheduleResult,
            glog,
          });
    const queue = makeGatewayInboundQueue({
      onSettled: reportSchedule,
      run: runEvent,
      publish,
      glog,
      agentId: self.agentId ?? "unknown",
      getStopped: () => stopped,
      capacity: gwOpts?.queue?.capacity,
      overflow: gwOpts?.queue?.overflow,
      reevaluate: (event) =>
        self.runtime.runPromise(gw.processEvent(event as GatewayEvent)),
      windowStamp: async () => {
        const { state } = await self.runtime.runPromise(gw.status());
        return `${state.hourWindowStart.getTime()}:${state.dayWindowStart.getTime()}`;
      },
    });
    liveGateway.set(self, { queue, channels: bootstrap.channelService });
    const executeEvent = queue.submit;

    // ─── Gateway chat mode ────────────────────────────────────────
    const channelMode = gwOpts?.accessControl?.mode ?? "chat";
    const sessionTtlDays: number =
      gwOpts?.accessControl?.sessionTtlDays ?? 30;

    const chatManager = createChatManager({
      agentId: self.agentId ?? "gateway",
      gatewayOptions: gwOpts,
      runtime: self.runtime,
      executeEvent,
    });
    await lifecycle.onClose("chat-manager", () => chatManager.dispose());

    const tick = makeGatewayTick({
      runtime: self.runtime,
      agentId: self.agentId ?? "gateway",
      hasCustomHeartbeatInstruction:
        self._hasCustomHeartbeatInstruction ?? false,
      sessionTtlDays,
      gw,
      sched,
      glog,
      queue,
      chatManager,
      getStopped: () => stopped,
      incrementHeartbeats: () => ++heartbeatsFired,
      incrementCronChecks: () => ++cronChecks,
      getLastCompactionAt: () => lastCompactionAt,
      setLastCompactionAt: (v) => {
        lastCompactionAt = v;
      },
    });

    // Subscribe to channel messages from MCP servers for push-based messaging
    const unsubChannel = await subscribeChannelHandler({
      eb,
      gw,
      glog,
      channelMode,
      channelOutboundToolGuidance,
      queue,
      chatManager,
      runtime: self.runtime,
      agentId: self.agentId ?? "unknown",
      channelOwnedAdapterIds: channelOwnedAdapterIds(channelsCfg),
      getStopped: () => stopped,
      incrementChatTurns: () => {
        chatTurns++;
      },
    });

    await lifecycle.onClose("channel-subscription", unsubChannel);
    if (stopped) return;

    // Serve GatewayConfig.port/webhooks (+ webhook-capable channel adapters).
    // Verified events enter the bounded queue; stop() closes the server first.
    const ingress = await startRuntimeIngress({
      config: { port: gwOpts?.port, webhooks: gwOpts?.webhooks, channels: gwOpts?.ingress?.channels },
      adapters: self._channelsConfig?.adapters ?? [],
      queue,
      processEvent: (event) => self.runtime.runPromise(gw.processEvent(event)),
      glog,
    });
    if (ingress) await lifecycle.onClose("ingress", ingress.stop);
    if (stopped) return;

    const timer = setInterval(tick, gatewayIntervalMs);
    await lifecycle.onClose("heartbeat-timer", () => clearInterval(timer));

    // Run first tick — skip immediate execution when using default heartbeat
    // instruction (avoids confused first run with no context)
    const hasCustomInstruction = self._hasCustomHeartbeatInstruction;
    if (hasCustomInstruction) {
      await tick();
    }
  })();

  // If loopPromise rejects (gateway not configured), log it — the rejection
  // is already surfaced to callers via `bootstrap.error`/GatewaySummary, but
  // an unhandled-rejection here would otherwise crash the process silently.
  loopPromise.catch((err) => {
    console.error("[gateway] startup failed:", err);
  });

  return buildGatewayHandle({
    setStopped: (v) => {
      stopped = v;
    },
    closeResources: lifecycle.close,
    resolveStop: (s) => {
      resolveStop?.(s);
    },
    stopPromise,
    getCounters: () => ({
      heartbeatsFired,
      totalRuns,
      cronChecks,
      chatTurns,
    }),
  });
};
