import type { ContextSectionKind } from "@reactive-agents/core";
import type { ResolvedCapability } from "./capability.js";

export interface MessageTrace {
  readonly role: string;
  readonly chars: number;
  /** `masked`: an older result replaced by a one-line pointer or a head+tail preview (`observationMasking`). */
  readonly projection?: "full" | "preview+ref" | "cleared" | "masked";
  /** R4: tool name for a tool_result message (drives the compression report). */
  readonly tool?: string;
  /** R4: full pre-projection size, so a preview+ref carries the "X→Y" it hid. */
  readonly rawChars?: number;
  /** R4: the per-result budget the projection decision was made against. */
  readonly budget?: number;
  /** R4: the result_ref this message projects — the curator-decision target. */
  readonly ref?: string;
  /**
   * Rendered whole although it exceeds `budget`: the window had room for it
   * (`result-headroom.ts`). `budget` is then the pressure floor, not a limit.
   */
  readonly headroom?: true;
}

/**
 * Compaction outcome for THIS projection (C4). Absent when the thread was under
 * budget (no compaction attempted). `droppedRefs` feeds the `compaction-marker`
 * ledger fact; `noShrinkEvent` fires when compaction ran but could not shrink
 * (everything protected) so the caller signals instead of silently no-op'ing.
 */
export interface CompactionTrace {
  readonly droppedRefs: readonly string[];
  readonly shrank: boolean;
  readonly noShrinkEvent: boolean;
  readonly droppedBlocks: number;
}

/**
 * Projection outcome for THIS render (D1 — the Projector's traceability half).
 * Emitted as the `projection-rendered` trace event by think.ts. `sections` are
 * the rendered standing-frame + evidence sections with provenance to their
 * ledger/contract refs; `refs` is the union of every ref the projector rendered
 * into the window (result_ref pointers, recall hints, handoff seqs, requirement
 * ids); `droppedRefs` mirrors compaction's dropped enumeration; `chars` is the
 * total rendered size (systemPrompt + message contents).
 */
export interface ProjectionTrace {
  readonly sections: ReadonlyArray<{ name: string; refs: readonly string[]; chars: number }>;
  readonly refs: readonly string[];
  readonly droppedRefs: readonly string[];
  readonly chars: number;
}

/**
 * A break in the tool-result pairing invariant (every tool_use answered by a
 * tool_result of the same id). Set by projectResultsStage only when one
 * happened; the kernel publishes it as a `tool-result-pairing` guard event.
 */
export interface PairingTrace {
  /** tool_use ids with no tool_result in the projected thread. */
  readonly unpairedCallIds: readonly string[];
  /**
   * Stored refs missing from the scratchpad. Their message's own content (the
   * preview with the recall key) was projected instead of the stored value.
   */
  readonly recoveredRefs: readonly string[];
}

/**
 * One part of the request, recorded where the stage builds it (context
 * attribution, §8). `text` is the part exactly as rendered, held by reference
 * so the kernel can size it; it is never emitted. `items` counts the part's
 * countable entries (skills), when it has any.
 */
export interface ContextPartTrace {
  readonly section: ContextSectionKind;
  readonly text: string;
  readonly items?: number;
}

/** One aged observation written to disk by `observationMasking.spillover`. Recorded only when the file exists. */
export interface ObservationSpillTrace {
  /** Zero-based index among executed tool results in thread order. */
  readonly obsSeq: number;
  readonly toolName: string;
  /** Run-relative path: `.rax/runs/<runId>/obs/<obsSeq>.txt`. */
  readonly path: string;
  readonly bytes: number;
  readonly chars: number;
  /** Code points kept at each end of the inline preview. */
  readonly previewChars: number;
}

export interface AssemblyTrace {
  readonly capability: ResolvedCapability;
  /** Observations spilled to disk this projection (`observationMasking.spillover`). Absent when none. */
  readonly spills?: readonly ObservationSpillTrace[];
  /** System-prompt and standing-frame parts, in build order. Absent when no stage recorded one. */
  readonly contextParts?: readonly ContextPartTrace[];
  readonly stages: ReadonlyArray<{ name: string; note: string }>;
  readonly messages: readonly MessageTrace[];
  readonly tools: readonly string[];
  /** Set only when compaction was attempted this projection (C4). */
  readonly compaction?: CompactionTrace;
  /** Set by finalizeStage (D1) — the projection's section/ref provenance. */
  readonly projection?: ProjectionTrace;
  /** Set by projectResultsStage only when the tool-result pairing broke. */
  readonly pairing?: PairingTrace;
}

export const emptyTrace = (capability: ResolvedCapability): AssemblyTrace => ({
  capability,
  stages: [],
  messages: [],
  tools: [],
});

export const recordCompaction = (t: AssemblyTrace, c: CompactionTrace): AssemblyTrace => ({
  ...t,
  compaction: c,
});

export const recordProjection = (t: AssemblyTrace, p: ProjectionTrace): AssemblyTrace => ({
  ...t,
  projection: p,
});

/** Append the request parts a stage built (empty texts are skipped). */
export const recordContextParts = (t: AssemblyTrace, parts: readonly ContextPartTrace[]): AssemblyTrace => {
  const kept = parts.filter((p) => p.text.length > 0);
  return kept.length === 0 ? t : { ...t, contextParts: [...(t.contextParts ?? []), ...kept] };
};

export const recordPairing =(t: AssemblyTrace, p: PairingTrace): AssemblyTrace => ({
  ...t,
  pairing: p,
});

export const pushStage =(t: AssemblyTrace, name: string, note: string): AssemblyTrace => ({
  ...t,
  stages: [...t.stages, { name, note }],
});

export const recordMessage = (t: AssemblyTrace, m: MessageTrace): AssemblyTrace => ({
  ...t,
  messages: [...t.messages, m],
});

export const setTools = (t: AssemblyTrace, tools: readonly string[]): AssemblyTrace => ({
  ...t,
  tools,
});
