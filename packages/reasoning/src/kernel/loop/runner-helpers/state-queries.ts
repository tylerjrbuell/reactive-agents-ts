/**
 * runner-helpers/state-queries.ts — Read-only KernelState helpers used by runner.ts.
 *
 * Extracted from `kernel/loop/runner.ts` in WS-6 Phase 2. Each helper is a
 * pure read over `KernelState` (or `KernelState["steps"]`) — no mutations,
 * no orchestration. Re-exported via runner.ts for caller stability.
 */

import {
  type KernelState,
  type KernelInput,
} from "../../../kernel/state/kernel-state.js";
import { effectiveMissingRequired } from "../../../kernel/capabilities/verify/requirement-state.js";
import { isCallerExplicitRequiredTool } from "../upstream-tool-fallback.js";
import { scratchpadRecallRefRe } from "../../../assembly/ref-grammar.js";
import { resolveScratchpadValue } from "@reactive-agents/tools";
import { isFailedToolObservation } from "../../utils/observation-helpers.js";

export const STORED_TOOL_KEY_RE = /\[STORED:\s*(_tool_result_\d+)\s*\|/g;
/**
 * Keys referenced by compression hints (e.g. `recall("_tool_result_5", ...)`).
 * C3 (2026-07-08): sourced from the shared ref-grammar (scratchpad-scoped
 * variant) so this resolver tracks the ONE recall grammar. Kept as a getter
 * because the `g` flag is stateful — each caller gets a fresh RegExp.
 */
export const RECALL_TOOL_KEY_RE = scratchpadRecallRefRe();

/**
 * The input's required tools still missing from the run's evidence
 * (`state.evidence`: run-wide, seeded passes included), permanently-failed
 * tools excluded.
 */
export function missingRequiredToolsForInput(
  state: Pick<KernelState, "evidence"> & Partial<Pick<KernelState, "meta">>,
  input: KernelInput,
): readonly string[] {
  const missing = effectiveMissingRequired(
    state.evidence,
    input.requiredTools ?? [],
    input.requiredToolQuantities,
  );
  if (!missing.includes("discover-tools")) return missing;
  if (isCallerExplicitRequiredTool("discover-tools", input.taskContract, state.meta?.runContract)) {
    return missing;
  }
  if (state.evidence.substantive) {
    return missing.filter((t) => t !== "discover-tools");
  }
  return missing;
}

/**
 * When an observation is a saved-result notice, replace it with full text from the kernel
 * scratchpad so harness / output-gate paths do not hallucinate from ASCII banners only.
 */
export function resolveStoredToolObservation(
  content: string,
  scratchpad: ReadonlyMap<string, string>,
  preferredKey?: string,
): string {
  const keys = [...new Set([
    ...(preferredKey ? [preferredKey] : []),
    ...[...content.matchAll(STORED_TOOL_KEY_RE)].map((m) => m[1]!),
    ...[...content.matchAll(RECALL_TOOL_KEY_RE)].map((m) => m[1]!),
  ])];
  if (keys.length === 0) return content;
  const payloads = keys
    .map((k) => scratchpad.get(k))
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .map(resolveScratchpadValue);
  if (payloads.length === 0) return content;
  return payloads.join("\n\n---\n\n");
}

/**
 * Extract the readyToAnswer flag from the most recent pulse observation step.
 * Returns false when there is no pulse observation or the JSON cannot be parsed.
 */
export function getLastPulseReadyToAnswer(state: KernelState): boolean {
  const pulseObs = [...state.steps]
    .reverse()
    .find(
      (s) =>
        s.type === "observation" &&
        s.metadata?.observationResult?.toolName === "pulse",
    );
  if (!pulseObs) return false;
  try {
    const parsed = JSON.parse(pulseObs.content ?? "");
    return parsed?.readyToAnswer === true;
  } catch {
    return false;
  }
}

export function getLastErrors(state: KernelState): readonly string[] {
  return state.steps
    .filter(isFailedToolObservation)
    .slice(-2)
    .map(
      (s) =>
        s.metadata?.observationResult?.displayText ||
        s.content ||
        "unknown error",
    )
}
