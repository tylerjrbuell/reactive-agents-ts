/**
 * reflex-supervisor.ts — Live background runner & dispatcher for Cortex Reflexes.
 *
 * Bridges all Stimulus transports (`schedule`, `webhook`, `mcp_poll`, `delta_poll`,
 * `socket`, `local_watch`, `event`) through a single persistent `StimulusPipeline`
 * (backed by SQLite `RunStoreLive` + `ScheduleRegistry` + `AutomationCircuitBreaker`)
 * and wakes the target Autonomic via `fireTrigger`.
 */
import { Effect, Layer, ManagedRuntime } from "effect";
import {
  makeAutomationCircuitBreaker,
  type AutomationCircuitBreaker,
  type ScheduleRegistryService,
} from "@reactive-agents/gateway";
import {
  RunStoreLive,
  StimulusPipelineService,
  createBotRuntimeLayer,
  createStimulusEnvelope,
  type BotRuntimeServices,
  type RunStoreService,
} from "@reactive-agents/runtime";
import { cortexLog, formatErrorDetails } from "../cortex-log.js";
import type { AutonomicsDb } from "./autonomics.js";
import {
  triggerToStimulusRuleConfig,
} from "./cortex-bot-runtime.js";
import {
  ManagedIntervalScheduler,
  createScopedScheduleRegistry,
  type ScopedScheduleRegistry,
} from "./cortex-scheduler.js";
import {
  addResourceChangeListener,
  emitResourceChanged,
} from "./resource-events.js";
import {
  CorrelationWindowStore,
  buildDerivedEvent,
  matchWildcardEvent,
} from "./stimulus/combinators.js";
import { computeConditionMetricValue } from "./stimulus/condition-metrics.js";
import { syncScheduleRegistry } from "./stimulus/schedule-sync.js";
import { HttpDeltaPoller } from "./stimulus/http-delta-poller.js";
import { LocalWatchIngress } from "./stimulus/local-watch-ingress.js";
import { McpToolDeltaPoller, type McpToolInvoker } from "./stimulus/mcp-tool-delta-poller.js";
import { OutboundSocketIngress } from "./stimulus/outbound-socket-ingress.js";
import {
  mintStimulusId,
  scrubStimulusOutput,
  type FetchFn,
  type SecretResolver,
  type Stimulus,
} from "./stimulus/types.js";
import {
  evaluateMatchers,
  matchEventName,
  renderTriggerPromptTemplate,
  resolveDotPath,
  type ReflexDeliveryConfig,
  type ReflexModelOverride,
  type ReflexRunContext,
  type TriggerOutcome,
  type TriggerRecord,
} from "./triggers-eval.js";
import { getTrigger, listTriggers, recordTriggerFiring } from "./triggers.js";

/** Default 12-hour missed-run grace window for Reflex schedules. */
export const DEFAULT_REFLEX_GRACE_MS = 12 * 60 * 60 * 1000;

/** Maximum recursive DAG fan-out depth for `config.emit` derived events. */
const MAX_FANOUT_DEPTH = 4;

export interface TriggerFireMeta {
  readonly triggerId: string;
  readonly firingId: string;
  readonly stimulusId: string;
  readonly runContext?: ReflexRunContext;
  readonly modelOverride?: ReflexModelOverride | null;
  readonly delivery?: ReflexDeliveryConfig;
}

export type TriggerFireFn = (
  autonomicId: string,
  prompt: string,
  meta: TriggerFireMeta,
) => Promise<{ readonly runId: string; readonly agentId: string } | { readonly error: string }>;

