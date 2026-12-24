/** Newest tool results `observationMasking` keeps verbatim by default. */
export const DEFAULT_KEEP_RECENT_TOOL_RESULTS = 4;

/** Older tool results at or under this many chars stay unmasked by default. */
export const DEFAULT_MIN_CHARS_TO_MASK = 400;

/** Default masking cadence: every pass masks everything older than the keep window. */
export const DEFAULT_MASKING_CADENCE = "immediate" as const;

/** Default `batched` cadence stride: the masked prefix grows in steps of this many results. */
export const DEFAULT_BATCH_STRIDE = 4;

/** Default minimum size (chars) for an aged result to spill to disk. */
export const DEFAULT_SPILLOVER_MIN_CHARS = 2000;

/** Default code points kept at each end (head and tail) of a spilled result's inline preview. */
export const DEFAULT_SPILLOVER_PREVIEW_CHARS = 300;

/** Restorable spillover for aged tool results (see {@link ObservationMaskingConfig.spillover}). */
export interface ObservationSpilloverConfig {
  readonly enabled: boolean;
  /** Aged results at or under this many chars keep the one-line mask. Default {@link DEFAULT_SPILLOVER_MIN_CHARS}. */
  readonly minChars?: number;
  /** Code points kept at each end of the inline preview. Default {@link DEFAULT_SPILLOVER_PREVIEW_CHARS}. */
  readonly previewChars?: number;
}

/** Harness switch `observationMasking` (see `HarnessConfig.observationMasking`). */
export interface ObservationMaskingConfig {
  readonly enabled: boolean;
  /** Newest executed tool results kept verbatim. Default {@link DEFAULT_KEEP_RECENT_TOOL_RESULTS}. */
  readonly keepRecentToolResults?: number;
  /** Older results at or under this many chars stay as they are. Default {@link DEFAULT_MIN_CHARS_TO_MASK}. */
  readonly minCharsToMask?: number;
  /**
   * `immediate` (default): each pass masks every result older than the keep window.
   * `batched`: the masked set only grows every `batchStride` results, so the message
   * prefix stays byte-identical between boundaries (stable for the provider's prompt cache).
   */
  readonly cadence?: "immediate" | "batched";
  /** `batched` only: masked prefix grows in steps of this many results (whole, at least 1). Default {@link DEFAULT_BATCH_STRIDE}. */
  readonly batchStride?: number;
  /**
   * Opt-in restorable spillover. An aged result longer than `minChars` is written to
   * `<baseDir>/.rax/runs/<runId>/obs/<seq>.txt` and its inline copy becomes a head+tail
   * preview naming that path. Absent or `enabled: false`: the one-line mask.
   */
  readonly spillover?: ObservationSpilloverConfig;
}

/** The resolved spillover switch: defaults filled. */
export type ResolvedObservationSpillover = Readonly<Required<ObservationSpilloverConfig>>;

/**
 * The resolved switch: defaults filled, present on a `ResolvedHarness` only when
 * enabled. `spillover` is present only when its own `enabled` is `true`.
 */
export type ResolvedObservationMasking = Readonly<Required<Omit<ObservationMaskingConfig, "spillover">>> & {
  readonly spillover?: ResolvedObservationSpillover;
};

const wholeAtLeastZero = (n: number | undefined, fallback: number): number =>
  n === undefined || !Number.isFinite(n) ? fallback : Math.max(0, Math.floor(n));

const wholeAtLeastOne = (n: number | undefined, fallback: number): number =>
  n === undefined || !Number.isFinite(n) ? fallback : Math.max(1, Math.floor(n));

/** Resolve the switch; `undefined` (spread nothing) unless `enabled` is `true`. */
export function resolveObservationMasking(
  config: ObservationMaskingConfig | undefined,
): ResolvedObservationMasking | undefined {
  if (config?.enabled !== true) return undefined;
  const spill = config.spillover;
  return Object.freeze({
    enabled: true,
    keepRecentToolResults: wholeAtLeastZero(config.keepRecentToolResults, DEFAULT_KEEP_RECENT_TOOL_RESULTS),
    minCharsToMask: wholeAtLeastZero(config.minCharsToMask, DEFAULT_MIN_CHARS_TO_MASK),
    cadence: config.cadence === "batched" ? ("batched" as const) : DEFAULT_MASKING_CADENCE,
    batchStride: wholeAtLeastOne(config.batchStride, DEFAULT_BATCH_STRIDE),
    ...(spill?.enabled === true
      ? {
          spillover: Object.freeze({
            enabled: true,
            minChars: wholeAtLeastZero(spill.minChars, DEFAULT_SPILLOVER_MIN_CHARS),
            previewChars: wholeAtLeastOne(spill.previewChars, DEFAULT_SPILLOVER_PREVIEW_CHARS),
          }),
        }
      : {}),
  });
}
