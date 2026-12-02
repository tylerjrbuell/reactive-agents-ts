/** Every visible string of the context components, so a host can translate or reword them. Pass any subset as `labels`. */
export interface ContextLabels {
  /** `ContextGauge` heading when a real window reading exists. */
  gaugeWindow: string;
  /** `ContextGauge` heading when it is showing iteration progress instead. */
  gaugeProgress: string;
  /** `ContextGauge` text when nothing has been reported. */
  gaugeEmpty: string;
  /** `ContextGauge` token count: `{n}` is replaced. */
  gaugeTokens: string;
  /** `ContextGauge` free tokens: `{n}` is replaced. */
  gaugeAvailable: string;
  /** `ContextGauge` progress line: `{i}` and `{max}` are replaced. */
  gaugeIterationOf: string;
  /** `ContextGauge` note when it shows iteration progress. */
  gaugeFallbackNote: string;
  /** Badge: every number rests on recorded counts. */
  recorded: string;
  /** Badge: some slices are estimated. */
  partlyEstimated: string;
  /** Badge: every number is an estimate. */
  estimated: string;
  /** Tooltip for the `recorded` badge. */
  recordedWhy: string;
  /** Tooltip for the `partly estimated` badge. */
  mixedWhy: string;
  /** Tooltip for the `estimated` badge. */
  estimatedWhy: string;
  /** Shown when a call has no attributable text. */
  nothingAttributed: string;
  /** Row value when a slice was never recorded. */
  notRecorded: string;
  /** Tooltip for a `not recorded` row that carries no note of its own. */
  notRecordedWhy: string;
  showTable: string;
  tableCaption: string;
  /** Chart label ("Context size per model call"). */
  chartLabel: string;
  /** Chart axis, left end: followed by the iteration number. */
  iteration: string;
  /** Chart axis centre when the window is known: followed by nothing, the size is prepended by the component. */
  windowKnown: string;
  /** Chart axis centre when it is not. */
  windowUnknown: string;
  /** `ContextFindings` severity words. */
  critical: string;
  warning: string;
  note: string;
  /** `ContextFindings` per-row action. */
  inspect: string;
  showFewer: string;
  /** "Show all N findings": `{n}` is replaced. */
  showAll: string;
  findingsLabel: string;
}

/** Replace each `{name}` in a label template with its value (a missing name becomes empty text). */
export function fillLabel(template: string, values: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{(\w+)\}/g, (_, k: string) => String(values[k] ?? ""));
}

/** English defaults for {@link ContextLabels}. */
export const DEFAULT_CONTEXT_LABELS: ContextLabels = {
  gaugeWindow: "Context window",
  gaugeProgress: "Iteration progress",
  gaugeEmpty: "No context pressure reported yet. The framework reports it as the window fills.",
  gaugeTokens: "{n} tokens",
  gaugeAvailable: "{n} available",
  gaugeIterationOf: "Iteration {i} of {max}",
  gaugeFallbackNote: "No context window reading: shown as iteration progress",
  recorded: "recorded",
  partlyEstimated: "partly estimated",
  estimated: "estimated",
  recordedWhy: "Section sizes were recorded for this call and scaled so the slices add up to the input tokens the provider reported. Providers report one input count per call, never one per section.",
  mixedWhy: "Some slices rest on recorded sizes and some only on a characters-per-token estimate. Slices marked ~ are estimated.",
  estimatedWhy: "This trace has no per-section sizes, so these numbers are estimated from the recorded text at about 4 characters per token.",
  nothingAttributed: "No text was recorded for this call, so nothing can be attributed.",
  notRecorded: "not recorded",
  notRecordedWhy: "Not recorded in this trace.",
  showTable: "Show as a table",
  tableCaption: "Context window by section",
  chartLabel: "Context size per model call",
  iteration: "iteration",
  windowKnown: "dashed line: {size} token window",
  windowUnknown: "window size unknown: absolute tokens",
  critical: "Critical",
  warning: "Warning",
  note: "Note",
  inspect: "Inspect call",
  showFewer: "Show fewer",
  showAll: "Show all {n} findings",
  findingsLabel: "Context findings",
};
