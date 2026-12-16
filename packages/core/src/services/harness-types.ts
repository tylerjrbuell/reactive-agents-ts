/**
 * Harness API type system — Wave A.
 *
 * All types live here so they can be imported by both @reactive-agents/core
 * (HarnessPipeline) and @reactive-agents/reasoning (KernelInput.harnessPipeline)
 * without circular dependencies.
 */
import type { KernelStateLike } from "./entropy-sensor-tag.js";
import type { MessageContent } from "../types/content.js";

// ── Phase enum ────────────────────────────────────────────────────────────────

export type Phase =
  | 'bootstrap'
  | 'guardrail'
  | 'cost-route'
  | 'strategy-select'
  | 'think'
  | 'act'
  | 'observe'
  | 'verify'
  | 'memory-flush'
  | 'cost-track'
  | 'audit'
  | 'complete';

// ── Tag catalog ───────────────────────────────────────────────────────────────

/**
 * All valid harness emission tags (Wave A: 7 initial tags, + prompt.guidance
 * Wave A.1, + prompt.meter for the opt-in resource meter).
 */
export type Tag =
  | 'prompt.system'
  | 'prompt.guidance'
  | 'prompt.meter'
  | 'nudge.loop-detected'
  | 'nudge.healing-failure'
  | 'message.tool-result'
  | 'observation.tool-result'
  | 'lifecycle.failure'
  | 'control.strategy-evaluated';

// ── Context types ─────────────────────────────────────────────────────────────

export type BaseCtx = {
  readonly iteration: number;
  readonly phase: Phase;
  readonly state: Readonly<KernelStateLike>;
  readonly strategy: string;
};

export type NudgeCtx = BaseCtx & {
  readonly trigger: string;
  readonly severity: 'info' | 'warn' | 'critical';
};

export type ToolResultCtx = BaseCtx & {
  readonly toolName: string;
  readonly callId: string;
  readonly healed: boolean;
  readonly durationMs: number;
};

/**
 * One reading of the opt-in resource meter: how much of the run's budget is
 * left at the start of an iteration (one model call). The kernel renders it as
 * a short text line in the message tail and passes it to `prompt.meter`
 * transforms.
 *
 * Every field is optional. A field is absent when its source is unknown this
 * iteration (no budget configured, no usage reported yet); it is never 0 as a
 * stand-in for "unknown". A present 0 means the resource is used up.
 */
export type ResourceMeterReading = {
  /**
   * Estimated share of the effective context window taken by this iteration's
   * assembled request (system prompt, message thread, tool schemas), as an
   * integer 0..100. Tokens come from the kernel's shared estimator, not the
   * provider's count. Measured before the meter line itself and a few late
   * harness additions (extra system-prompt lines such as driver instructions or
   * a tool index, and the guidance message) are added, so it can read slightly
   * low. Absent when the context window size is unknown.
   */
  readonly contextPct?: number;
  /**
   * Iterations left in the run's iteration budget, counting the current one
   * (the run's last iteration reads 1), floored at 0. Counts across every pass
   * of a multi-pass run. The kernel always sets it: with no cap configured it
   * counts against the kernel's default cap.
   */
  readonly iterationsLeft?: number;
  /**
   * The run's iteration cap, or the kernel's default cap when none is
   * configured. The kernel always sets it.
   */
  readonly maxIterations?: number;
  /**
   * Tokens left in the run's token budget: the token limit minus the tokens
   * the run has spent so far, floored at 0 (0 means spent). Absent unless the
   * run has a finite token limit.
   */
  readonly tokensLeft?: number;
  /**
   * Milliseconds left before the run's time limit, measured at the start of
   * this iteration, floored at 0. Present only when the run's budget meter
   * carries a time limit; absent otherwise.
   */
  readonly msLeft?: number;
  /**
   * Prompt-cache status of the run's most recent model call that reported
   * cache reads: `'hit'` when it read any tokens from the prompt cache,
   * `'miss'` when it read none. That call may be any plain or streamed model
   * call the run meters (not only this kernel's previous iteration), and a
   * later call that reports no cache usage leaves the value unchanged.
   * Structured-output calls do not update it. Absent until such a call has
   * reported a cache-read count (0 included), or when no run budget meter is
   * armed.
   */
  readonly cache?: 'hit' | 'miss';
};

