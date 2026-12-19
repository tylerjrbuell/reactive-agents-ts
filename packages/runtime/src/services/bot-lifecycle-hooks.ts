/**
 * bot-lifecycle-hooks.ts — Typed persistent-bot lifecycle hook registry and
 * deterministic runner (Train 4 Slice 4).
 *
 * Provides four fail-closed lifecycle hooks:
 * - `preWake`: zero-token wakeup gate (`allow` / `skip` / `annotate`); any
 *   hook error or defect fails closed (`skip`) so broken guardrails never
 *   trigger an unguarded LLM turn.
 * - `onStuck`: deterministic handling for loops, max iterations, repeated tool
 *   errors, stalls, and execution failures (chains into `onEscalate` when a
 *   hook returns `action: "escalate"`).
 * - `onQuotaExhausted`: provider quota / fallback-chain exhaustion observer.
 * - `onEscalate`: fail-closed escalation hook for policy denials, approval
 *   denials, budget exhaustion, stuck runs, or manual escalations.
 */
import { Cause, Context, Data, Effect, Layer, Option } from "effect";
import { randomUUID } from "node:crypto";
import type { AgentMessage } from "./wakeup-boundary.js";
import type {
  DecisionGate,
  DecisionGateKind,
  OpenDecisionGateInput,
  RunLedgerFactsStore,
} from "./run-ledger-facts.js";

// ─── Hook Return & Callback Helpers ───

class BotHookExecutionError extends Data.TaggedError("BotHookExecutionError")<{
  readonly cause: unknown;
}> {}

/** Return type accepted by any lifecycle hook callback. */
export type HookReturn<T, E = never> = Effect.Effect<T, E, never> | Promise<T> | T;

function isPromiseLike(value: unknown): value is Promise<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { readonly then?: unknown }).then === "function"
  );
}

function toArray<T>(item: T | readonly T[] | undefined): readonly T[] {
  if (item === undefined) return [];
  return Array.isArray(item) ? (item as readonly T[]) : [item as T];
}

function invokeHookRaw<T, E>(
  fn: () => HookReturn<T, E>,
): Effect.Effect<T, BotHookExecutionError, never> {
  return Effect.suspend(() => {
    const result = fn();
    if (Effect.isEffect(result)) {
      return (result as Effect.Effect<T, E, never>).pipe(
        Effect.mapError((cause) => new BotHookExecutionError({ cause })),
      );
    }
    if (isPromiseLike(result)) {
      return Effect.tryPromise({
        try: () => result as Promise<T>,
        catch: (cause) => new BotHookExecutionError({ cause }),
      });
    }
    return Effect.succeed(result as T);
  });
}

// ─── Pre-Wake Hook Types ───

/** Context passed to {@link PreWakeHook} before an LLM wakeup turn starts. */
export interface PreWakeContext {
  readonly botId: string;
  readonly runId?: string;
  readonly origin: string;
  readonly message?: AgentMessage;
  readonly prompt?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly timestamp?: number;
}

/** Deterministic wakeup decision returned by {@link PreWakeHook}. */
export interface PreWakeDecision {
  readonly action: "allow" | "skip" | "annotate";
  readonly reason?: string;
  readonly annotations?: Readonly<Record<string, unknown>>;
  readonly systemNote?: string;
}

/** Zero-token wakeup gate hook evaluated before starting an LLM turn. */
export type PreWakeHook = (ctx: PreWakeContext) => HookReturn<PreWakeDecision>;

/** Aggregated result returned by {@link evaluateBotWakeup}. */
export interface BotWakeupEvaluation {
  readonly shouldWake: boolean;
  readonly decision: PreWakeDecision;
  readonly annotations: Readonly<Record<string, unknown>>;
  readonly systemNotes: readonly string[];
}

// ─── On-Stuck Hook Types ───

/** Classification of why a bot run is stuck or failed abnormally. */
export type StuckReason =
  | "loop-detected"
  | "max-iterations"
  | "repeated-tool-error"
  | "execution-stall"
  | "execution-failure";

