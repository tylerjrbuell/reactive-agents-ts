/**
 * cortex-bot-runtime.ts — Cortex bridge to the unified Bot Runtime Layer (Item 217).
 *
 * Uses `@reactive-agents/runtime`'s `createBotRuntimeLayer` so Cortex trigger
 * evaluation runs through the shared `StimulusPipelineService` backed by a
 * `RunStoreService` instead of re-implementing ad-hoc gate logic.
 */
import { Effect, Layer } from "effect";
import { evaluateCommandPrecheck } from "@reactive-agents/gateway";
import {
  RunStoreLive,
  StimulusPipelineService,
  createBotRuntimeLayer,
  createStimulusEnvelope,
  type BotRuntimeLayerOptions,
  type StimulusEvaluationResult,
  type StimulusOutcome,
  type StimulusRuleConfig,
} from "@reactive-agents/runtime";
import {
  renderTriggerPromptTemplate,
  resolveDotPath,
  type TriggerOutcome,
  type TriggerRecord,
} from "./triggers-eval.js";

/** Input accepted by {@link evaluateTriggerThroughPipeline}. */
export interface EvaluateTriggerWithPipelineInput {
  /** Saved or draft trigger rule definition. */
  readonly trigger: Pick<
    TriggerRecord,
    "id" | "autonomicId" | "name" | "kind" | "enabled" | "config" | "flowControl" | "promptTemplate"
  >;
  /** Event name delivered to the trigger (e.g. `"github.pr.opened"`, `"schedule.tick"`). */
  readonly eventName: string;
  /** Event payload object (treated as untrusted data inside the fenced envelope). */
  readonly payload?: Readonly<Record<string, unknown>>;
  /** Optional explicit timestamp in ms (defaults to `Date.now()`). */
  readonly timestamp?: number;
  /** Optional wakeup id for idempotency tracking. */
  readonly wakeupId?: string;
  /** Optional SQLite RunStore path (defaults to `":memory:"`). */
  readonly runStorePath?: string;
  /** Optional overrides passed to {@link createBotRuntimeLayer}. */
  readonly botRuntimeOptions?: BotRuntimeLayerOptions;
}

/** Result returned by {@link evaluateTriggerThroughPipeline}. */
export interface EvaluateTriggerWithPipelineResult {
  readonly outcome: StimulusOutcome;
  readonly triggerOutcome: TriggerOutcome;
  readonly fired: boolean;
  readonly deferred: boolean;
  readonly reason: string;
  readonly renderedPrompt: string;
  readonly dedupeKey: string | null;
  readonly evaluation: StimulusEvaluationResult<void>["evaluation"];
}

function mapStimulusOutcomeToTriggerOutcome(outcome: StimulusOutcome): TriggerOutcome {
  switch (outcome) {
    case "fired":
      return "matched";
    case "deduped":
      return "deduped";
    case "edge_suppressed":
      return "cooldown";
    case "debounced":
    case "cancelled":
    case "precheck_skipped":
      return "suppressed";
    case "quiet_hours_deferred":
      return "quiet_hours";
  }
}

/**
 * Convert a Cortex {@link TriggerRecord}'s flow-control and quiet-hours fields
 * into a {@link StimulusRuleConfig} for the shared runtime pipeline.
 */
export function triggerToStimulusRuleConfig(
  trigger: Pick<TriggerRecord, "config" | "flowControl">,
  dedupeKey: string | null,
): StimulusRuleConfig {
  const dedupe =
    dedupeKey !== null
      ? {
          ttlMs: Math.max(1_000, (trigger.flowControl.cooldownSeconds ?? 300) * 1_000),
          key: () => dedupeKey,
        }
      : undefined;

  const debounce =
    trigger.flowControl.debounceSeconds !== undefined && trigger.flowControl.debounceSeconds > 0
      ? { windowMs: trigger.flowControl.debounceSeconds * 1_000 }
      : undefined;

  const edgeTrigger =
    trigger.flowControl.cooldownSeconds !== undefined && trigger.flowControl.cooldownSeconds > 0
      ? { cooldownMs: trigger.flowControl.cooldownSeconds * 1_000 }
      : undefined;

  const quietHours =
    trigger.config.quietHoursStart && trigger.config.quietHoursEnd
      ? {
          enabled: true,
          start: trigger.config.quietHoursStart,
          end: trigger.config.quietHoursEnd,
          timezone: trigger.config.timezone ?? "UTC",
          policy: "defer" as const,
        }
      : undefined;

  const precheckCmd = trigger.flowControl.precheckCommand?.trim();
  const precheck =
    trigger.flowControl.precheckEnabled !== false && precheckCmd
      ? () =>
          evaluateCommandPrecheck({
            command: precheckCmd,
            ...(trigger.flowControl.precheckCwd?.trim()
              ? { cwd: trigger.flowControl.precheckCwd.trim() }
              : {}),
            ...(trigger.flowControl.precheckTimeoutMs !== undefined
              ? { timeoutMs: trigger.flowControl.precheckTimeoutMs }
              : {}),
            ...(trigger.flowControl.precheckWakeOnTimeout !== undefined
              ? { wakeOnTimeout: trigger.flowControl.precheckWakeOnTimeout }
              : {}),
          }).pipe(
            Effect.map((r) => ({
              pass: r.wake,
              ...(r.reason !== undefined ? { reason: r.reason } : {}),
            })),
          )
      : undefined;

  return {
    ...(dedupe !== undefined ? { dedupe } : {}),
    ...(debounce !== undefined ? { debounce } : {}),
    ...(edgeTrigger !== undefined ? { edgeTrigger } : {}),
    ...(precheck !== undefined ? { precheck } : {}),
    ...(quietHours !== undefined ? { quietHours } : {}),
  };
}