export interface ReflexSupervisorOptions {
  /** SQLite path for durable `ScheduleRegistry` (defaults to `":memory:"`). */
  readonly scheduleDbPath?: string;
  /** SQLite path for persistent `RunStoreLive` (defaults to `":memory:"`). */
  readonly runStorePath?: string;
  /** Callback invoked when a stimulus clears all gates and should wake an Autonomic. */
  readonly fireTrigger: TriggerFireFn;
  /** Optional schedule tick interval in ms (defaults to 60_000). */
  readonly scheduleTickMs?: number;
  /** Optional poller tick interval in ms (defaults to 15_000). */
  readonly pollTickMs?: number;
  /** Optional default grace window in ms (defaults to 12 hours). */
  readonly defaultGraceMs?: number;
  /** Optional overrides for ingress transports (testing / env). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly secretResolver?: SecretResolver;
  readonly fetchFn?: FetchFn;
  readonly invokeMcpTool?: McpToolInvoker;
}

export interface HandleStimulusResult {
  readonly firingId: string;
  readonly outcome: TriggerOutcome;
  readonly fired: boolean;
  readonly reason: string;
  readonly runId: string | null;
  readonly emittedEventName?: string;
}

export interface DispatchStimulusOptions {
  readonly depth?: number;
  readonly visitedTriggerIds?: ReadonlySet<string>;
}

function mapPipelineOutcome(outcome: string): TriggerOutcome {
  switch (outcome) {
    case "fired":
      return "matched";
    case "deduped":
      return "deduped";
    case "edge_suppressed":
      return "cooldown";
    case "quiet_hours_deferred":
      return "quiet_hours";
    default:
      return "suppressed";
  }
}

/**
 * Supervises all enabled Cortex Reflexes: schedules (cron + interval), pollers,
 * file watches, outbound sockets, webhooks, metric conditions, and framework events,
 * with composable filter, correlation, 0-token gate, and DAG fan-out primitives.
 */
export class ReflexRuntimeSupervisor {
  private readonly db: AutonomicsDb;
  private readonly opts: ReflexSupervisorOptions;
  private readonly scopedRegistry: ScopedScheduleRegistry;
  private readonly pipelineRuntime: ManagedRuntime.ManagedRuntime<
    BotRuntimeServices | RunStoreService,
    never
  >;
  private readonly httpPoller: HttpDeltaPoller;
  private readonly mcpPoller: McpToolDeltaPoller;
  private readonly correlationStore = new CorrelationWindowStore();
  private readonly breakers = new Map<string, AutomationCircuitBreaker>();
  private readonly watchers = new Map<string, { readonly ingress: LocalWatchIngress; readonly fingerprint: string }>();
  private readonly sockets = new Map<string, { readonly ingress: OutboundSocketIngress; readonly fingerprint: string }>();
  private readonly lastPolledAt = new Map<string, number>();
  private readonly lastIntervalFiredAt = new Map<string, number>();
  private scheduleLoop: ManagedIntervalScheduler | null = null;
  private pollLoop: ManagedIntervalScheduler | null = null;
  private unsubscribeResourceListener: (() => void) | null = null;
  private started = false;

  constructor(db: AutonomicsDb, opts: ReflexSupervisorOptions) {
    this.db = db;
    this.opts = opts;
    this.scopedRegistry = createScopedScheduleRegistry({
      ...(opts.scheduleDbPath !== undefined ? { path: opts.scheduleDbPath } : {}),
      graceMs: opts.defaultGraceMs ?? DEFAULT_REFLEX_GRACE_MS,
    });
    const runStoreLayer = RunStoreLive(opts.runStorePath ?? ":memory:");
    const botLayer = createBotRuntimeLayer().pipe(Layer.provideMerge(runStoreLayer));
    this.pipelineRuntime = ManagedRuntime.make(botLayer);

    this.httpPoller = new HttpDeltaPoller(db, {
      fetchFn: opts.fetchFn,
      secretResolver: opts.secretResolver,
      env: opts.env,
      onStimulus: (s) => {
        void this.dispatchStimulus(s);
      },
    });
    this.mcpPoller = new McpToolDeltaPoller(db, {
      invokeTool: opts.invokeMcpTool,
      onStimulus: (s) => {
        void this.dispatchStimulus(s);
      },
    });
  }

