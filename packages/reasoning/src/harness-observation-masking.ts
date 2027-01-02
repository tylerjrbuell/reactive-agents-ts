/** Accepted for compatibility, no effect (see {@link ObservationMaskingConfig}). */
export interface ObservationSpilloverConfig {
  readonly enabled: boolean;
  readonly minChars?: number;
  readonly previewChars?: number;
}

/**
 * Accepted for compatibility, no effect since 0.25: a tool result is sized once,
 * when it arrives, and is never rewritten in the conversation. An oversize one
 * is saved to `.rax/runs/<runId>/obs/` at that moment.
 */
export interface ObservationMaskingConfig {
  readonly enabled: boolean;
  readonly keepRecentToolResults?: number;
  readonly minCharsToMask?: number;
  readonly cadence?: "immediate" | "batched";
  readonly batchStride?: number;
  readonly minPromptTokensToMask?: number;
  readonly pressureThreshold?: number;
  readonly spillover?: ObservationSpilloverConfig;
}
