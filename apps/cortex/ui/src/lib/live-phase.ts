/**
 * Truthful live runtime phase telemetry derived purely from live EventBus / SSE stream events.
 *
 * Replaces generic `"Thinking..."` spinner copy with concrete lifecycle phases:
 * - `Thinking` (the default: no more specific phase is known)
 * - `Loading model` (display only: a local Ollama call with nothing back yet, {@link isModelLoadWait})
 * - `Prefetching inputs` (`input-prefetch` guard / phase / tool)
 * - `Calling <tool>` (active tool invocation; clamped to 1 line in the UI)
 * - `Repairing tool call` (reactive prose-tool repair / exit-gate repair)
 * - `Refused by policy` (`failureKind === "refused"` or policy-refusal error/phase)
 * - `Verifying checks` (terminal check / verifier / finalize phase)
 */
import type { UiStreamEvent } from "@reactive-agents/ui-core";
import type { ChatTurn } from "./stores/chat-types.js";

/** Canonical live runtime phase kinds surfaced in the chat transcript. */
export type LivePhaseKind =
  | "thinking"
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

const THINKING: LivePhaseState = {
  kind: "thinking",
  label: "Thinking",
  tone: "running",
};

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
  return THINKING;
}

/**
 * True while a local Ollama call is out and this turn has received no model output:
 * the one case where the UI may say the model is loading (the stream has no load
 * signal; Ollama loads models on demand). Remote providers never qualify.
 */
export function isModelLoadWait(
  turn: Pick<ChatTurn, "provider" | "awaitingModelSince" | "content" | "liveText" | "toolCalls" | "reasoningSteps" | "usage">,
): boolean {
  return (
    turn.provider === "ollama" &&
    turn.awaitingModelSince !== undefined &&
    !turn.content &&
    !turn.liveText &&
    !turn.toolCalls?.length &&
    turn.usage === undefined &&
    // Iteration progress alone creates empty steps: only text counts.
    !turn.reasoningSteps?.some((s) => s.thought || s.thinking || s.narration)
  );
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
        return THINKING;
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
        return THINKING;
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
 * With no more specific phase: the strategy's phase label, else `Loading model`
 * when `modelLoading` ({@link isModelLoadWait}), else `Thinking`.
 */
export function displayLivePhaseOf(
  livePhase: LivePhaseState | undefined,
  strategyPhaseLabel: string | undefined,
  modelLoading = false,
): LivePhaseState {
  if (livePhase && livePhase.kind !== "thinking") return livePhase;
  if (strategyPhaseLabel && strategyPhaseLabel.trim().length > 0) {
    return { kind: "thinking", label: strategyPhaseLabel.trim(), tone: "running" };
  }
  return modelLoading ? LOADING_MODEL : THINKING;
}
