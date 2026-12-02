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

/** One pass's iterations: its kernel count, or 1 when no kernel ran it. */
export function passKernelTurns(pass: PassTurnsSource | null | undefined): number {
  const k = pass?.metadata?.kernelIterations;
  return typeof k === "number" && Number.isFinite(k) ? k : 1;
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
  pass: PassTurnsSource | null | undefined,
): Readonly<Record<string, number>> {
  return { [RUN_KERNEL_TURNS_KEY]: (readRunKernelTurns(ctxMetadata) ?? 0) + passKernelTurns(pass) };
}