  /** Direct access to the underlying `ScheduleRegistryService` (for diagnostics/tests). */
  get scheduleRegistry(): ScheduleRegistryService {
    return this.scopedRegistry.registry;
  }

  /** Callback suitable for passing to `triggersRouter` / `reflexesRouter` `ingressOpts.onStimulus`. */
  readonly onStimulus = (stimulus: Stimulus): void => {
    void this.dispatchStimulus(stimulus);
  };

  /** Start background schedule & poller loops, subscribe to trigger mutations, and sync all enabled Reflexes. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.sync();

    this.unsubscribeResourceListener = addResourceChangeListener((resource, action) => {
      if (
        resource === "autonomics" &&
        (action === "trigger-create" ||
          action === "trigger-update" ||
          action === "trigger-toggle" ||
          action === "trigger-delete")
      ) {
        void this.sync();
      }
    });

    this.scheduleLoop = new ManagedIntervalScheduler({
      name: "reflex-schedule-tick",
      initialDelayMs: this.opts.scheduleTickMs ?? 60_000,
      intervalMs: this.opts.scheduleTickMs ?? 60_000,
      onTick: () => this.tickSchedules().then(() => undefined),
      onError: (err) => {
        cortexLog("warn", "reflex", "Schedule tick failed", formatErrorDetails(err));
      },
    });
    this.scheduleLoop.start();

    this.pollLoop = new ManagedIntervalScheduler({
      name: "reflex-poll-tick",
      initialDelayMs: this.opts.pollTickMs ?? 15_000,
      intervalMs: this.opts.pollTickMs ?? 15_000,
      onTick: () => this.tickPollers(),
      onError: (err) => {
        cortexLog("warn", "reflex", "Poll tick failed", formatErrorDetails(err));
      },
    });
    this.pollLoop.start();
  }

  /** Re-sync schedules, watchers, and sockets from `cortex_triggers`. */
  async sync(): Promise<void> {
    const triggers = await Effect.runPromise(listTriggers(this.db));
    const enabledIds = new Set(triggers.filter((t) => t.enabled).map((t) => t.id));

    // 1. Sync schedule triggers into persistent ScheduleRegistry
    await syncScheduleRegistry(
      this.scopedRegistry.registry,
      triggers,
      this.opts.defaultGraceMs ?? DEFAULT_REFLEX_GRACE_MS,
    );

    // 2. Sync LocalWatchIngress instances (hot-reloading when config changes)
    for (const [id, entry] of this.watchers) {
      const tr = triggers.find((t) => t.id === id);
      const nextFp = tr?.enabled && tr.kind === "local_watch" && tr.config.localWatch
        ? JSON.stringify(tr.config.localWatch)
        : null;
      if (!nextFp || nextFp !== entry.fingerprint) {
        entry.ingress.stop();
        this.watchers.delete(id);
      }
    }
    for (const t of triggers) {
      if (t.enabled && t.kind === "local_watch" && t.config.localWatch && !this.watchers.has(t.id)) {
        const w = new LocalWatchIngress({
          triggerId: t.id,
          autonomicId: t.autonomicId,
          config: t.config.localWatch,
          onStimulus: this.onStimulus,
        });
        w.start();
        this.watchers.set(t.id, { ingress: w, fingerprint: JSON.stringify(t.config.localWatch) });
      }
    }

    // 3. Sync OutboundSocketIngress instances (hot-reloading when config changes)
    for (const [id, entry] of this.sockets) {
      const tr = triggers.find((t) => t.id === id);
      const nextFp = tr?.enabled && tr.kind === "socket" && tr.config.socket
        ? JSON.stringify(tr.config.socket)
        : null;
      if (!nextFp || nextFp !== entry.fingerprint) {
        entry.ingress.stop();
        this.sockets.delete(id);
      }
    }
    for (const t of triggers) {
      if (t.enabled && t.kind === "socket" && t.config.socket && !this.sockets.has(t.id)) {
        const s = new OutboundSocketIngress({
          triggerId: t.id,
          autonomicId: t.autonomicId,
          config: t.config.socket,
          onStimulus: this.onStimulus,
          secretResolver: this.opts.secretResolver,
          env: this.opts.env,
          fetchFn: this.opts.fetchFn,
        });
        void s.start();
        this.sockets.set(t.id, { ingress: s, fingerprint: JSON.stringify(t.config.socket) });
      }
    }

    // 4. Prune state for deleted/disabled triggers
    for (const id of [...this.lastIntervalFiredAt.keys()]) {
      if (!enabledIds.has(id)) {
        this.lastIntervalFiredAt.delete(id);
        this.correlationStore.clear(id);
      }
    }
  }

