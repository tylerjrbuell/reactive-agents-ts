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
import { emitResourceChanged } from "./resource-events.js";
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
  type TriggerOutcome,
  type TriggerRecord,
} from "./triggers-eval.js";
import { getTrigger, listTriggers, recordTriggerFiring } from "./triggers.js";

/** Default 12-hour missed-run grace window for Reflex schedules. */
export const DEFAULT_REFLEX_GRACE_MS = 12 * 60 * 60 * 1000;

export type TriggerFireFn = (
  autonomicId: string,
  prompt: string,
  meta: { readonly triggerId: string; readonly firingId: string; readonly stimulusId: string },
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
 * Supervises all enabled Cortex Reflexes: schedules, pollers, file watches,
 * outbound sockets, webhooks, and framework events.
 */
export class ReflexSupervisor {
  private readonly db: AutonomicsDb;
  private readonly opts: ReflexSupervisorOptions;
  private readonly scopedRegistry: ScopedScheduleRegistry;
  private readonly pipelineRuntime: ManagedRuntime.ManagedRuntime<
    BotRuntimeServices | RunStoreService,
    never
  >;
  private readonly httpPoller: HttpDeltaPoller;
  private readonly mcpPoller: McpToolDeltaPoller;
  private readonly breakers = new Map<string, AutomationCircuitBreaker>();
  private readonly watchers = new Map<string, LocalWatchIngress>();
  private readonly sockets = new Map<string, OutboundSocketIngress>();
  private readonly lastPolledAt = new Map<string, number>();
  private scheduleLoop: ManagedIntervalScheduler | null = null;
  private pollLoop: ManagedIntervalScheduler | null = null;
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
        void this.handleStimulus(s);
      },
    });
    this.mcpPoller = new McpToolDeltaPoller(db, {
      invokeTool: opts.invokeMcpTool,
      onStimulus: (s) => {
        void this.handleStimulus(s);
      },
    });
  }

  /** Direct access to the underlying `ScheduleRegistryService` (for diagnostics/tests). */
  get scheduleRegistry(): ScheduleRegistryService {
    return this.scopedRegistry.registry;
  }

  /** Callback suitable for passing to `triggersRouter` / `reflexesRouter` `ingressOpts.onStimulus`. */
  readonly onStimulus = (stimulus: Stimulus): void => {
    void this.handleStimulus(stimulus);
  };

  /** Start background schedule & poller loops and sync all enabled Reflexes. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.sync();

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
    const existingSchedules = await Effect.runPromise(this.scopedRegistry.registry.list());
    const existingMap = new Map(existingSchedules.map((s) => [s.id, s]));

    for (const s of existingSchedules) {
      const t = triggers.find((tr) => tr.id === s.id);
      if (!t || !t.enabled || t.kind !== "schedule") {
        await Effect.runPromise(this.scopedRegistry.registry.remove(s.id).pipe(Effect.ignore));
      }
    }

    for (const t of triggers) {
      if (!t.enabled || t.kind !== "schedule" || !t.config.cron) continue;
      const catchUp = {
        mode: t.config.catchUp?.mode ?? ("fire-once" as const),
        ...(t.config.catchUp?.maxFires !== undefined ? { maxFires: t.config.catchUp.maxFires } : {}),
      };
      const graceMs = t.config.catchUp?.graceMs ?? this.opts.defaultGraceMs ?? DEFAULT_REFLEX_GRACE_MS;
      const cur = existingMap.get(t.id);
      if (!cur) {
        await Effect.runPromise(
          this.scopedRegistry.registry
            .create({
              id: t.id,
              name: t.name,
              cron: t.config.cron,
              ...(t.config.timezone ? { timezone: t.config.timezone } : {}),
              instruction: t.promptTemplate || t.name,
              agentId: t.autonomicId,
              catchUp,
              graceMs,
              source: "api",
            })
            .pipe(Effect.ignore),
        );
      } else if (
        cur.cron !== t.config.cron ||
        cur.timezone !== t.config.timezone ||
        cur.graceMs !== graceMs ||
        JSON.stringify(cur.catchUp) !== JSON.stringify(catchUp)
      ) {
        await Effect.runPromise(
          this.scopedRegistry.registry
            .update(t.id, {
              cron: t.config.cron,
              ...(t.config.timezone ? { timezone: t.config.timezone } : {}),
              catchUp,
              graceMs,
            })
            .pipe(Effect.ignore),
        );
      }
    }

    // 2. Sync LocalWatchIngress instances
    for (const [id, watcher] of this.watchers) {
      if (!enabledIds.has(id)) {
        watcher.stop();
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
        this.watchers.set(t.id, w);
      }
    }

    // 3. Sync OutboundSocketIngress instances
    for (const [id, sock] of this.sockets) {
      if (!enabledIds.has(id)) {
        sock.stop();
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
        this.sockets.set(t.id, s);
      }
    }
  }

  /** Evaluate due schedule triggers up to `nowMs` (defaults to `Date.now()`). */
  async tickSchedules(nowMs: number = Date.now()): Promise<readonly HandleStimulusResult[]> {
    const fires = await Effect.runPromise(
      this.scopedRegistry.registry.collectDue(nowMs).pipe(Effect.catchAll(() => Effect.succeed([] as const))),
    );
    const results: HandleStimulusResult[] = [];
    for (const fire of fires) {
      const res = await this.handleStimulus({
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
    return results;
  }

  /** Poll due `mcp_poll` and `delta_poll` triggers whose `intervalSec` has elapsed. */
  async tickPollers(nowMs: number = Date.now()): Promise<void> {
    const triggers = await Effect.runPromise(listTriggers(this.db));
    for (const t of triggers) {
      if (!t.enabled) continue;
      if (t.kind !== "mcp_poll" && t.kind !== "delta_poll") continue;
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
    }
  }

  /** Dispatch a framework/Cortex event to all matching enabled `event` triggers. */
  async dispatchEvent(
    eventName: string,
    payload: Readonly<Record<string, unknown>> = {},
    nowMs: number = Date.now(),
  ): Promise<readonly HandleStimulusResult[]> {
    const triggers = await Effect.runPromise(listTriggers(this.db));
    const results: HandleStimulusResult[] = [];
    for (const t of triggers) {
      if (!t.enabled || t.kind !== "event") continue;
      const pattern = t.config.eventName?.trim() ?? "";
      if (!pattern || !matchEventName(pattern, eventName)) continue;
      results.push(
        await this.handleStimulus({
          id: mintStimulusId("evt"),
          triggerId: t.id,
          autonomicId: t.autonomicId,
          transport: "event",
          eventName,
          payload,
          receivedAt: nowMs,
          tokensUsed: 0,
        }),
      );
    }
    return results;
  }

  /** Evaluate an incoming `Stimulus` through matchers, circuit breaker, and `StimulusPipeline`, waking the Autonomic if fired. */
  async handleStimulus(stimulus: Stimulus): Promise<HandleStimulusResult> {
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

    const cleanPayload = scrubStimulusOutput(stimulus.payload);
    const promptEval = renderTriggerPromptTemplate(trigger.promptTemplate, {
      eventName: stimulus.eventName,
      payload: cleanPayload,
      trigger: { id: trigger.id, name: trigger.name, kind: trigger.kind, autonomicId: trigger.autonomicId },
      nowIso: new Date(stimulus.receivedAt).toISOString(),
    });
    const dedupeKey = trigger.flowControl.dedupeKeyTemplate?.trim()
      ? renderTriggerPromptTemplate(trigger.flowControl.dedupeKeyTemplate.trim(), {
          eventName: stimulus.eventName,
          payload: cleanPayload,
          trigger: { id: trigger.id, name: trigger.name, kind: trigger.kind, autonomicId: trigger.autonomicId },
          nowIso: new Date(stimulus.receivedAt).toISOString(),
        }).rendered
      : null;

    const record = async (
      outcome: TriggerOutcome,
      reason: string,
      runId: string | null = null,
    ): Promise<HandleStimulusResult> => {
      const firing = await Effect.runPromise(
        recordTriggerFiring(this.db, {
          triggerId: trigger.id,
          autonomicId: trigger.autonomicId,
          outcome,
          reason: scrubStimulusOutput(reason),
          eventName: stimulus.eventName,
          ...(dedupeKey ? { dedupeKey } : {}),
          renderedPrompt: scrubStimulusOutput(promptEval.rendered),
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

    const matcherRes = evaluateMatchers(trigger.matchers, cleanPayload);
    if (!matcherRes.matched) {
      return record(
        "suppressed",
        `Matcher failed (${trigger.matchers.logic.toUpperCase()}): ${matcherRes.failedConditions.join("; ")}`,
      );
    }

    const breaker = await this.getOrCreateBreaker(trigger);
    if (breaker) {
      const check = await Effect.runPromise(breaker.checkAllowed(stimulus.receivedAt));
      if (!check.allowed) {
        return record(
          check.tripReason === "hourly-rate-cap" || check.tripReason === "daily-rate-cap"
            ? "rate_limited"
            : "suppressed",
          check.detail ?? `Circuit breaker open (${check.tripReason ?? "tripped"}).`,
        );
      }
    }

    const rule = triggerToStimulusRuleConfig(trigger, dedupeKey);
    const rawId = resolveDotPath(cleanPayload, "id");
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
          payload: cleanPayload,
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
      return record(triggerOutcome, reason);
    }

    const prompt = promptEval.rendered.trim() || trigger.name;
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

    const fireRes = await this.opts.fireTrigger(trigger.autonomicId, prompt, {
      triggerId: trigger.id,
      firingId: firing.id,
      stimulusId: stimulus.id,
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
      return { firingId: firing.id, outcome: "matched", fired: true, reason: fireRes.error, runId: null };
    }

    if (breaker) {
      await Effect.runPromise(breaker.recordSuccess(0, stimulus.receivedAt));
    }
    try {
      this.db
        .prepare("UPDATE cortex_trigger_firings SET run_id = ? WHERE firing_id = ?")
        .run(fireRes.runId, firing.id);
    } catch { /* ignore */ }
    emitResourceChanged("autonomics", "update", trigger.autonomicId);

    return {
      firingId: firing.id,
      outcome: "matched",
      fired: true,
      reason,
      runId: fireRes.runId,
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

  /** Stop all background schedulers, watchers, sockets, and close persistent stores. */
  async stop(): Promise<void> {
    this.started = false;
    this.scheduleLoop?.stop();
    this.scheduleLoop = null;
    this.pollLoop?.stop();
    this.pollLoop = null;
    for (const w of this.watchers.values()) w.stop();
    this.watchers.clear();
    for (const s of this.sockets.values()) s.stop();
    this.sockets.clear();
    await this.scopedRegistry.close();
    await this.pipelineRuntime.dispose();
  }
}
