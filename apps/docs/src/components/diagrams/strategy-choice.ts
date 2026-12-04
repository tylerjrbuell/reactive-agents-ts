/**
 * Choosing a strategy: the decision tree of guides/choosing-strategies.
 *
 * Sources (read 2026-12-03):
 *   - strategy names: the registry in
 *     packages/reasoning/src/services/strategy-registry.ts ("reactive" is the
 *     ReAct strategy and the default, "blueprint", "plan-execute-reflect",
 *     "reflexion", "tree-of-thought", "adaptive");
 *   - `enableStrategySwitching`: packages/runtime/src/reasoning-options-schema.ts
 *     (opt-in, default false);
 *   - `agent.chat()` has a direct path for a plain reply:
 *     packages/runtime/src/chat/engine.ts.
 * A list, not a flow: the rows are alternatives, so there are no arrows
 * between them.
 */
import { arrow, box, defs, label, type SvgArt } from "./svg";
import type { TextForm } from "./text";

export interface StrategyRow {
  /** Task shape, as the reader meets it. */
  readonly when: string;
  /** Second line under the task shape (wide drawing). */
  readonly detail: string;
  /** What to use. */
  readonly use: string;
  /** The option that selects it. */
  readonly option: string;
  readonly isDefault?: boolean;
}

export const STRATEGY_ROWS: readonly StrategyRow[] = [
  { when: "Plain question, no tools", detail: "one reply, nothing to plan", use: "agent.chat()", option: "direct path for a plain reply" },
  { when: "Multi-step task with tools", detail: "general work, the common case", use: "ReAct", option: "the default: .withReasoning()", isDefault: true },
  { when: "Whole plan known up front", detail: "static pipelines, multi-file output", use: "Blueprint", option: 'defaultStrategy: "blueprint"' },
  { when: "Plan must adapt mid-course", detail: "react to results, retry on failure", use: "Plan-Execute-Reflect", option: 'defaultStrategy: "plan-execute-reflect"' },
  { when: "Accuracy matters most", detail: "quality-critical, factual answers", use: "Reflexion", option: 'defaultStrategy: "reflexion"' },
  { when: "Creative or ambiguous problem", detail: "explore several lines of thought", use: "Tree-of-Thought", option: 'defaultStrategy: "tree-of-thought"' },
  { when: "Task type varies per subtask", detail: "mixed workload", use: "Adaptive", option: 'defaultStrategy: "adaptive"' },
  { when: "Unknown complexity, may get stuck", detail: "switch when the loop stalls", use: "Strategy switching", option: "enableStrategySwitching: true" },
];

function wide(): SvgArt {
  const uid = "scw";
  const out: string[] = [defs(uid, 760, 510)];
  out.push(label(16, 22, "What are you running?"), label(408, 22, "Use"));
  STRATEGY_ROWS.forEach((r, i) => {
    const y = 36 + i * 58;
    out.push(box(16, y, 330, 48, { title: r.when, sub: r.detail }));
    out.push(arrow(uid, `M347 ${y + 24}H405`));
    out.push(box(408, y, 336, 48, { title: r.use, sub: r.option, kind: r.isDefault ? "accent" : "box" }));
  });
  return { w: 760, h: 510, body: out.join("") };
}

function narrow(): SvgArt {
  const uid = "scn";
  const out: string[] = [defs(uid, 330, 680)];
  out.push(label(8, 18, "Match your task to a row"));
  STRATEGY_ROWS.forEach((r, i) => {
    const y = 28 + i * 80;
    out.push(box(4, y, 322, 70, { title: r.use, sub: [r.when, r.option], kind: r.isDefault ? "accent" : "box" }));
  });
  return { w: 330, h: 680, body: out.join("") };
}

export const strategyChoice = {
  name: "strategy-choice",
  title: "Choosing a reasoning strategy",
  desc:
    "A list of task shapes, each paired with the strategy to use: " +
    STRATEGY_ROWS.map((r) => `${r.when.toLowerCase()}: ${r.use}`).join("; ") +
    ". ReAct is the default.",
  caption: "Match the task to a row. ReAct is the default; Adaptive picks per task when the workload varies.",
  motion: false,
  wide,
  narrow,
  text: {
    intro: "Pick the row that matches the task:",
    items: STRATEGY_ROWS.map((r) => `${r.when} (${r.detail}): ${r.use} (${r.option}).`),
  } satisfies TextForm,
};