  /** Evaluate due schedule triggers (both cron and `intervalSeconds`) up to `nowMs`. */
  async tickSchedules(nowMs: number = Date.now()): Promise<readonly HandleStimulusResult[]> {
    const fires = await Effect.runPromise(
      this.scopedRegistry.registry.collectDue(nowMs).pipe(Effect.catchAll(() => Effect.succeed([] as const))),
    );
    const results: HandleStimulusResult[] = [];
    for (const fire of fires) {
      const res = await this.dispatchStimulus({
        id: mintStimulusId("sched"),
        triggerId: fire.scheduleId,
        autonomicId: fire.schedule.agentId ?? "",
        transport: "schedule",
        eventName: fire.trigger === "catch-up" ? "schedule.catch_up" : "schedule.tick",
        payload: {
          scheduleId: fire.scheduleId,
          fireId: fire.fireId,
          scheduledFor: fire.scheduledFor,
          firedAt: fire.firedAt,
          trigger: fire.trigger,
        },
        receivedAt: fire.firedAt,
        tokensUsed: 0,
      });
      results.push(res);
      await Effect.runPromise(
        this.scopedRegistry.registry
          .completeRun(fire.scheduleId, fire.fireId, {
            ...(res.runId ? { runId: res.runId } : {}),
            status: res.fired ? (res.runId ? "succeeded" : "failed") : "skipped",
          })
          .pipe(Effect.ignore),
      );
    }

    // Also tick intervalSeconds-based schedule triggers (those without a cron expression)
    const triggers = await Effect.runPromise(listTriggers(this.db));
    for (const t of triggers) {
      if (!t.enabled || t.kind !== "schedule" || t.config.cron) continue;
      const intervalSec = t.config.intervalSeconds;
      if (typeof intervalSec !== "number" || !Number.isFinite(intervalSec) || intervalSec <= 0) continue;
      const intervalMs = Math.max(1, intervalSec) * 1_000;
      const prev = this.lastIntervalFiredAt.get(t.id) ?? t.lastFiredAt ?? 0;
      if (prev > 0 && nowMs - prev < intervalMs) continue;
      this.lastIntervalFiredAt.set(t.id, nowMs);
      results.push(
        await this.dispatchStimulus({
          id: mintStimulusId("sched-int"),
          triggerId: t.id,
          autonomicId: t.autonomicId,
          transport: "schedule",
          eventName: "schedule.interval",
          payload: {
            scheduleId: t.id,
            intervalSeconds: intervalSec,
            firedAt: nowMs,
          },
          receivedAt: nowMs,
          tokensUsed: 0,
        }),
      );
    }

    return results;
  }

  /** Poll due `mcp_poll`, `delta_poll`, and `condition` (metric) triggers whose interval has elapsed. */
  async tickPollers(nowMs: number = Date.now()): Promise<void> {
    const triggers = await Effect.runPromise(listTriggers(this.db));
    for (const t of triggers) {
      if (!t.enabled) continue;
      if (t.kind === "mcp_poll" || t.kind === "delta_poll") {
        const intervalMs =
          Math.max(
            5,
            t.kind === "mcp_poll" ? (t.config.mcpPoll?.intervalSec ?? 60) : (t.config.deltaPoll?.intervalSec ?? 60),
          ) * 1_000;
        const prev = this.lastPolledAt.get(t.id) ?? 0;
        if (nowMs - prev < intervalMs) continue;
        this.lastPolledAt.set(t.id, nowMs);
        if (t.kind === "mcp_poll") {
          await Effect.runPromise(this.mcpPoller.pollOnce(t).pipe(Effect.ignore));
        } else {
          await Effect.runPromise(this.httpPoller.pollOnce(t).pipe(Effect.ignore));
        }
      } else if (t.kind === "condition") {
        await this.evaluateConditionTrigger(t, nowMs);
      }
    }
  }

