/**
 * Truthful live runtime phase telemetry derived purely from live EventBus / SSE stream events.
 *
 * Replaces generic `"Thinking..."` spinner copy with concrete lifecycle phases:
 * - `Loading model` (initial state before first token/event, or waiting on model load)
 * - `Prefetching inputs` (`input-prefetch` guard / phase / tool)
 * - `Calling <tool>` (active tool invocation; clamped to 1 line in the UI)
 * - `Repairing tool call` (reactive prose-tool repair / exit-gate repair)
 * - `Refused by policy` (`failureKind === "refused"` or policy-refusal error/phase)
 * - `Verifying checks` (terminal check / verifier / finalize phase)
 */
import type { UiStreamEvent } from "@reactive-agents/ui-core";

/** Canonical live runtime phase kinds surfaced in the chat transcript. */
export type LivePhaseKind =
  | "loading-model"
  | "prefetching-inputs"
  | "calling-tool"
  | "repairing-tool-call"
  | "refused-by-policy"
  | "verifying-checks";

/** Semantic tone for the live phase pill. */
export type LivePhaseTone = "running" | "warn" | "bad";

/** Live phase state carried on a streaming `ChatTurn`. */
export interface LivePhaseState {
  readonly kind: LivePhaseKind;
  readonly label: string;
  /** Active tool name when `kind === "calling-tool"`. */
  readonly toolName?: string;
  readonly tone: LivePhaseTone;
}

const LOADING_MODEL: LivePhaseState = {
  kind: "loading-model",
  label: "Loading model",
  tone: "running",
};

const PREFETCHING_INPUTS: LivePhaseState = {
  kind: "prefetching-inputs",
  label: "Prefetching inputs",
  tone: "running",
};

const REPAIRING_TOOL_CALL: LivePhaseState = {
  kind: "repairing-tool-call",
  label: "Repairing tool call",
  tone: "warn",
};

const REFUSED_BY_POLICY: LivePhaseState = {
  kind: "refused-by-policy",
  label: "Refused by policy",
  tone: "bad",
};

const VERIFYING_CHECKS: LivePhaseState = {
  kind: "verifying-checks",
  label: "Verifying checks",
  tone: "running",
};

/** Initial live phase when a turn starts streaming before any tokens or tool calls arrive. */
export function initialLivePhase(): LivePhaseState {
  return LOADING_MODEL;
}

function classifyPhaseName(raw: string): LivePhaseState | undefined {
  const s = raw.trim().toLowerCase();
  if (s.length === 0) return undefined;
  if (s.includes("prefetch")) return PREFETCHING_INPUTS;
  if (s.includes("refus") || s.includes("policy")) return REFUSED_BY_POLICY;
  if (s.includes("repair") || s.includes("prose-tool") || s.includes("heal") || s.includes("patch") || s.includes("retry")) {
    return REPAIRING_TOOL_CALL;
  }
  if (s.includes("verify") || s.includes("verifier") || s.includes("check") || s.includes("finaliz") || s.includes("exit-gate")) {
    return VERIFYING_CHECKS;
  }
  if (s.includes("load") || s.includes("bootstrap") || s.includes("model")) return LOADING_MODEL;
  return undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function failureKindOf(event: unknown): string | undefined {
  return isRecord(event) && typeof event.failureKind === "string" ? event.failureKind : undefined;
}

/**
 * Pure reducer folding one live `UiStreamEvent` into the turn's current {@link LivePhaseState}.
 */
export function reduceLivePhase(prev: LivePhaseState, event: UiStreamEvent): LivePhaseState {
  switch (event._tag) {
    case "PhaseStarted": {
      return classifyPhaseName(event.phase) ?? prev;
    }
    case "PhaseCompleted": {
      const done = classifyPhaseName(event.phase);
      if (done && done.kind === prev.kind && prev.kind !== "refused-by-policy") {
        return LOADING_MODEL;
      }
      return prev;
    }
    case "ToolCallStarted": {
      const name = event.toolName.trim();
      if (/prefetch/i.test(name)) return PREFETCHING_INPUTS;
      if (name.length === 0) return prev;
      return {
        kind: "calling-tool",
        label: `Calling ${name}`,
        toolName: name,
        tone: "running",
      };
    }
    case "ToolCallCompleted": {
      const failureKind = failureKindOf(event);
      const err = typeof event.error === "string" ? event.error : "";
      if (
        failureKind === "refused" ||
        (event.success === false && /policy|refused|denied by policy|outside working root/i.test(err))
      ) {
        return REFUSED_BY_POLICY;
      }
      if (
        failureKind === "not-executed" ||
        (event.success === false && /repair|malformed|invalid json|parse/i.test(err))
      ) {
        return REPAIRING_TOOL_CALL;
      }
      if (prev.kind === "calling-tool" && (prev.toolName === event.toolName || prev.toolName === undefined)) {
        return LOADING_MODEL;
      }
      return prev;
    }
    case "ExitGateDecision": {
      return event.decision === "repair" ? REPAIRING_TOOL_CALL : VERIFYING_CHECKS;
    }
    case "StepEvent": {
      const step = isRecord(event.step) ? event.step : undefined;
      const pass = step && typeof step.pass === "string" ? step.pass : undefined;
      if (pass) {
        const classified = classifyPhaseName(pass);
        if (classified) return classified;
      }
      return prev;
    }
    case "IterationProgress": {
      const status = typeof event.status === "string" ? event.status : "";
      const classified = classifyPhaseName(status);
      if (classified) return classified;
      return prev;
    }
    default:
      return prev;
  }
}

/**
 * Resolve the truthful live phase to display on a streaming turn in `ChatTranscript.svelte`.
 * Falls back to `Loading model` when no more specific phase is active.
 */
export function displayLivePhaseOf(
  livePhase: LivePhaseState | undefined,
  strategyPhaseLabel: string | undefined,
): LivePhaseState {
  if (livePhase && livePhase.kind !== "loading-model") return livePhase;
  if (strategyPhaseLabel && strategyPhaseLabel.trim().length > 0) {
    return { kind: "loading-model", label: strategyPhaseLabel.trim(), tone: "running" };
  }
  return livePhase ?? LOADING_MODEL;
}
