/**
 * Wording and search for the run Inspector's Tool surface tab. The rows come from ui-core
 * `foldToolSurface` (the kernel's `ToolSurfaceResolvedEmitted` event); this puts each kernel
 * reason in plain words and filters the rows.
 */
import type { ToolSurfaceRow } from "@reactive-agents/ui-core";

const REASON_TEXT: readonly (readonly [RegExp, string])[] = [
  [/^forbidden-by-contract/, "The run's contract forbids this tool."],
  [/^offer precondition/, "Not offered yet: a precondition for offering it is not met."],
  [/^nothing to discover/, "Nothing to discover: every permitted tool is already visible."],
  [/^nothing to recall yet/, "Nothing to recall yet: no tool has run."],
  [/^abstain is offered after/, "Abstain is offered after the first iteration."],
  [/^final-answer not offered yet/, "final-answer is held back while required tools are still pending."],
  [/^pinned tool no longer registered/, "A tool pinned for this run is no longer registered."],
  [/^shed on the pinning turn/, "Dropped on the first iteration because the context window is too small."],
  [/^listed in the tool index/, "Named in the tool index only. A call by name loads its full schema on the next iteration."],
  [/^past the /, "No room left in the tool index: it is not listed, but a call by name still resolves."],
  [/^pressure-critical/, "Context pressure is critical: only final-answer is offered."],
  [/^lazy-undisclosed/, "Not disclosed yet: the harness reveals a tool once the task requires it or the agent uses or discovers it."],
  [/^classification-pruned/, "Pruned for this task: it is not required or relevant, and the agent was not allowed it by name."],
  [/^recall-overflow gate/, "Recall is withheld until the context window holds a recallable key."],
  [/^harness-scope tool is off the native tool list/, "A harness control tool: with native tool calling it rides the response shape, not the tool list."],
  [/^withheld by plan posture/, "The plan posture withholds it while the plan is built or reviewed."],
];

/**
 * A kernel surface reason in plain words. A `visible: ...` reason is already a sentence, so only its
 * prefix goes; an unknown `hidden: ...` reason comes back as recorded.
 */
export function toolSurfaceReasonText(reason: string): string {
  const body = reason.replace(/^(hidden|visible): /, "");
  if (reason.startsWith("visible: ")) return body;
  if (reason.startsWith("hidden: ")) {
    for (const [pattern, text] of REASON_TEXT) if (pattern.test(body)) return text;
  }
  return reason;
}

/** The rows whose tool name or reason (as recorded or in plain words) contains `query`, ignoring case; a blank query keeps every row. */
export function filterToolSurface(rows: readonly ToolSurfaceRow[], query: string): readonly ToolSurfaceRow[] {
  const q = query.trim().toLowerCase();
  if (q === "") return rows;
  return rows.filter((r) => `${r.name} ${r.reason} ${toolSurfaceReasonText(r.reason)}`.toLowerCase().includes(q));
}
