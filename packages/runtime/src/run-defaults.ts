/**
 * Run defaults defined once for the runtime package.
 *
 * Every site that needs "the iteration cap when the builder set none" imports
 * this module instead of restating a literal, so the default cannot drift
 * between the engine config, durable resume and the event collectors.
 */

/**
 * Default per-run iteration cap (one iteration = one model call) when
 * `.withMaxIterations()` / `.withReasoning({ maxIterations })` is never called.
 * Sub-agents built by the light runtime use their own smaller default.
 */
export const DEFAULT_MAX_ITERATIONS = 10;
