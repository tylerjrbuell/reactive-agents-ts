/**
 * The kernel's iteration budget default and its single read accessor.
 *
 * `KernelMeta.maxIterations` is optional; every kernel capability that needs
 * a number goes through `maxIterationsOf` so the default lives in one place.
 */

/** Iteration budget a run gets when `meta.maxIterations` is absent. */
export const DEFAULT_MAX_ITERATIONS = 10;

/**
 * Read the iteration budget from kernel meta.
 *
 * @param meta - kernel meta (or any object carrying an optional `maxIterations`)
 * @param fallback - value when absent; defaults to {@link DEFAULT_MAX_ITERATIONS}
 */
export function maxIterationsOf(
  meta: { readonly maxIterations?: number } | undefined,
  fallback: number = DEFAULT_MAX_ITERATIONS,
): number {
  return meta?.maxIterations ?? fallback;
}
