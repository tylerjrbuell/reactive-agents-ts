/**
 * The run's iteration count (one model call each in the kernel; this module's
 * symbols say "kernel turns", an older name): the number behind `metadata.iterations`.
 *
 * A run is not a pass. The engine can run reasoning several times in one run:
 * the primary pass (`reasoning-think.ts`), the post-think continuations
 * (`reasoning-harness-hooks.ts`: withMinIterations, customTermination,
 * validator, reflect-REVISE) and the verification retry
 * (`verification-think-retry.ts`). Each later pass overwrites
 * `ctx.metadata.reasoningResult`, so reading the last pass's count would drop
 * the earlier passes' iterations. Each pass site adds its iterations here instead.
 *
 * A pass's iterations are `metadata.kernelIterations`: the kernel's own
 * `state.iteration`, summed by `@reactive-agents/reasoning` over the pass's
 * kernel runs. A pass with no kernel run (a custom or mocked ReasoningService)
 * counts as 1 iteration: it made at least one model call. The fallback is never the
 * reasoning step count (`stepsCount`). Steps count every thought, action and
 * observation, so they over-count iterations (2026-11-18 extra-iterations
 * diagnosis: 9-13 reported "iterations" for 3-5 real ones).
 */

/** The engine-context metadata key the run's iterations accumulate under. */
export const RUN_KERNEL_TURNS_KEY = "runKernelTurns";

/** The slice of a normalized reasoning result this seam reads. */
export interface PassTurnsSource {
  readonly metadata?: { readonly kernelIterations?: number };
}

/** True when the pass ran at least one kernel iteration (a kernel strategy ran it). */
export function passRanKernel(pass: PassTurnsSource | null | undefined): boolean {
  const k = pass?.metadata?.kernelIterations;
  return typeof k === "number" && Number.isFinite(k);
}

/** Options for counting a pass. */
export type PassTurnsOptions = {
  /**
   * True when the pass continued a checkpoint (an approval or interaction
   * resume). The kernel's exit gate bounds the run by `max(iteration,
   * llmCalls)`, and a leg that pauses mid-iteration adds a model call without
   * advancing `iteration`. The pass's own `llmCalls` (cumulative, because the
   * checkpoint's count is restored) is then the figure the cap counted.
   */
  readonly resumed?: boolean;
};

/** The slice of a pass's metadata the resumed count reads. */
export interface PassTurnsSourceWithCalls extends PassTurnsSource {
  /** The pass's steps; a `pending-batch` intervention marks a dropped final tool batch. */
  readonly steps?: ReadonlyArray<{ readonly metadata?: object }>;
  readonly metadata?: {
    readonly kernelIterations?: number;
    readonly llmCalls?: number;
    readonly awaitingApprovalFor?: unknown;
    readonly awaitingInteractionFor?: unknown;
  };
}

/** True when a step's metadata carries the kernel's `pending-batch` intervention. */
function stepIsPendingBatch(metadata: object | undefined): boolean {
  if (metadata === undefined) return false;
  const intervention: unknown = Reflect.get(metadata, "intervention");
  return typeof intervention === "object" && intervention !== null && Reflect.get(intervention, "actor") === "pending-batch";
}

/**
 * One pass's iterations: its kernel count, or 1 when no kernel ran it. On a
 * resumed or paused leg the count is raised to the pass's model-call count, the figure the
 * iteration cap counts, so the shown iterations never fall below what the cap
 * spent. Plain runs keep the kernel count (their extra calls, such as a
 * classifier call, are not iterations).
 */
export function passKernelTurns(
  pass: PassTurnsSourceWithCalls | null | undefined,
  options?: PassTurnsOptions,
): number {
  const k = pass?.metadata?.kernelIterations;
  const base = typeof k === "number" && Number.isFinite(k) ? k : 1;
  const calls = pass?.metadata?.llmCalls;
  // A pass that paused at a gate has also made a call its `iteration` has not counted.
  const paused = pass?.metadata?.awaitingApprovalFor !== undefined || pass?.metadata?.awaitingInteractionFor !== undefined;
  // A pass whose last think proposed a tool batch that was dropped (the kernel's
  // `pending_batch` rule) made a model call that `iteration` never counted.
  const dropped = pass?.steps?.some((s) => stepIsPendingBatch(s.metadata)) === true;
  const hasCalls = typeof calls === "number" && Number.isFinite(calls);
  if (!hasCalls) return base;
  if (options?.resumed === true || paused) return Math.max(base, calls);
  // A dropped batch is exactly one model call beyond `iteration`; the pass's other
  // calls (classifier, plan, critique, synthesis) are not iterations, so cap at base + 1.
  return dropped ? Math.max(base, Math.min(calls, base + 1)) : base;
}

/** The run's iterations so far, or undefined before any pass was counted. */
export function readRunKernelTurns(
  metadata: Readonly<Record<string, unknown>> | undefined,
): number | undefined {
  const value = metadata?.[RUN_KERNEL_TURNS_KEY];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * The metadata patch a pass site spreads into the context it returns:
 *
 *   metadata: { ...ctx.metadata, reasoningResult: r,
 *               ...addedRunKernelTurns(ctx.metadata, r) }
 *
 * The primary pass starts the count (no prior value); every later pass adds to it.
 */
export function addedRunKernelTurns(
  ctxMetadata: Readonly<Record<string, unknown>> | undefined,
  pass: PassTurnsSourceWithCalls | null | undefined,
  options?: PassTurnsOptions,
): Readonly<Record<string, number>> {
  return { [RUN_KERNEL_TURNS_KEY]: (readRunKernelTurns(ctxMetadata) ?? 0) + passKernelTurns(pass, options) };
}
