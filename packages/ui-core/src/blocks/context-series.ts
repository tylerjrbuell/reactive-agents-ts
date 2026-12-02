import type { ContextSectionId } from "../context/context-attribution.js";

/**
 * The CSS custom property that colours one context section in the charts: `--ra-ctx-system`,
 * `--ra-ctx-tool-results`, and so on (documented in the binding's `styles.css`, light and dark
 * sets). Colour is never the only channel: every slice is also named in the legend, the ranked
 * list and the table.
 */
export const CONTEXT_SERIES_VAR: Readonly<Record<ContextSectionId, string>> = {
  system: "--ra-ctx-system",
  guidance: "--ra-ctx-guidance",
  skills: "--ra-ctx-skills",
  memory: "--ra-ctx-memory",
  tools: "--ra-ctx-tools",
  history: "--ra-ctx-history",
  toolResults: "--ra-ctx-tool-results",
  modelTurns: "--ra-ctx-model-turns",
  other: "--ra-ctx-other",
};

/** `var(--ra-ctx-...)` for a section, for an inline `fill`, `stroke` or `background`. */
export function contextSeriesColor(id: ContextSectionId): string {
  return `var(${CONTEXT_SERIES_VAR[id]})`;
}