  /** Evaluate all enabled `condition` (metric) triggers deterministically against SQLite state. */
  async tickConditions(nowMs: number = Date.now()): Promise<readonly HandleStimulusResult[]> {
    const triggers = await Effect.runPromise(listTriggers(this.db));
    const results: HandleStimulusResult[] = [];
    for (const t of triggers) {
      if (!t.enabled || t.kind !== "condition") continue;
      const res = await this.evaluateConditionTrigger(t, nowMs);
      if (res) results.push(res);
    }
    return results;
  }

  private async evaluateConditionTrigger(
    trigger: TriggerRecord,
    nowMs: number,
  ): Promise<HandleStimulusResult | null> {
    const metric = trigger.config.conditionMetric;
    const threshold = trigger.config.conditionThreshold;
    if (!metric || threshold === undefined || !Number.isFinite(threshold)) return null;
    const windowMinutes = trigger.config.conditionWindowMinutes ?? 60;
    const value = computeConditionMetricValue(this.db, trigger.autonomicId, metric, windowMinutes, nowMs);
    if (value < threshold) return null;
    return this.dispatchStimulus({
      id: mintStimulusId("metric"),
      triggerId: trigger.id,
      autonomicId: trigger.autonomicId,
      transport: "condition",
      eventName: `metric.${metric}`,
      payload: { metric, value, threshold, windowMinutes, autonomicId: trigger.autonomicId },
      receivedAt: nowMs,
      tokensUsed: 0,
    });
  }

  /** Dispatch a framework/Cortex/derived event to all matching enabled `event` triggers (including correlated triggers). */
  async dispatchEvent(
    eventName: string,
    payload: Readonly<Record<string, unknown>> = {},
    nowMs: number = Date.now(),
    dispatchOpts: DispatchStimulusOptions = {},
  ): Promise<readonly HandleStimulusResult[]> {
    const triggers = await Effect.runPromise(listTriggers(this.db));
    const results: HandleStimulusResult[] = [];
    for (const t of triggers) {
      if (!t.enabled || t.kind !== "event") continue;
      if (dispatchOpts.visitedTriggerIds?.has(t.id)) continue;
      const pattern = t.config.eventName?.trim() ?? "";
      const correlatePatterns = t.config.correlate?.events ?? [];
      const matchesDirect = pattern.length > 0 && matchEventName(pattern, eventName);
      const matchesCorrelate = correlatePatterns.some((p) => matchWildcardEvent(p, eventName));
      if (!matchesDirect && !matchesCorrelate) continue;
      results.push(
        await this.dispatchStimulus(
          {
            id: mintStimulusId("evt"),
            triggerId: t.id,
            autonomicId: t.autonomicId,
            transport: "event",
            eventName,
            payload,
            receivedAt: nowMs,
            tokensUsed: 0,
          },
          dispatchOpts,
        ),
      );
    }
    return results;
  }

  /** Alias for {@link dispatchStimulus} preserved for backwards compatibility. */
  async handleStimulus(
    stimulus: Stimulus,
    dispatchOpts: DispatchStimulusOptions = {},
  ): Promise<HandleStimulusResult> {
    return this.dispatchStimulus(stimulus, dispatchOpts);
  }