/** Context for the `prompt.meter` tag: the base context plus the reading the default text was rendered from. */
export type MeterCtx = BaseCtx & {
  /** The resource reading behind the default meter text. */
  readonly reading: ResourceMeterReading;
};

// ── Payload types ─────────────────────────────────────────────────────────────

/**
 * Payload carried by the KernelMessage tag. Structural match — avoids importing from reasoning.
 * `content` is typed parts (Plan 9 Phase 4); text-only content stays one string (`normalizeContent`).
 */
export type KernelMessageLike =
  | { readonly role: 'assistant'; readonly content: MessageContent; readonly toolCalls?: readonly unknown[] }
  | { readonly role: 'tool_result'; readonly toolCallId: string; readonly toolName: string; readonly content: MessageContent; readonly isError?: boolean }
  | { readonly role: 'user'; readonly content: MessageContent };

/** Payload carried by the observation.tool-result tag. Structural match. */
export type ObservationStepLike = {
  readonly type: string;
  readonly content?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
};

export type LifecycleFailurePayload = {
  readonly reason: 'tool-error' | 'llm-refusal' | 'verifier-rejection';
  readonly errorMessage: string;
  readonly attemptNumber: number;
  readonly failureStreak: number;
  readonly currentStrategy: string;
};

export type ControlStrategyEvaluatedPayload = {
  readonly currentStrategy: string;
  readonly score: number;
  readonly failureStreak: number;
  readonly recommendedAction: 'continue' | 'switch' | 'escalate';
  readonly availableStrategies: readonly string[];
};

// ── TagMap — canonical payload+context per tag ────────────────────────────────

export interface TagMap {
  'prompt.system':              { payload: string;                        ctx: BaseCtx };
  /**
   * The rendered `Guidance:` block — every harness-authored steering signal
   * the model sees this turn folded into one string (required-tools
   * reminders, oracle/ICS nudges, error-recovery hints, the post-tool-call
   * "you may finish now" nudge, quality-gate hints, evidence-gap redirects).
   * `null` when no signal is active this turn (the common case). Payload is
   * `null` when nothing would render — return `null` to suppress, a string
   * to replace, `undefined` to pass the default through unchanged.
   */
  'prompt.guidance':            { payload: string | null;                 ctx: BaseCtx };
  /**
   * The resource meter line placed in the message tail each iteration (context
   * % used, iterations/tokens/time left, last-call prompt-cache status). Fires
   * only when the resource meter is on. `ctx.reading` holds the numbers the
   * default text was rendered from. Payload is `null` when nothing would
   * render — return `null` to suppress, a string to replace, `undefined` to
   * pass the default through unchanged. The kernel caps the final text at 25
   * tokens. Example (keep only the context share):
   * `.withHarness(h => h.on('prompt.meter', (_text, ctx) => 'ctx ' + (ctx.reading.contextPct ?? '?') + '%'))`.
   */
  'prompt.meter':               { payload: string | null;                 ctx: MeterCtx };
  'nudge.loop-detected':        { payload: string;                        ctx: NudgeCtx };
  'nudge.healing-failure':      { payload: string;                        ctx: NudgeCtx };
  'message.tool-result':        { payload: KernelMessageLike;             ctx: ToolResultCtx };
  'observation.tool-result':    { payload: ObservationStepLike;           ctx: ToolResultCtx };
  'lifecycle.failure':          { payload: LifecycleFailurePayload;       ctx: BaseCtx };
  'control.strategy-evaluated': { payload: ControlStrategyEvaluatedPayload; ctx: BaseCtx };
}