/** Context passed to {@link OnStuckHook}. */
export interface StuckContext {
  readonly botId: string;
  readonly runId?: string;
  readonly agentId?: string;
  readonly reason: StuckReason;
  readonly iteration?: number;
  readonly consecutiveStalls?: number;
  readonly lastError?: string;
  readonly summary: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly timestamp?: number;
}

/** Outcome returned by {@link OnStuckHook} and {@link BotLifecycleHooksService.runOnStuck}. */
export interface StuckOutcome {
  readonly handled: boolean;
  readonly action?:
    | "open-decision-gate"
    | "escalate"
    | "abort"
    | "pause"
    | "recorded";
  readonly gateId?: string;
  readonly escalated?: boolean;
  readonly note?: string;
}

/** Lifecycle hook invoked when a bot run loops, stalls, or terminates abnormally. */
export type OnStuckHook = (
  ctx: StuckContext,
) => HookReturn<StuckOutcome | void>;

// ─── On-Quota-Exhausted Hook Types ───

/** Context passed to {@link OnQuotaExhaustedHook}. */
export interface QuotaExhaustedContext {
  readonly botId?: string;
  readonly provider: string;
  readonly model?: string;
  readonly allProvidersExhausted: boolean;
  readonly quotaExhausted: boolean;
  readonly attempts: number;
  readonly reason: string;
  readonly timestamp?: number;
}

/** Outcome returned by {@link OnQuotaExhaustedHook} and {@link BotLifecycleHooksService.runOnQuotaExhausted}. */
export interface QuotaExhaustedOutcome {
  readonly handled: boolean;
  readonly action?: "pause" | "defer" | "escalate" | "recorded";
  readonly retryAfterMs?: number;
  readonly note?: string;
}

/** Lifecycle hook invoked when a provider quota or fallback chain is exhausted. */
export type OnQuotaExhaustedHook = (
  ctx: QuotaExhaustedContext,
) => HookReturn<QuotaExhaustedOutcome | void>;

// ─── On-Escalate Hook Types ───

/** Source that triggered a bot escalation. */
export type EscalationSource =
  | "tool-policy-denied"
  | "tool-approval-denied"
  | "tool-budget-exceeded"
  | "stuck"
  | "manual";

/** Context passed to {@link OnEscalateHook}. */
export interface EscalationContext {
  readonly botId?: string;
  readonly agentId: string;
  readonly sessionId?: string;
  readonly source: EscalationSource;
  readonly toolName?: string;
  readonly reason: string;
  readonly decisionKind?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly timestamp?: number;
}

/** Outcome returned by {@link OnEscalateHook} and {@link BotLifecycleHooksService.runOnEscalate}. */
export interface EscalationOutcome {
  readonly handled: boolean;
  readonly action?: "open-decision-gate" | "notify" | "abort" | "recorded";
  readonly gateId?: string;
  readonly note?: string;
}

/** Lifecycle hook invoked when a bot requires human or supervisor escalation. */
export type OnEscalateHook = (
  ctx: EscalationContext,
) => HookReturn<EscalationOutcome | void>;

// ─── Service Configuration & Tag ───

/** Declarative hook configuration accepted by {@link makeBotLifecycleHooks} and {@link BotLifecycleHooksLive}. */
export interface BotLifecycleHooksConfig {
  readonly preWake?: PreWakeHook | readonly PreWakeHook[];
  readonly onStuck?: OnStuckHook | readonly OnStuckHook[];
  readonly onQuotaExhausted?:
    | OnQuotaExhaustedHook
    | readonly OnQuotaExhaustedHook[];
  readonly onEscalate?: OnEscalateHook | readonly OnEscalateHook[];
}

