/**
 * Think phase — canonical provider-request assembly seam
 * (`buildThinkProviderRequest`).
 *
 * Moved verbatim from `think.ts` (GH #219 / HS-249 decomposition). Assembles
 * the think-phase ProviderRequest via `project()` (the sole assembly path —
 * Sprint-1 A2) with display-sanitized schema names, per the doc comment
 * below. Re-exported from `think.ts` so existing import paths still resolve.
 */

import { sanitizeToolName } from "../attend/context-utils.js";
import { project, type Projection } from "../../../assembly/project.js";
import { fromKernelState } from "../../../assembly/from-kernel-state.js";
import type { ToolSchema } from "../attend/tool-formatting.js";
import type { ContextProfile } from "../../../context/context-profile.js";
import type { KernelState } from "../../../kernel/state/kernel-state.js";
import type { ResolvedHarness } from "../../../harness-config.js";
import type { RunPosture } from "@reactive-agents/core";
import type { AvailableLazyServer } from "@reactive-agents/tools";

/**
 * Assemble the think-phase ProviderRequest via the canonical project() seam.
 *
 * The system-prompt tool reference (buildToolReference / buildRules, rendered
 * inside systemPromptStage) MUST display the SAME sanitized tool name that the
 * native-FC tools array carries. Outbound, the FC array sanitizes canonical MCP
 * names (e.g. `github/list_commits` → `github_list_commits`, see the llmTools
 * map in handleThinking) to satisfy the provider name regex. If the prompt text
 * instead shows the raw slash name, weak models (qwen3:14b BENCH N=5: 0/5
 * emission on the slash name, 5/5 on the underscore) read the slash name, emit a
 * <rationale> citing it, then emit NO native call for the underscore FC name →
 * empty turn → loop to max_iterations. Fix = the prompt shows the sanitized name.
 *
 * Display-only: the canonical `promptSchemas` are mapped to fresh spread copies
 * with sanitized names ONLY for the project() `{ schemas }` arg. The caller still
 * feeds the untouched surface (resolveToolSurface's callable set) to the FC
 * array, and the inbound de-sanitization map is built from the canonical
 * schemas — so FC names and registry lookup are byte-identical to before.
 */
export function buildThinkProviderRequest(
  state: KernelState,
  profile: ContextProfile,
  systemPrompt: string,
  promptSchemas: readonly ToolSchema[],
  task: string,
  /** H1: KernelInput.priorContext — rendered by systemPromptStage (03-F1). */
  priorContext?: string,
  /**
   * The model's real tool-calling dialect (`context.toolCallingDriver.mode`).
   * Native-FC → the in-prompt tool reference is skipped (the FC `tools` array is
   * the interface). Defaults to `"text-parse"` = render, the pre-fix behaviour.
   */
  dialect: "native-fc" | "text-parse" | "none" = "text-parse",
  /** Resolved harness config for this pass (`KernelInput.harness`, Task 3). */
  harness?: ResolvedHarness,
  /**
   * D-2026-07-28-C: KernelInput.remainingGoals — rendered by
   * volatileTailStage's `goal_state` read as "Remaining steps: …".
   */
  remainingGoals?: readonly string[],
  /** This call ships with zero tool schemas (think.ts's one `shouldWithholdTools` decision). */
  toolsWithheld = false,
  /** `KernelInput.posture`; `"plan"` frames the rendered goal as plan-only. */
  posture?: RunPosture,
  /**
   * Wire tokens the tool schema allocator spent on this turn's tools array
   * (`ToolSchemaAllocation.spent`). Compaction reserves exactly this for the
   * tools; a withheld call ships none.
   */
  schemaTokens?: number,
  /** `KernelInput.currentTurnText`: the system prompt's Goal line carries only this turn when the task inlines history. */
  currentTurnText?: string,
  /**
   * This iteration's resource meter line (resource-meter-turn.ts), rendered by
   * volatileTailStage as the tail's last line. Absent ⇒ byte-identical request.
   */
  resourceMeter?: string,
  /** Run id + base directory for `observationMasking.spillover`; absent ⇒ previews carry no path. */
  spillover?: { readonly runId: string; readonly baseDir: string },
  /** Optional Turn-0 orientation context (unloaded lazy MCP servers + deferred tools flag). */
  orientationContext?: {
    readonly lazyServers?: readonly AvailableLazyServer[];
    readonly hasDeferredTools?: boolean;
  },
  /** Whether the active provider/model supports prompt caching (from `resolveCapability`). */
  supportsPromptCaching?: boolean,
): Projection {
  const sanitize = (list: readonly ToolSchema[]) =>
    list.map((ts) => ({ ...ts, name: sanitizeToolName(ts.name) }));
  // A withheld call ships zero wire tools and omits the text-parse tool reference,
  // while preserving run-level schemas/orientation for `systemPromptStage` so the
  // cached system-prompt prefix stays byte-identical on exit-gate answer turns.
  const displaySchemas = toolsWithheld ? [] : sanitize(promptSchemas);
  const withheldFromSchemas =
    toolsWithheld && promptSchemas.length > 0 ? sanitize(promptSchemas) : undefined;
  const tools = {
    schemas: displaySchemas,
    ...(withheldFromSchemas !== undefined ? { withheldFromSchemas } : {}),
    ...(schemaTokens !== undefined && !toolsWithheld ? { schemaTokens } : {}),
    ...(orientationContext?.lazyServers && orientationContext.lazyServers.length > 0
      ? { lazyServers: orientationContext.lazyServers }
      : {}),
    ...(orientationContext?.hasDeferredTools === true
      ? { hasDeferredTools: true }
      : {}),
  };
  const projected = fromKernelState(state, profile, { system: systemPrompt }, tools, task, priorContext, dialect, harness, remainingGoals, posture, currentTurnText, supportsPromptCaching);
  const metered = resourceMeter !== undefined && resourceMeter.length > 0 ? { ...projected, resourceMeter } : projected;
  const input = spillover !== undefined ? { ...metered, spillover } : metered;
  return project(toolsWithheld ? { ...input, toolsWithheld: true } : input);
}
