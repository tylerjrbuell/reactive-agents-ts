import { emptyTrace } from "./trace.js";
import { systemPromptStage } from "./stages/system-prompt.js";
import { selectToolsStage } from "./stages/select-tools.js";
import { projectResultsStage } from "./stages/project-results.js";
import { observationMaskingStage } from "./stages/observation-masking.js";
import { compactHistoryStage } from "./stages/compact-history.js";
import { volatileTailStage } from "./stages/volatile-tail.js";
import { finalizeStage } from "./stages/finalize.js";
import type { AssemblyInput, AssemblyCtx, Projection } from "./assembly-ctx.js";

export type { AssemblyInput, AssemblyCtx, Projection } from "./assembly-ctx.js";

const STAGES = [
  systemPromptStage,
  selectToolsStage,
  projectResultsStage,
  observationMaskingStage,
  compactHistoryStage,
  // F10: volatile content goes AFTER history compaction (so it is never
  // compacted away) and BEFORE finalize (which reads standingSections for the
  // projection trace).
  volatileTailStage,
  finalizeStage,
];

export function project(input: AssemblyInput): Projection {
  let ctx: AssemblyCtx = {
    ...input,
    systemPrompt: "",
    messages: [],
    toolSchemas: [],
    trace: emptyTrace(input.capability),
  };
  for (const stage of STAGES) ctx = stage(ctx);
  const spilledRefs = new Map<string, string>();
  for (const m of ctx.trace.messages) {
    if (
      m.role === "tool_result" &&
      (m.projection === "preview+ref" || m.projection === "masked") &&
      m.ref !== undefined &&
      m.ref.startsWith("res_")
    ) {
      const stored = ctx.store.get(m.ref);
      if (stored !== undefined) {
        spilledRefs.set(m.ref, typeof stored.value === "string" ? stored.value : JSON.stringify(stored.value));
      }
    }
  }
  return {
    request: { systemPrompt: ctx.systemPrompt, messages: ctx.messages, tools: ctx.toolSchemas },
    trace: ctx.trace,
    ...(spilledRefs.size > 0 ? { spilledRefs } : {}),
  };
}