/**
 * Evaluate a single Cortex trigger against an incoming event using the unified
 * `@reactive-agents/runtime` Bot Runtime Layer (`createBotRuntimeLayer` +
 * `StimulusPipelineService`).
 */
export function evaluateTriggerThroughPipeline(
  input: EvaluateTriggerWithPipelineInput,
): Effect.Effect<EvaluateTriggerWithPipelineResult, never> {
  const nowTs = input.timestamp ?? Date.now();
  const payload = input.payload ?? {};
  const promptEval = renderTriggerPromptTemplate(input.trigger.promptTemplate, {
    eventName: input.eventName,
    payload,
    trigger: {
      id: input.trigger.id,
      name: input.trigger.name,
      kind: input.trigger.kind,
      autonomicId: input.trigger.autonomicId,
    },
    nowIso: new Date(nowTs).toISOString(),
  });

  const dedupeKey = input.trigger.flowControl.dedupeKeyTemplate?.trim()
    ? renderTriggerPromptTemplate(input.trigger.flowControl.dedupeKeyTemplate.trim(), {
        eventName: input.eventName,
        payload,
        trigger: {
          id: input.trigger.id,
          name: input.trigger.name,
          kind: input.trigger.kind,
          autonomicId: input.trigger.autonomicId,
        },
        nowIso: new Date(nowTs).toISOString(),
      }).rendered
    : null;

  const rule = triggerToStimulusRuleConfig(input.trigger, dedupeKey);
  const entityRaw = resolveDotPath(payload, "id");
  const entityKey =
    typeof entityRaw === "string" && entityRaw.trim() !== ""
      ? entityRaw.trim()
      : input.trigger.autonomicId;
  const wakeupId = input.wakeupId ?? `cortex-${input.trigger.id}-${nowTs}`;

  const runtimeLayer = createBotRuntimeLayer(input.botRuntimeOptions).pipe(
    Layer.provide(RunStoreLive(input.runStorePath ?? ":memory:")),
  );

  return Effect.gen(function* () {
    const pipeline = yield* StimulusPipelineService;
    const stimulus = yield* createStimulusEnvelope({
      vouched: {
        ruleId: input.trigger.id,
        source: `cortex:${input.trigger.kind}:${input.eventName}`,
        entityKey,
        wakeupId,
        timestamp: nowTs,
        trusted: false,
      },
      payload,
    });

    const evalRes = yield* pipeline.evaluate(stimulus, rule);
    return {
      outcome: evalRes.outcome,
      triggerOutcome: mapStimulusOutcomeToTriggerOutcome(evalRes.outcome),
      fired: evalRes.fired,
      deferred: Boolean(evalRes.deferred),
      reason: evalRes.evaluation.reason ?? `StimulusPipeline outcome: ${evalRes.outcome}`,
      renderedPrompt: promptEval.rendered,
      dedupeKey,
      evaluation: evalRes.evaluation,
    } satisfies EvaluateTriggerWithPipelineResult;
  }).pipe(
    Effect.provide(runtimeLayer),
    Effect.scoped,
    Effect.catchAll((err) =>
      Effect.succeed<EvaluateTriggerWithPipelineResult>({
        outcome: "precheck_skipped",
        triggerOutcome: "suppressed",
        fired: false,
        deferred: false,
        reason: `StimulusPipeline evaluation error: ${String(err)}`,
        renderedPrompt: promptEval.rendered,
        dedupeKey,
        evaluation: {
          evaluationId: `err-${input.trigger.id}-${nowTs}`,
          ruleId: input.trigger.id,
          entityKey,
          stateHash: "error",
          outcome: "precheck_skipped",
          reason: `StimulusPipeline evaluation error: ${String(err)}`,
          timestamp: nowTs,
        },
      }),
    ),
  );
}