  /**
   * Unified `dispatchStimulus(stimulus)` pipeline:
   * Evaluates 0-token matchers, windowed correlation/join, circuit breaker, and
   * `StimulusPipeline` (dedupe/cooldown/debounce/quietHours/precheckCommand);
   * records `cortex_trigger_firings`, fans out derived events if `config.emit`
   * is configured, and wakes the target Autonomic per `runContext` /
   * `modelOverride` / `delivery` with `run_id`.
   */
  async dispatchStimulus(
    stimulus: Stimulus,
    dispatchOpts: DispatchStimulusOptions = {},
  ): Promise<HandleStimulusResult> {
    const trigger: TriggerRecord | null = await Effect.runPromise(getTrigger(this.db, stimulus.triggerId));
    if (!trigger) {
      return {
        firingId: "",
        outcome: "suppressed",
        fired: false,
        reason: `Trigger "${stimulus.triggerId}" not found.`,
        runId: null,
      };
    }

    const basePayload = scrubStimulusOutput(stimulus.payload);
    let effectivePayload: Record<string, unknown> = { ...basePayload };

    const renderWithPayload = (template: string, payloadObj: Record<string, unknown>) =>
      renderTriggerPromptTemplate(template, {
        eventName: stimulus.eventName,
        payload: payloadObj,
        trigger: { id: trigger.id, name: trigger.name, kind: trigger.kind, autonomicId: trigger.autonomicId },
        nowIso: new Date(stimulus.receivedAt).toISOString(),
      });

    const record = async (
      outcome: TriggerOutcome,
      reason: string,
      runId: string | null = null,
      dedupeKey: string | null = null,
      renderedPrompt = "",
    ): Promise<HandleStimulusResult> => {
      if (stimulus.existingFiringId && outcome === "matched") {
        emitResourceChanged("autonomics", "update", trigger.autonomicId);
        return { firingId: stimulus.existingFiringId, outcome, fired: true, reason, runId };
      }
      const firing = await Effect.runPromise(
        recordTriggerFiring(this.db, {
          triggerId: trigger.id,
          autonomicId: trigger.autonomicId,
          outcome,
          reason: scrubStimulusOutput(reason),
          eventName: stimulus.eventName,
          ...(dedupeKey ? { dedupeKey } : {}),
          renderedPrompt: scrubStimulusOutput(renderedPrompt),
          ...(runId ? { runId } : {}),
          simulated: false,
          createdAt: stimulus.receivedAt,
        }),
      );
      emitResourceChanged("autonomics", "update", trigger.autonomicId);
      return { firingId: firing.id, outcome, fired: outcome === "matched", reason, runId };
    };

    if (!trigger.enabled) {
      return record("disabled", "Trigger is paused (enabled: false).");
    }

    const matcherRes = evaluateMatchers(trigger.matchers, effectivePayload);
    if (!matcherRes.matched) {
      return record(
        "suppressed",
        `Matcher failed (${trigger.matchers.logic.toUpperCase()}): ${matcherRes.failedConditions.join("; ")}`,
      );
    }

    // Composable windowed correlation / join (`config.correlate`)
    if (trigger.config.correlate && trigger.config.correlate.events.length >= 2) {
      const joinKeyRaw = trigger.config.correlate.joinKeyPath?.trim()
        ? resolveDotPath(effectivePayload, trigger.config.correlate.joinKeyPath.trim())
        : undefined;
      const joinKey =
        joinKeyRaw !== undefined && joinKeyRaw !== null && String(joinKeyRaw).trim() !== ""
          ? String(joinKeyRaw).trim()
          : trigger.autonomicId;
      const corr = this.correlationStore.evaluate({
        triggerId: trigger.id,
        config: trigger.config.correlate,
        eventName: stimulus.eventName,
        payload: effectivePayload,
        joinKey,
        nowMs: stimulus.receivedAt,
      });
      if (!corr.matched) {
        return record("suppressed", corr.reason);
      }
      effectivePayload = {
        ...effectivePayload,
        correlated: {
          joinKey: corr.joinKey,
          events: corr.joinedEvents ?? [],
          payloads: corr.joinedPayloads ?? {},
        },
      };
    }

    const promptEval = renderWithPayload(trigger.promptTemplate, effectivePayload);
    const dedupeKey = trigger.flowControl.dedupeKeyTemplate?.trim()
      ? renderWithPayload(trigger.flowControl.dedupeKeyTemplate.trim(), effectivePayload).rendered
      : null;

    const breaker = await this.getOrCreateBreaker(trigger);
    if (breaker) {
      const check = await Effect.runPromise(breaker.checkAllowed(stimulus.receivedAt));
      if (!check.allowed) {
        return record(
          check.tripReason === "hourly-rate-cap" || check.tripReason === "daily-rate-cap"
            ? "rate_limited"
            : "suppressed",
          check.detail ?? `Circuit breaker open (${check.tripReason ?? "tripped"}).`,
          null,
          dedupeKey,
          promptEval.rendered,
        );
      }
    }

    const rule = triggerToStimulusRuleConfig(trigger, dedupeKey);
    const rawId = resolveDotPath(effectivePayload, "id");
    const entityKey =
      stimulus.itemId ??
      (typeof rawId === "string" && rawId.trim() !== "" ? rawId.trim() : trigger.autonomicId);

    const evalRes = await this.pipelineRuntime.runPromise(
      Effect.gen(function* () {
        const pipeline = yield* StimulusPipelineService;
        const env = yield* createStimulusEnvelope({
          vouched: {
            ruleId: trigger.id,
            source: `cortex:${trigger.kind}:${stimulus.eventName}`,
            entityKey,
            wakeupId: stimulus.id,
            timestamp: stimulus.receivedAt,
            trusted: false,
          },
          payload: effectivePayload,
        });
        return yield* pipeline.evaluate(env, rule);
      }).pipe(
        Effect.catchAll((err) =>
          Effect.succeed({
            outcome: "precheck_skipped" as const,
            fired: false,
            evaluation: {
              evaluationId: `err-${stimulus.id}`,
              ruleId: trigger.id,
              entityKey,
              stateHash: "error",
              outcome: "precheck_skipped" as const,
              reason: `StimulusPipeline error: ${String(err)}`,
              timestamp: stimulus.receivedAt,
            },
          }),
        ),
      ),
    );

    const triggerOutcome = mapPipelineOutcome(evalRes.outcome);
    const reason = evalRes.evaluation.reason ?? `StimulusPipeline outcome: ${evalRes.outcome}`;
    if (!evalRes.fired) {
      return record(triggerOutcome, reason, null, dedupeKey, promptEval.rendered);
    }

    const prompt = promptEval.rendered.trim() || trigger.name;
    let firingId = stimulus.existingFiringId ?? "";
    if (!firingId) {
      const firing = await Effect.runPromise(
        recordTriggerFiring(this.db, {
          triggerId: trigger.id,
          autonomicId: trigger.autonomicId,
          outcome: "matched",
          reason: scrubStimulusOutput(reason),
          eventName: stimulus.eventName,
          ...(dedupeKey ? { dedupeKey } : {}),
          renderedPrompt: scrubStimulusOutput(prompt),
          simulated: false,
          createdAt: stimulus.receivedAt,
        }),
      );
      firingId = firing.id;
    }

    // Composable transform / fan-out (`config.emit`) with cycle & depth guard
    let emittedEventName: string | undefined;
    if (trigger.config.emit && trigger.config.emit.eventName.trim()) {
      const depth = dispatchOpts.depth ?? 0;
      if (depth < MAX_FANOUT_DEPTH) {
        const derived = buildDerivedEvent({
          emit: trigger.config.emit,
          sourceTriggerId: trigger.id,
          sourceEventName: stimulus.eventName,
          payload: effectivePayload,
          renderTemplate: (tpl) => renderWithPayload(tpl, effectivePayload).rendered,
        });
        emittedEventName = derived.eventName;
        const nextVisited = new Set(dispatchOpts.visitedTriggerIds ?? []);
        nextVisited.add(trigger.id);
        await this.dispatchEvent(derived.eventName, derived.payload, stimulus.receivedAt, {
          depth: depth + 1,
          visitedTriggerIds: nextVisited,
        });
      }
      if (trigger.config.emit.stopAfterEmit) {
        emitResourceChanged("autonomics", "update", trigger.autonomicId);
        return {
          firingId,
          outcome: "matched",
          fired: true,
          reason: `${reason} (fanned out "${emittedEventName ?? trigger.config.emit.eventName}"; stopAfterEmit=true)`,
          runId: null,
          ...(emittedEventName ? { emittedEventName } : {}),
        };
      }
    }

    const fireRes = await this.opts.fireTrigger(trigger.autonomicId, prompt, {
      triggerId: trigger.id,
      firingId,
      stimulusId: stimulus.id,
      ...(trigger.config.runContext ? { runContext: trigger.config.runContext } : {}),
      ...(trigger.config.modelOverride !== undefined ? { modelOverride: trigger.config.modelOverride } : {}),
      ...(trigger.config.delivery ? { delivery: trigger.config.delivery } : {}),
    });

    if ("error" in fireRes) {
      if (breaker) {
        await Effect.runPromise(breaker.recordFailure(0, stimulus.receivedAt));
      }
      cortexLog("warn", "reflex", `Reflex "${trigger.name}" failed to wake Autonomic`, {
        triggerId: trigger.id,
        autonomicId: trigger.autonomicId,
        error: fireRes.error,
      });
      return {
        firingId,
        outcome: "matched",
        fired: true,
        reason: fireRes.error,
        runId: null,
        ...(emittedEventName ? { emittedEventName } : {}),
      };
    }

    if (breaker) {
      await Effect.runPromise(breaker.recordSuccess(0, stimulus.receivedAt));
    }
    try {
      this.db
        .prepare("UPDATE cortex_trigger_firings SET run_id = ? WHERE firing_id = ?")
        .run(fireRes.runId, firingId);
    } catch { /* ignore */ }
    emitResourceChanged("autonomics", "update", trigger.autonomicId);

    return {
      firingId,
      outcome: "matched",
      fired: true,
      reason,
      runId: fireRes.runId,
      ...(emittedEventName ? { emittedEventName } : {}),
    };
  }

