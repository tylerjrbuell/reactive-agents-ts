/**
 * Shared constants for the composable kernel.
 *
 * Single source of truth for meta-tool names and other kernel-wide constants.
 * Every kernel phase, guard, and utility MUST import from here instead of
 * defining their own copy.
 */

/**
 * Meta-tool names (tools handled inline by the harness rather than
 * dispatched to ToolService; not "real work" for completion detection,
 * deliverable assembly, or loop detection) and the harness pseudo tool names
 * stamped on injected observation steps (guard redirects, quality-check
 * nudges, legitimacy verdicts via `makeObservationResult("<pseudo>", …)`;
 * grounding checks (F1 grounded-terminal invariant) and failure-streak
 * detection (F3) MUST ignore them: a `system`/success:true quality nudge would
 * otherwise count as a "successful substantive tool call" and mask an
 * ungrounded run).
 *
 * Defined in @reactive-agents/core (contracts/action-grounding.ts) so the
 * kernel's action-grounding gate and rax-diagnose read one copy;
 * re-exported here for kernel consumers.
 */
export { META_TOOLS, HARNESS_PSEUDO_TOOLS } from "@reactive-agents/core";

/**
 * META tools that MUTATE tracked run state (a plan checklist, a checkpoint
 * note, loaded skill set). A successful call whose result differs from the
 * tool's previous result changed that state, and the progress arbiter credits
 * it as progress (design law #5): bookkeeping or loading distinct skills that
 * moves the run forward is not thrash. Read-only META tools (brief, pulse,
 * find, recall, ...) are NOT here. Data, not logic: add a state-mutating meta
 * tool here and the arbiter follows.
 */
export const STATE_TRACKING_META_TOOLS = new Set(["todo", "checkpoint", "activate-skill", "recall"]) as ReadonlySet<string>;

/**
 * `frameworkInstrumentation` tag act.ts stamps on the observation step of a
 * guard-blocked call (repeat/duplicate warnings, availability refusals). The
 * step keeps the REAL tool name, but its content is harness-authored, so the
 * ledger projection marks the tool-result `harnessAuthored` and the progress
 * arbiter classifies it NON-PROGRESS (design law 5).
 */
export const GUARD_OBSERVATION_TAG = "harness-guard";

/**
 * Intervention actor (and guard-fired name) of a think-phase tool-gate refusal
 * (decide/tool-call-refusals.ts). A step whose intervention carries it answers
 * a call that never ran: failure counters skip it (`isFailedToolObservation`).
 */
export const TOOL_GATE_ACTOR = "tool-gate";

/**
 * Introspection-only meta-tools subject to consecutive-call dedup detection.
 * Defined in @reactive-agents/core (contracts/action-grounding.ts) next to
 * META_TOOLS; re-exported here for kernel consumers.
 */
export { INTROSPECTION_META_TOOLS } from "@reactive-agents/core";

/**
 * Strategies whose thoughts are scored by the kernel observer.
 *
 * Defined in @reactive-agents/core (entropy-sensor-tag.ts) so the runtime
 * engine and reactive-intelligence can consult the same set without a
 * dependency cycle; re-exported here for kernel-adjacent consumers.
 */
export {
  KERNEL_INLINE_ENTROPY_STRATEGIES,
  scoresEntropyInline,
} from "@reactive-agents/core";

/** The tool that rides with any delegation tool on the surface (the companion rule in `resolveToolSurface`). */
export const DELEGATION_COMPANION = "manage-agents";

/** Returns true when the tool is a delegation adapter (spawn-agent, spawn-agents, agent-*). */
export function isDelegationTool(toolName: string): boolean {
  return toolName === "spawn-agent" || toolName === "spawn-agents" || toolName.startsWith("agent-");
}