// ── Derived helper types ───────────────────────────────────────────────────────

export type PayloadFor<T extends Tag> = TagMap[T]['payload'];
export type ContextFor<T extends Tag> = TagMap[T]['ctx'];

// ── Pattern types ─────────────────────────────────────────────────────────────

/**
 * A TagPattern is one of:
 * - An exact tag string (e.g. 'prompt.system')
 * - A single-wildcard pattern (e.g. 'prompt.*')
 * - A multi-segment wildcard (e.g. 'prompt.**')
 * - A catch-all (e.g. '**')
 * - A predicate function for power-user use
 */
export type TagPattern =
  | Tag
  | `${string}.*`
  | `${string}.**`
  | '**'
  | ((tag: Tag) => boolean);

// ── Transform / Tap function types ────────────────────────────────────────────

export type TransformFn<T extends Tag> = (
  payload: PayloadFor<T>,
  ctx: ContextFor<T>,
) =>
  | PayloadFor<T>
  | undefined
  | null
  | Promise<PayloadFor<T> | undefined | null>;

export type TapFn<T extends Tag> = (
  payload: PayloadFor<T>,
  ctx: ContextFor<T>,
) => void | Promise<void>;

/**
 * Resolves the payload type for a pattern.
 * For exact tags → the precise payload; for wildcards → the union of all matching payloads.
 */
export type TransformFor<P extends TagPattern> =
  P extends Tag
    ? TransformFn<P>
    : TransformFn<Tag>;

export type TapFor<P extends TagPattern> =
  P extends Tag
    ? TapFn<P>
    : TapFn<Tag>;

// ── Lifecycle hook types ───────────────────────────────────────────────────────

/**
 * A lifecycle-phase hook. It may return `void` (observe only) or
 * `{ abort }` to stop or terminate the run. No other return value is acted on;
 * a `{ skip: true }` member was documented earlier but never implemented, and
 * was removed from this type (GitHub #320).
 */
export type PhaseHookFn<_Ph extends Phase> = (ctx: { readonly phase: _Ph; readonly iteration: number; readonly state: Readonly<KernelStateLike> }) =>
  | void
  | Promise<void>
  | {
      readonly abort: 'stop' | 'terminate';
      readonly reason?: string;
      /**
       * Structured twin of `reason` for killswitches whose abort corresponds
       * to a real budget figure (D-1 amendment, 2026-08-27 dead-signal-wiring
       * plan, Task 3 narrowed). `reason` stays the human `terminatedBy`
       * string; `meta`, when present, lets the hook-consumption site publish
       * a typed `BudgetExhausted` EventBus event without re-parsing `reason`.
       * Optional and killswitch-specific — most killswitches never set it.
       */
      readonly meta?: { readonly budgetType: string; readonly limit: number; readonly used: number };
    };

export type ErrorHookFn<_Ph extends Phase | '*'> = (
  error: unknown,
  ctx: { readonly phase: _Ph; readonly iteration: number },
) => void | Promise<void> | { readonly recover: Readonly<KernelStateLike> };

// ── Registration shape ────────────────────────────────────────────────────────

export type Registration =
  | { readonly kind: 'transform'; readonly pattern: TagPattern; readonly fn: TransformFn<Tag> }
  | { readonly kind: 'tap';       readonly pattern: TagPattern; readonly fn: TapFn<Tag> }
  | { readonly kind: 'before';    readonly phase: Phase;        readonly fn: PhaseHookFn<Phase> }
  | { readonly kind: 'after';     readonly phase: Phase;        readonly fn: PhaseHookFn<Phase> }
  | { readonly kind: 'onError';   readonly phase: Phase | '*';  readonly fn: ErrorHookFn<Phase | '*'> }
  | { readonly kind: 'inject';    readonly tag: Tag;            readonly payload: unknown }
  | { readonly kind: 'use';       readonly sub: readonly Registration[] };
