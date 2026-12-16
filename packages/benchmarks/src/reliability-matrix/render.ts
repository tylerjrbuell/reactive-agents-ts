// File: src/reliability-matrix/render.ts
//
// Deterministic Markdown from a receipt. Same receipt in, same bytes out: no
// clock, no environment, no iteration over unordered collections. A cell that
// was not measured renders as `pending` or `error` with its reason listed below
// the table; it is never rendered as 0%.
import {
  DEFAULT_MATRIX_MODELS,
  MATRIX_FEATURES,
  type ReliabilityCell,
  type ReliabilityMatrixReceipt,
  type ReliabilityModelSpec,
} from "./types.js";

/** Start marker of the generated block; everything to the matching end marker is machine-written. */
export const BEGIN_MARKER = "<!-- BEGIN GENERATED: reliability-matrix -->";
/** End marker of the generated block. */
export const END_MARKER = "<!-- END GENERATED: reliability-matrix -->";

const escapeCell = (text: string): string => text.replace(/\|/g, "\\|");

const cellText = (cell: ReliabilityCell | undefined): string => {
  if (cell === undefined) return "pending";
  if (cell.status === "measured" && cell.passRate !== null) {
    return `${cell.passed}/${cell.total} (${Math.round(cell.passRate * 100)}%)`;
  }
  return cell.status;
};

const findCell = (
  receipt: ReliabilityMatrixReceipt,
  model: ReliabilityModelSpec,
  featureId: string,
): ReliabilityCell | undefined => receipt.cells.find((c) => c.modelId === model.id && c.featureId === featureId);

const featureLabel = (receipt: ReliabilityMatrixReceipt, featureId: string): string =>
  receipt.features.find((f) => f.id === featureId)?.label ??
  MATRIX_FEATURES.find((f) => f.id === featureId)?.label ??
  featureId;

const renderTable = (receipt: ReliabilityMatrixReceipt): string[] => {
  const header = ["Model", "Tier", ...receipt.features.map((f) => f.label)];
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${header.map((_, i) => (i < 2 ? "---" : ":---:")).join(" | ")} |`,
  ];
  for (const model of receipt.models) {
    const row = [
      `\`${escapeCell(model.id)}\``,
      model.tier,
      ...receipt.features.map((f) => cellText(findCell(receipt, model, f.id))),
    ];
    lines.push(`| ${row.join(" | ")} |`);
  }
  return lines;
};

const renderUnmeasured = (receipt: ReliabilityMatrixReceipt): string[] => {
  const missing = receipt.cells.filter((c) => c.status !== "measured");
  if (missing.length === 0) return [];
  const lines = ["### Cells without a result", ""];
  for (const cell of missing) {
    lines.push(
      `- \`${cell.modelId}\`, ${featureLabel(receipt, cell.featureId)}: **${cell.status}**: ${cell.pendingReason ?? "no reason recorded"}`,
    );
  }
  return lines;
};

/** One line per model whose measured cells ran with a forced context-profile tier; empty when none did. */
const renderContextTier = (receipt: ReliabilityMatrixReceipt): string[] => {
  const tiers = new Map<string, Set<string>>();
  for (const cell of receipt.cells) {
    if (cell.status !== "measured" || cell.contextTier === undefined) continue;
    const set = tiers.get(cell.modelId) ?? new Set<string>();
    set.add(cell.contextTier);
    tiers.set(cell.modelId, set);
  }
  if (tiers.size === 0) return [];
  const parts = receipt.models
    .filter((m) => tiers.has(m.id))
    .map((m) => `\`${m.id}\` ${[...(tiers.get(m.id) ?? [])].sort().join(" / ")}`);
  return [
    `_Context-profile tier override for these runs: ${parts.join(", ")} (kernel think output budget follows the tier: mid 2000, large 3000, frontier 4000 tokens; models not listed used the tier detected for them)._`,
  ];
};

const renderRunIds = (receipt: ReliabilityMatrixReceipt): string[] => {
  const measured = receipt.cells.filter((c) => c.status === "measured");
  if (measured.length === 0) return [];
  const lines = ["### Run IDs", ""];
  for (const cell of measured) {
    const ids = cell.runs.map((r) => `\`${r.runId}\` ${r.passed ? "✓" : "✗"}`).join(", ");
    const sha = cell.gitSha === undefined ? undefined : `${cell.gitSha}${cell.gitDirty === true ? " + uncommitted changes" : ""}`;
    const when = [cell.measuredAt?.slice(0, 10), sha].filter((x) => x !== undefined).join(" @ ");
    lines.push(`- \`${cell.modelId}\`, ${featureLabel(receipt, cell.featureId)}${when ? ` (${when})` : ""}: ${ids}`);
  }
  return lines;
};

/**
 * The generated block: matrix table, the reason every non-result is missing,
 * and the run ids behind every measured cell. Wrapped in begin/end markers so a
 * page can be regenerated in place.
 */