  private async getOrCreateBreaker(trigger: TriggerRecord): Promise<AutomationCircuitBreaker | null> {
    const maxFailures = trigger.flowControl.maxConsecutiveFailures;
    const maxRunsPerHour = trigger.flowControl.rateLimitPerHour;
    if (maxFailures === undefined && maxRunsPerHour === undefined) return null;
    const existing = this.breakers.get(trigger.id);
    if (existing) return existing;
    const created = await Effect.runPromise(
      makeAutomationCircuitBreaker({
        maxConsecutiveFailures: maxFailures ?? 5,
        ...(maxRunsPerHour !== undefined ? { maxRunsPerHour } : {}),
      }),
    );
    this.breakers.set(trigger.id, created);
    return created;
  }

  /** Stop all background schedulers, watchers, sockets, listeners, and close persistent stores. */
  async stop(): Promise<void> {
    this.started = false;
    this.unsubscribeResourceListener?.();
    this.unsubscribeResourceListener = null;
    this.scheduleLoop?.stop();
    this.scheduleLoop = null;
    this.pollLoop?.stop();
    this.pollLoop = null;
    for (const w of this.watchers.values()) w.ingress.stop();
    this.watchers.clear();
    for (const s of this.sockets.values()) s.ingress.stop();
    this.sockets.clear();
    this.correlationStore.clear();
    this.lastPolledAt.clear();
    this.lastIntervalFiredAt.clear();
    await this.scopedRegistry.close();
    await this.pipelineRuntime.dispose();
  }
}

/** Backwards-compatible alias for {@link ReflexRuntimeSupervisor}. */
export { ReflexRuntimeSupervisor as ReflexSupervisor };