/** Effect service interface for persistent-bot lifecycle hooks. */
export interface BotLifecycleHooksService {
  /** Run all registered `preWake` hooks in order; first `"skip"` or any failure fails closed. */
  readonly runPreWake: (
    ctx: PreWakeContext,
  ) => Effect.Effect<PreWakeDecision, never>;
  /** Run all registered `onStuck` hooks; chains into `runOnEscalate` when `action === "escalate"`. */
  readonly runOnStuck: (ctx: StuckContext) => Effect.Effect<StuckOutcome, never>;
  /** Run all registered `onQuotaExhausted` hooks safely. */
  readonly runOnQuotaExhausted: (
    ctx: QuotaExhaustedContext,
  ) => Effect.Effect<QuotaExhaustedOutcome, never>;
  /** Run all registered `onEscalate` hooks safely. */
  readonly runOnEscalate: (
    ctx: EscalationContext,
  ) => Effect.Effect<EscalationOutcome, never>;
  /** Return a new immutable service composing additional hooks after the current ones. */
  readonly withHooks: (
    extra: BotLifecycleHooksConfig,
  ) => BotLifecycleHooksService;
}

/** Effect Context.Tag for {@link BotLifecycleHooksService}. */
export class BotLifecycleHooks extends Context.Tag("BotLifecycleHooks")<
  BotLifecycleHooks,
  BotLifecycleHooksService
>() {}

// ─── Normalization Helpers ───

function normalizePreWakeDecision(raw: unknown): PreWakeDecision {
  if (typeof raw !== "object" || raw === null) {
    return {
      action: "skip",
      reason: "preWake hook returned an invalid decision — skipped (fail-closed).",
    };
  }
  const candidate = raw as {
    readonly action?: unknown;
    readonly reason?: unknown;
    readonly annotations?: unknown;
    readonly systemNote?: unknown;
  };
  if (
    candidate.action !== "allow" &&
    candidate.action !== "skip" &&
    candidate.action !== "annotate"
  ) {
    return {
      action: "skip",
      reason: `preWake hook returned unsupported action "${String(candidate.action)}" — skipped (fail-closed).`,
    };
  }
  const reason =
    typeof candidate.reason === "string" ? candidate.reason : undefined;
  const annotations =
    typeof candidate.annotations === "object" &&
    candidate.annotations !== null &&
    !Array.isArray(candidate.annotations)
      ? (candidate.annotations as Readonly<Record<string, unknown>>)
      : undefined;
  const systemNote =
    typeof candidate.systemNote === "string" && candidate.systemNote.length > 0
      ? candidate.systemNote
      : undefined;

  return {
    action: candidate.action,
    ...(reason !== undefined ? { reason } : {}),
    ...(annotations !== undefined ? { annotations } : {}),
    ...(systemNote !== undefined ? { systemNote } : {}),
  };
}

function normalizeStuckOutcome(raw: unknown): StuckOutcome {
  if (typeof raw !== "object" || raw === null) {
    return { handled: true, action: "recorded" };
  }
  const c = raw as Partial<StuckOutcome>;
  return {
    handled: typeof c.handled === "boolean" ? c.handled : true,
    ...(c.action !== undefined ? { action: c.action } : {}),
    ...(c.gateId !== undefined ? { gateId: c.gateId } : {}),
    ...(c.escalated !== undefined ? { escalated: c.escalated } : {}),
    ...(c.note !== undefined ? { note: c.note } : {}),
  };
}

function normalizeQuotaOutcome(raw: unknown): QuotaExhaustedOutcome {
  if (typeof raw !== "object" || raw === null) {
    return { handled: true, action: "recorded" };
  }
  const c = raw as Partial<QuotaExhaustedOutcome>;
  return {
    handled: typeof c.handled === "boolean" ? c.handled : true,
    ...(c.action !== undefined ? { action: c.action } : {}),
    ...(c.retryAfterMs !== undefined ? { retryAfterMs: c.retryAfterMs } : {}),
    ...(c.note !== undefined ? { note: c.note } : {}),
  };
}

