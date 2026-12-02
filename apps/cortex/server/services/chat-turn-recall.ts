/**
 * Memories a chat turn's run RECALLED into its context, from what the run
 * reported: its `MemoryRecalled` events (one per non-empty tier at bootstrap, plus
 * later search or tool recalls). {@link recordRecallActivity} keeps them per run so
 * the stream path can store them on the turn trace (`trace.recalled`, ui-core
 * `RecalledMemoryView[]`); ui-core `foldRecalledMemories` reads them, Cortex does
 * not re-derive. A run that reported no `MemoryRecalled` has no `recalled` on its
 * trace, which the Context tab words as "not reported".
 */
import type { AgentEvent } from "@reactive-agents/core";
import { foldRecalledMemories, memoryRecalledOf, type MemoryRecalledLike, type RecalledMemoryView } from "@reactive-agents/ui-core";
import type { SubscribableAgent } from "./chat-ingest.js";
import type { StoredTurnTrace } from "./chat-turn-trace.js";

/** Runs remembered per session; older ones are dropped first. */
const MAX_RUNS = 32;

/** Recall activity of one chat session's runs. */
export interface RecallActivityLog {
  /** The run's recalled memories, or `undefined` when it reported no `MemoryRecalled`. */
  readonly recalledOf: (runId: string | undefined) => RecalledMemoryView[] | undefined;
  /** How many distinct memories recall ignored for the run (claims about tool access), or `undefined` when none. */
  readonly claimsFilteredOf: (runId: string | undefined) => ClaimsFilteredCounts | undefined;
}

/** Event type of the memory layer's claim filter (`MemoryCapabilityClaimsFiltered`, a `Custom` AgentEvent). */
const CLAIMS_FILTERED_TYPE = "MemoryCapabilityClaimsFiltered";

/** Distinct memories ignored in a run, split by kind (the UI's `ClaimsFilteredCounts`). */
export interface ClaimsFilteredCounts {
  readonly semantic: number;
  readonly episodic: number;
}

const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Subscribe `agent`; returns the log and its unsubscribe. */
export async function recordRecallActivity(
  agent: SubscribableAgent,
): Promise<{ readonly log: RecallActivityLog; readonly unsubscribe: () => void }> {
  const runs = new Map<string, MemoryRecalledLike[]>();
  const filtered = new Map<string, { semantic: Set<string>; episodic: Set<string> }>();
  const unsubscribe = await agent.subscribe((event: AgentEvent) => {
    if (event._tag === "Custom" && event.type === CLAIMS_FILTERED_TYPE) {
      const p = typeof event.payload === "object" && event.payload !== null ? (event.payload as Record<string, unknown>) : {};
      const taskId = typeof p["taskId"] === "string" ? p["taskId"] : undefined;
      if (taskId === undefined) return;
      const sets = filtered.get(taskId) ?? { semantic: new Set<string>(), episodic: new Set<string>() };
      for (const id of ids(p["semanticIds"])) sets.semantic.add(id);
      for (const id of ids(p["episodeIds"])) sets.episodic.add(id);
      filtered.set(taskId, sets);
      if (filtered.size > MAX_RUNS) filtered.delete(filtered.keys().next().value!);
      return;
    }
    if (event._tag !== "MemoryRecalled") return;
    const recalled = memoryRecalledOf(event);
    if (!recalled) return;
    const list = runs.get(event.taskId) ?? [];
    list.push(recalled);
    runs.set(event.taskId, list);
    if (runs.size > MAX_RUNS) runs.delete(runs.keys().next().value!);
  });
  return {
    log: {
      recalledOf: (runId) => {
        const events = runId === undefined ? undefined : runs.get(runId);
        return events ? foldRecalledMemories(events) : undefined;
      },
      claimsFilteredOf: (runId) => {
        const sets = runId === undefined ? undefined : filtered.get(runId);
        return sets && sets.semantic.size + sets.episodic.size > 0 ? { semantic: sets.semantic.size, episodic: sets.episodic.size } : undefined;
      },
    },
    unsubscribe,
  };
}

/**
 * Attach the run's recalled memories, and the count of memories recall ignored, to a turn trace;
 * the trace unchanged when the run reported neither.
 */
export function withTurnRecall(
  trace: StoredTurnTrace | undefined,
  recalled: readonly RecalledMemoryView[] | undefined,
  claimsFiltered?: ClaimsFilteredCounts,
): StoredTurnTrace | undefined {
  if (!recalled && !claimsFiltered) return trace;
  return {
    ...(trace ?? { reasoningSteps: [], toolCalls: [] }),
    ...(recalled ? { recalled: [...recalled] } : {}),
    ...(claimsFiltered ? { claimsFiltered } : {}),
  };
}
