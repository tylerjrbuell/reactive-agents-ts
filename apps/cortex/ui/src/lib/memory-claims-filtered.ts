/**
 * The Context view's note for the framework's `MemoryCapabilityClaimsFiltered` event: memory
 * recall ignored entries in which the agent claimed what it can or cannot do with its tools,
 * so a stale claim cannot override the tools the run really has. The event is a `Custom`
 * AgentEvent (`{ _tag: "Custom", type, payload: { semanticIds, episodeIds } }`); the run view
 * receives it as a message whose own `payload` is that event.
 */

/** `Custom` event type published by the memory layer (framework `CAPABILITY_CLAIMS_FILTERED_EVENT`). */
export const CAPABILITY_CLAIMS_FILTERED = "MemoryCapabilityClaimsFiltered";

/** How many distinct memories recall ignored in a run, split by kind. */
export interface ClaimsFilteredCounts {
  readonly semantic: number;
  readonly episodic: number;
}

const idsOf = (v: unknown): readonly string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** The distinct memories filtered across a run's events, or `undefined` when none was filtered. */
export function runClaimsFilteredFromLive(events: readonly { readonly type: string; readonly payload: unknown }[]): ClaimsFilteredCounts | undefined {
  const semantic = new Set<string>();
  const episodic = new Set<string>();
  for (const e of events) {
    if (e.type !== "Custom" || typeof e.payload !== "object" || e.payload === null) continue;
    const ev = e.payload as { type?: unknown; payload?: unknown };
    if (ev.type !== CAPABILITY_CLAIMS_FILTERED || typeof ev.payload !== "object" || ev.payload === null) continue;
    const p = ev.payload as { semanticIds?: unknown; episodeIds?: unknown };
    for (const id of idsOf(p.semanticIds)) semantic.add(id);
    for (const id of idsOf(p.episodeIds)) episodic.add(id);
  }
  return semantic.size + episodic.size === 0 ? undefined : { semantic: semantic.size, episodic: episodic.size };
}

/** One plain sentence for the Context view, or `null` when nothing was filtered. */
export function claimsFilteredNote(c: ClaimsFilteredCounts | undefined): string | null {
  if (!c) return null;
  const n = c.semantic + c.episodic;
  return `${n} ${n === 1 ? "memory" : "memories"} claiming tool access ${n === 1 ? "was" : "were"} ignored for this run.`;
}