function normalizeEscalationOutcome(raw: unknown): EscalationOutcome {
  if (typeof raw !== "object" || raw === null) {
    return { handled: true, action: "recorded" };
  }
  const c = raw as Partial<EscalationOutcome>;
  return {
    handled: typeof c.handled === "boolean" ? c.handled : true,
    ...(c.action !== undefined ? { action: c.action } : {}),
    ...(c.gateId !== undefined ? { gateId: c.gateId } : {}),
    ...(c.note !== undefined ? { note: c.note } : {}),
  };
}

// ─── Single-Hook Safe Invokers (shared by runtime wiring) ───

/**
 * Safely invoke a standalone {@link OnEscalateHook}, catching any non-interrupt
 * error or defect so callers (such as `ToolPolicyGate`) remain fail-closed.
 *
 * @param hook - Escalation callback to invoke
 * @param ctx - Escalation context payload
 * @returns Effect producing normalized {@link EscalationOutcome}
 */
export function invokeOnEscalateHook(
  hook: OnEscalateHook,
  ctx: EscalationContext,
): Effect.Effect<EscalationOutcome, never> {
  return invokeHookRaw(() => hook(ctx)).pipe(
    Effect.map((raw) => normalizeEscalationOutcome(raw)),
    Effect.catchAllCause((cause) =>
      Cause.isInterruptedOnly(cause)
        ? Effect.failCause(cause as Cause.Cause<never>)
        : Effect.succeed<EscalationOutcome>({
            handled: false,
            note: `onEscalate hook failed: ${Cause.pretty(cause)}`,
          }),
    ),
  );
}

/**
 * Safely invoke a standalone {@link OnQuotaExhaustedHook}, catching any
 * non-interrupt error or defect so LLM failure propagation is never masked.
 *
 * @param hook - Quota-exhausted callback to invoke
 * @param ctx - Quota-exhausted context payload
 * @returns Effect producing normalized {@link QuotaExhaustedOutcome}
 */
export function invokeOnQuotaExhaustedHook(
  hook: OnQuotaExhaustedHook,
  ctx: QuotaExhaustedContext,
): Effect.Effect<QuotaExhaustedOutcome, never> {
  return invokeHookRaw(() => hook(ctx)).pipe(
    Effect.map((raw) => normalizeQuotaOutcome(raw)),
    Effect.catchAllCause((cause) =>
      Cause.isInterruptedOnly(cause)
        ? Effect.failCause(cause as Cause.Cause<never>)
        : Effect.succeed<QuotaExhaustedOutcome>({
            handled: false,
            note: `onQuotaExhausted hook failed: ${Cause.pretty(cause)}`,
          }),
    ),
  );
}

// ─── Service Factory & Layer ───

interface NormalizedHooks {
  readonly preWake: readonly PreWakeHook[];
  readonly onStuck: readonly OnStuckHook[];
  readonly onQuotaExhausted: readonly OnQuotaExhaustedHook[];
  readonly onEscalate: readonly OnEscalateHook[];
}