export const renderReliabilityMatrixMarkdown = (receipt: ReliabilityMatrixReceipt): string => {
  const sections: string[][] = [
    [BEGIN_MARKER],
    renderTable(receipt),
    [
      `_Latest refresh ${receipt.date}, run on top of git \`${receipt.gitSha}\` (framework v${receipt.frameworkVersion}); each cell lists its own date, commit and sample size n. Refresh: \`${receipt.refreshCommand}\`._`,
    ],
    renderContextTier(receipt),
    renderUnmeasured(receipt),
    renderRunIds(receipt),
    [END_MARKER],
  ];
  return `${sections
    .filter((s) => s.length > 0)
    .map((s) => s.join("\n"))
    .join("\n\n")}\n`;
};

/**
 * Disclosure for default models that have no row in the receipt. Derived from
 * the receipt and `DEFAULT_MATRIX_MODELS`, so a regenerated page cannot lose it.
 * Empty when every default model has a row.
 */
const renderUnmeasuredModels = (receipt: ReliabilityMatrixReceipt): string => {
  const present = new Set(receipt.models.map((m) => m.id));
  const missing = DEFAULT_MATRIX_MODELS.filter((m) => !present.has(m.id));
  if (missing.length === 0) return "";
  const tiers = [...new Set(missing.map((m) => m.tier))].sort();
  const list = tiers
    .map((tier) => `${missing.filter((m) => m.tier === tier).map((m) => `\`${m.id}\``).join(", ")} (${tier})`)
    .join("; ");
  const frontierMeasured = receipt.models.filter((m) => m.tier === "frontier").map((m) => `\`${m.id}\``);
  const missingFrontier = missing.some((m) => m.tier === "frontier");
  const scope =
    missingFrontier && frontierMeasured.length > 0
      ? ` Frontier-tier numbers on this page are for the listed frontier model(s) only: ${frontierMeasured.join(", ")}.`
      : "";
  return `Not measured in this receipt: ${list}. No cells were run for them, so they have no row: absence is not a score and not a claim about those models. Hosted-model runs are paid and are made only when approved.${scope}`;
};

/** `0.20.1` becomes `0.20`: the docs `updated` field tracks the minor version. */
const minorOf = (version: string): string => version.split(".").slice(0, 2).join(".");

/**
 * The full Starlight page: frontmatter, how to read the matrix, the generated
 * block, the refresh procedure and the provenance rules. Regenerated wholesale
 * by `bench:matrix --docs-out`; edit the generator, not the page.
 */
export const renderReliabilityMatrixDocsPage = (receipt: ReliabilityMatrixReceipt): string => {
  const featureRows = receipt.features.map((f) => `- **${f.label}**: ${f.description}`).join("\n");
  const measured = receipt.cells.filter((c) => c.status === "measured").length;
  const unmeasuredModels = renderUnmeasuredModels(receipt);
  return `---
title: Model Reliability Matrix
type: explanation
description: >-
  Measured pass rates per model and feature: which Reactive Agents features hold
  on which local models, with the run ids behind every cell
sidebar:
  order: 12
topic: local-models
updated: "${minorOf(receipt.frameworkVersion)}"
related:
  - guides/local-models
  - features/local-model-performance
  - guides/ollama-tool-calling-not-working
---

<!-- Generated by packages/benchmarks (bench:matrix --docs-out). Edit the generator or refresh the receipt, not this page. -->

The same agent code runs on a local model and on a hosted one, but not every feature holds on every model. This page shows, per model and per feature, how often a deterministic task passed. Use it to choose a model, not as a ranking.

:::caution[Only measured cells carry a number]
${measured} of ${receipt.cells.length} cells in this receipt were measured. A cell marked **pending** was not run because the model or its API key was not reachable; **error** means the harness failed before the cell finished. Neither is a score of zero, and neither is a claim about the model. Each cell reads passed/n (rate), where n is the number of runs behind that cell, so small differences are noise.
:::
${unmeasuredModels === "" ? "" : `\n${unmeasuredModels}\n`}
## Reliability by model and feature

${renderReliabilityMatrixMarkdown(receipt)}
## What each column tests

${featureRows}

Every task is graded deterministically from the run's outcome (tool calls, final text, the parsed object, or the file on disk). There is no LLM judge, and each graded value is a fixture sentinel a model cannot know from training data.

## Refreshing this matrix

Run the benchmark from the repository root. It probes each model first and only runs the ones it can reach:

\`\`\`bash
${receipt.refreshCommand}
\`\`\`

Useful flags: \`--models qwen3:4b,cogito:8b\` and \`--features abstention\` run a slice and merge it into the committed receipt without disturbing other cells; \`--runs N\` sets the sample size; \`--dry-run\` prints the plan without running. A hosted model needs its API key in the environment (for example \`ANTHROPIC_API_KEY\`). The matrix is refreshed when the receipt is regenerated, not on a fixed schedule.

## Run Provenance & Run IDs

Each measured cell lists the run id of every run behind it, with the date and the commit it was measured on top of (marked when the working tree had uncommitted changes). The latest refresh ran ${receipt.date} on top of git \`${receipt.gitSha}\`. Run ids are the framework's run ids: pass \`--trace-dir\` when refreshing to keep the traces, then explain any failed run with \`rax-diagnose cause <runId|path>\`.

The source of truth is the JSON receipt committed next to the benchmark (\`packages/benchmarks/results/reliability-matrix.json\`); this page is generated from it.
`;
};
