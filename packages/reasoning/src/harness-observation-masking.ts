/** Newest tool results `observationMasking` keeps verbatim by default. */
export const DEFAULT_KEEP_RECENT_TOOL_RESULTS = 2;

/** Older tool results at or under this many chars stay unmasked by default. */
export const DEFAULT_MIN_CHARS_TO_MASK = 1500;

/** Default masking cadence: coarse-epoch batched so cached prefixes stay stable between boundaries. */
export const DEFAULT_MASKING_CADENCE = "batched" as const;

/** Default `batched` cadence stride: the masked prefix grows in steps of this many results. */
export const DEFAULT_BATCH_STRIDE = 2;

/** Default prompt-token floor before masking runs when prompt caching is unavailable (local). */
export const DEFAULT_LOCAL_MIN_PROMPT_TOKENS_TO_MASK = 0;

/** Default prompt-token floor before masking runs when prompt caching is supported (cloud). */
export const DEFAULT_CLOUD_MIN_PROMPT_TOKENS_TO_MASK = 2_000;

/** Default context-window utilization threshold (55%) that triggers a coarse batched masking sweep. */
export const DEFAULT_MASKING_PRESSURE_THRESHOLD = 0.55;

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
   * `batched` (default): the masked set only grows every `batchStride` results, so the message
   * prefix stays byte-identical between boundaries (stable for the provider's prompt cache).
   * `immediate`: each pass masks every result older than the keep window.
   */
  readonly cadence?: "immediate" | "batched";
  /** `batched` only: masked prefix grows in steps of this many results (whole, at least 1). Default {@link DEFAULT_BATCH_STRIDE}. */
  readonly batchStride?: number;
  /**
   * Minimum estimated prompt tokens before masking activates. When omitted, defaults to
   * {@link DEFAULT_CLOUD_MIN_PROMPT_TOKENS_TO_MASK} (2,000) when `capability.supportsPromptCaching === true`
   * and {@link DEFAULT_LOCAL_MIN_PROMPT_TOKENS_TO_MASK} (0) otherwise.
   */
  readonly minPromptTokensToMask?: number;
  /**
   * Context-window utilization ratio in `(0, 1]` that triggers a coarse batched masking sweep.
   * Defaults to {@link DEFAULT_MASKING_PRESSURE_THRESHOLD} (0.55). Below this ratio, batched
   * masking performs zero rewrites so the prompt remains append-only with a warm KV cache.
   */
  readonly pressureThreshold?: number;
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
 * The resolved switch: defaults filled, present on a `ResolvedHarness` unless
 * explicitly disabled (`enabled: false`). `spillover` is present only when its
 * own `enabled` is `true`; `minPromptTokensToMask` is present only when set.
 */
export type ResolvedObservationMasking = Readonly<
  Required<Omit<ObservationMaskingConfig, "spillover" | "minPromptTokensToMask" | "pressureThreshold">>
> & {
  readonly minPromptTokensToMask?: number;
  readonly pressureThreshold?: number;
  readonly spillover?: ResolvedObservationSpillover;
};

const wholeAtLeastZero = (n: number | undefined, fallback: number): number =>
  n === undefined || !Number.isFinite(n) ? fallback : Math.max(0, Math.floor(n));

const wholeAtLeastOne = (n: number | undefined, fallback: number): number =>
  n === undefined || !Number.isFinite(n) ? fallback : Math.max(1, Math.floor(n));

/** Resolve the switch; defaults ON (`batched`, stride 2, keep 2) unless `enabled` is `false`. */
export function resolveObservationMasking(
  config: ObservationMaskingConfig | undefined,
  toolResultBudgetChars?: number,
): ResolvedObservationMasking | undefined {
  if (config?.enabled === false) return undefined;
  const spill = config?.spillover;
  const minPromptTokensToMask =
    config?.minPromptTokensToMask !== undefined && Number.isFinite(config.minPromptTokensToMask)
      ? Math.max(0, Math.floor(config.minPromptTokensToMask))
      : undefined;
  const pressureThreshold =
    config?.pressureThreshold !== undefined &&
    Number.isFinite(config.pressureThreshold) &&
    config.pressureThreshold > 0
      ? Math.min(1, config.pressureThreshold)
      : undefined;
  const defaultMinChars =
    toolResultBudgetChars !== undefined && Number.isFinite(toolResultBudgetChars) && toolResultBudgetChars > 0
      ? toolResultBudgetChars
      : DEFAULT_MIN_CHARS_TO_MASK;
  return Object.freeze({
    enabled: true,
    keepRecentToolResults: wholeAtLeastZero(config?.keepRecentToolResults, DEFAULT_KEEP_RECENT_TOOL_RESULTS),
    minCharsToMask: wholeAtLeastZero(config?.minCharsToMask, defaultMinChars),
    cadence: config?.cadence === "immediate" ? ("immediate" as const) : DEFAULT_MASKING_CADENCE,
    batchStride: wholeAtLeastOne(config?.batchStride, DEFAULT_BATCH_STRIDE),
    ...(minPromptTokensToMask !== undefined ? { minPromptTokensToMask } : {}),
    ...(pressureThreshold !== undefined ? { pressureThreshold } : {}),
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