function buildHooksService(hooks: NormalizedHooks): BotLifecycleHooksService {
  const runPreWake = (
    ctx: PreWakeContext,
  ): Effect.Effect<PreWakeDecision, never> =>
    Effect.gen(function* () {
      if (hooks.preWake.length === 0) {
        return { action: "allow" } satisfies PreWakeDecision;
      }

      let annotated = false;
      let mergedAnnotations: Record<string, unknown> = {};
      const systemNotes: string[] = [];
      let lastReason: string | undefined;

      for (const hook of hooks.preWake) {
        const decision = yield* invokeHookRaw(() => hook(ctx)).pipe(
          Effect.map((raw) => normalizePreWakeDecision(raw)),
          Effect.catchAllCause((cause) =>
            Cause.isInterruptedOnly(cause)
              ? Effect.failCause(cause as Cause.Cause<never>)
              : Effect.succeed<PreWakeDecision>({
                  action: "skip",
                  reason: `preWake hook failed (${Cause.pretty(cause)}) — skipped (fail-closed).`,
                }),
          ),
        );

        if (decision.action === "skip") {
          return decision;
        }

        if (decision.reason !== undefined) {
          lastReason = decision.reason;
        }

        if (decision.action === "annotate") {
          annotated = true;
          if (decision.annotations !== undefined) {
            mergedAnnotations = { ...mergedAnnotations, ...decision.annotations };
          }
          if (decision.systemNote !== undefined) {
            systemNotes.push(decision.systemNote);
          }
        }
      }

      if (annotated) {
        return {
          action: "annotate",
          ...(lastReason !== undefined ? { reason: lastReason } : {}),
          ...(Object.keys(mergedAnnotations).length > 0
            ? { annotations: mergedAnnotations }
            : {}),
          ...(systemNotes.length > 0
            ? { systemNote: systemNotes.join("\n") }
            : {}),
        };
      }

      return {
        action: "allow",
        ...(lastReason !== undefined ? { reason: lastReason } : {}),
      };
    });

  const runOnEscalate = (
    ctx: EscalationContext,
  ): Effect.Effect<EscalationOutcome, never> =>
    Effect.gen(function* () {
      if (hooks.onEscalate.length === 0) {
        return { handled: false } satisfies EscalationOutcome;
      }

      let handled = false;
      let action: EscalationOutcome["action"];
      let gateId: string | undefined;
      const notes: string[] = [];

      for (const hook of hooks.onEscalate) {
        const outcome = yield* invokeOnEscalateHook(hook, ctx);
        if (outcome.handled) handled = true;
        if (outcome.action !== undefined) action = outcome.action;
        if (outcome.gateId !== undefined) gateId = outcome.gateId;
        if (outcome.note !== undefined) notes.push(outcome.note);
      }

      return {
        handled,
        ...(action !== undefined ? { action } : {}),
        ...(gateId !== undefined ? { gateId } : {}),
        ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
      };
    });

  const runOnStuck = (
    ctx: StuckContext,
  ): Effect.Effect<StuckOutcome, never> =>
    Effect.gen(function* () {
      if (hooks.onStuck.length === 0) {
        return { handled: false } satisfies StuckOutcome;
      }

      let handled = false;
      let action: StuckOutcome["action"];
      let gateId: string | undefined;
      let escalated = false;
      const notes: string[] = [];

      for (const hook of hooks.onStuck) {
        const outcome = yield* invokeHookRaw(() => hook(ctx)).pipe(
          Effect.map((raw) => normalizeStuckOutcome(raw)),
          Effect.catchAllCause((cause) =>
            Cause.isInterruptedOnly(cause)
              ? Effect.failCause(cause as Cause.Cause<never>)
              : Effect.succeed<StuckOutcome>({
                  handled: false,
                  note: `onStuck hook failed: ${Cause.pretty(cause)}`,
                }),
          ),
        );

        if (outcome.handled) handled = true;
        if (outcome.action !== undefined) action = outcome.action;
        if (outcome.gateId !== undefined) gateId = outcome.gateId;
        if (outcome.escalated === true) escalated = true;
        if (outcome.note !== undefined) notes.push(outcome.note);

        if (outcome.action === "escalate") {
          const escalation = yield* runOnEscalate({
            botId: ctx.botId,
            agentId: ctx.agentId ?? ctx.botId,
            source: "stuck",
            reason: ctx.summary,
            metadata: {
              stuckReason: ctx.reason,
              ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
              ...(ctx.iteration !== undefined ? { iteration: ctx.iteration } : {}),
              ...(ctx.lastError !== undefined ? { lastError: ctx.lastError } : {}),
              ...(ctx.metadata ?? {}),
            },
            timestamp: ctx.timestamp ?? Date.now(),
          });
          escalated = true;
          if (escalation.handled) handled = true;
          if (escalation.gateId !== undefined && gateId === undefined) {
            gateId = escalation.gateId;
          }
          if (escalation.note !== undefined) {
            notes.push(escalation.note);
          }
        }
      }

      return {
        handled,
        ...(action !== undefined ? { action } : {}),
        ...(gateId !== undefined ? { gateId } : {}),
        ...(escalated ? { escalated: true } : {}),
        ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
      };
    });

  const runOnQuotaExhausted = (
    ctx: QuotaExhaustedContext,
  ): Effect.Effect<QuotaExhaustedOutcome, never> =>
    Effect.gen(function* () {
      if (hooks.onQuotaExhausted.length === 0) {
        return { handled: false } satisfies QuotaExhaustedOutcome;
      }

      let handled = false;
      let action: QuotaExhaustedOutcome["action"];
      let retryAfterMs: number | undefined;
      const notes: string[] = [];

      for (const hook of hooks.onQuotaExhausted) {
        const outcome = yield* invokeOnQuotaExhaustedHook(hook, ctx);
        if (outcome.handled) handled = true;
        if (outcome.action !== undefined) action = outcome.action;
        if (outcome.retryAfterMs !== undefined) retryAfterMs = outcome.retryAfterMs;
        if (outcome.note !== undefined) notes.push(outcome.note);
      }

      return {
        handled,
        ...(action !== undefined ? { action } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
      };
    });

  const withHooks = (
    extra: BotLifecycleHooksConfig,
  ): BotLifecycleHooksService =>
    buildHooksService({
      preWake: [...hooks.preWake, ...toArray(extra.preWake)],
      onStuck: [...hooks.onStuck, ...toArray(extra.onStuck)],
      onQuotaExhausted: [
        ...hooks.onQuotaExhausted,
        ...toArray(extra.onQuotaExhausted),
      ],
      onEscalate: [...hooks.onEscalate, ...toArray(extra.onEscalate)],
    });

  return {
    runPreWake,
    runOnStuck,
    runOnQuotaExhausted,
    runOnEscalate,
    withHooks,
  };
}

/**
 * Construct a {@link BotLifecycleHooksService} instance from declarative hook
 * configuration.
 *
 * @param config - Optional hook callbacks for `preWake`, `onStuck`, `onQuotaExhausted`, and `onEscalate`
 * @returns Immutable {@link BotLifecycleHooksService}
 */
export function makeBotLifecycleHooks(
  config?: BotLifecycleHooksConfig,
): BotLifecycleHooksService {
  return buildHooksService({
    preWake: toArray(config?.preWake),
    onStuck: toArray(config?.onStuck),
    onQuotaExhausted: toArray(config?.onQuotaExhausted),
    onEscalate: toArray(config?.onEscalate),
  });
}

/**
 * Build an Effect Layer providing {@link BotLifecycleHooks}.
 *
 * @param config - Optional hook callbacks
 * @returns Layer providing `BotLifecycleHooks`
 */
export function BotLifecycleHooksLive(
  config?: BotLifecycleHooksConfig,
): Layer.Layer<BotLifecycleHooks> {
  return Layer.succeed(BotLifecycleHooks, makeBotLifecycleHooks(config));
}

/**
 * Evaluate `preWake` hooks before starting an LLM wakeup turn.
 *
 * Uses the explicitly supplied `hooks` service if provided, otherwise checks
 * the Effect context via `Effect.serviceOption(BotLifecycleHooks)`. When no
 * hooks are present, defaults to `{ shouldWake: true, decision: { action: "allow" } }`.
 *
 * @param ctx - Pre-wake context for the candidate wakeup
 * @param hooks - Optional explicit {@link BotLifecycleHooksService}
 * @returns Effect producing {@link BotWakeupEvaluation}
 */
export function evaluateBotWakeup(
  ctx: PreWakeContext,
  hooks?: BotLifecycleHooksService,
): Effect.Effect<BotWakeupEvaluation, never> {
  return Effect.gen(function* () {
    const resolvedHooks =
      hooks ?? Option.getOrUndefined(yield* Effect.serviceOption(BotLifecycleHooks));

    if (resolvedHooks === undefined) {
      return {
        shouldWake: true,
        decision: { action: "allow" },
        annotations: {},
        systemNotes: [],
      };
    }

    const decision = yield* resolvedHooks.runPreWake(ctx);
    const shouldWake = decision.action !== "skip";
    const annotations = decision.annotations ?? {};
    const systemNotes =
      decision.systemNote !== undefined && decision.systemNote.length > 0
        ? decision.systemNote.split("\n").filter((line) => line.length > 0)
        : [];

    return {
      shouldWake,
      decision,
      annotations,
      systemNotes,
    };
  });
}

// ─── DecisionGate Escalation Helper ───

/** Options for {@link createDecisionGateEscalationHook}. */
export interface DecisionGateEscalationHookOptions {
  /** Injectable DecisionGate opener (compatible with `RunLedgerFactsStore.openDecisionGate`). */
  readonly openDecisionGate: (
    input: OpenDecisionGateInput,
  ) =>
    | ReturnType<RunLedgerFactsStore["openDecisionGate"]>
    | Effect.Effect<DecisionGate, never>
    | Promise<DecisionGate>
    | DecisionGate;
  /** Target work item ID (static string or derived from escalation context). */
  readonly workItemId: string | ((ctx: EscalationContext) => string);
  /** Optional DecisionGate kind override. Defaults to `"approval"` for tool denials, `"decision"` otherwise. */
  readonly kind?: DecisionGateKind;
  /** Optional choices presented on the DecisionGate. */
  readonly options?: readonly string[];
  /** Optional custom gate ID generator. Defaults to `gate_<uuid>`. */
  readonly gateIdGenerator?: (ctx: EscalationContext) => string;
  /** Optional custom prompt formatter. */
  readonly promptBuilder?: (ctx: EscalationContext) => string;
}

/**
 * Create a deterministic {@link OnEscalateHook} that opens a durable
 * `DecisionGate` on escalation so persistent bots pause for human input
 * instead of spinning.
 *
 * @param opts - Injectable DecisionGate opener and formatting options
 * @returns An {@link OnEscalateHook} that returns `{ handled: true, action: "open-decision-gate", gateId }`
 */
export function createDecisionGateEscalationHook(
  opts: DecisionGateEscalationHookOptions,
): OnEscalateHook {
  return (ctx: EscalationContext): Effect.Effect<EscalationOutcome, never> =>
    Effect.gen(function* () {
      const workItemId =
        typeof opts.workItemId === "function"
          ? opts.workItemId(ctx)
          : opts.workItemId;
      const gateId = opts.gateIdGenerator
        ? opts.gateIdGenerator(ctx)
        : `gate_${randomUUID()}`;
      const kind: DecisionGateKind =
        opts.kind ??
        (ctx.source === "tool-approval-denied" ||
        ctx.source === "tool-policy-denied"
          ? "approval"
          : "decision");
      const prompt = opts.promptBuilder
        ? opts.promptBuilder(ctx)
        : ctx.toolName !== undefined
          ? `[${ctx.source}] Tool "${ctx.toolName}" escalated for agent "${ctx.agentId}": ${ctx.reason}`
          : `[${ctx.source}] Agent "${ctx.agentId}" escalated: ${ctx.reason}`;

      const input: OpenDecisionGateInput = {
        gateId,
        workItemId,
        kind,
        prompt,
        ...(opts.options !== undefined ? { options: opts.options } : {}),
        timestamp: ctx.timestamp ?? Date.now(),
      };

      const gate = yield* invokeHookRaw(() => opts.openDecisionGate(input));

      return {
        handled: true,
        action: "open-decision-gate" as const,
        gateId: gate.gateId,
        note: `Opened DecisionGate "${gate.gateId}" (${kind}) on work item "${workItemId}".`,
      };
    }).pipe(
      Effect.catchAllCause((cause) =>
        Cause.isInterruptedOnly(cause)
          ? Effect.failCause(cause as Cause.Cause<never>)
          : Effect.succeed<EscalationOutcome>({
              handled: false,
              note: `Failed to open DecisionGate on escalation: ${Cause.pretty(cause)}`,
            }),
      ),
    );
}
