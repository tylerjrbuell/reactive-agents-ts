/** Newest tool results `observationMasking` keeps verbatim by default. */
export const DEFAULT_KEEP_RECENT_TOOL_RESULTS = 4;

/** Older tool results at or under this many chars stay unmasked by default. */
export const DEFAULT_MIN_CHARS_TO_MASK = 400;

/** Harness switch `observationMasking` (see `HarnessConfig.observationMasking`). */
export interface ObservationMaskingConfig {
  readonly enabled: boolean;
  /** Newest executed tool results kept verbatim. Default {@link DEFAULT_KEEP_RECENT_TOOL_RESULTS}. */
  readonly keepRecentToolResults?: number;
  /** Older results at or under this many chars stay as they are. Default {@link DEFAULT_MIN_CHARS_TO_MASK}. */
  readonly minCharsToMask?: number;
}

/** The resolved switch: defaults filled, present on a `ResolvedHarness` only when enabled. */
export type ResolvedObservationMasking = Readonly<Required<ObservationMaskingConfig>>;

const wholeAtLeastZero = (n: number | undefined, fallback: number): number =>
  n === undefined || !Number.isFinite(n) ? fallback : Math.max(0, Math.floor(n));

/** Resolve the switch; `undefined` (spread nothing) unless `enabled` is `true`. */
export function resolveObservationMasking(
  config: ObservationMaskingConfig | undefined,
): ResolvedObservationMasking | undefined {
  if (config?.enabled !== true) return undefined;
  return Object.freeze({
    enabled: true,
    keepRecentToolResults: wholeAtLeastZero(config.keepRecentToolResults, DEFAULT_KEEP_RECENT_TOOL_RESULTS),
    minCharsToMask: wholeAtLeastZero(config.minCharsToMask, DEFAULT_MIN_CHARS_TO_MASK),
  });
}
