import type { ActOrAnswerTally } from "@reactive-agents/reasoning";
import type { RunObservation } from "@reactive-agents/reactive-intelligence";

/** The act-or-answer fields of `RunObservation` (same names on `RunReport`). */
export type ActOrAnswerCounts = Pick<
  RunObservation,
  "noCallStallTurns" | "unforcedToolWorkTurns" | "forcedCalls" | "forcedCallsCalled" | "forcedCallsSucceeded"
>;

const TALLY_KEYS = ["noCallStalls", "unforcedToolWorkTurns", "forced", "forcedCalled", "forcedCallSucceeded"] as const;

function isTally(v: unknown): v is ActOrAnswerTally {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return TALLY_KEYS.every((k) => typeof r[k] === "number" && Number.isFinite(r[k]));
}

export function readActOrAnswerCounts(
  metadata: { readonly extensions?: Readonly<Record<string, unknown>> } | undefined,
): ActOrAnswerCounts {
  const t = metadata?.extensions?.["actOrAnswer"];
  if (!isTally(t)) return {};
  return {
    noCallStallTurns: t.noCallStalls,
    unforcedToolWorkTurns: t.unforcedToolWorkTurns,
    forcedCalls: t.forced,
    forcedCallsCalled: t.forcedCalled,
    forcedCallsSucceeded: t.forcedCallSucceeded,
  };
}
