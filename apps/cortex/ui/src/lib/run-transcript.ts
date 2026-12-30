/**
 * Pure reducer from a run's stored / live Cortex bus events (`GET /api/runs/:id/events` rows and
 * the `/ws/live` frames, both `{ ts, type, payload }`) to the same `ChatTurn` a chat or spawn-agent
 * transcript renders. It reuses ui-core's shared fold (`foldTurnTrace`, the fold the chat stream
 * and the server persist with); this module only adapts bus events to `UiStreamEvent`s and projects
 * the trace onto a turn. `SubAgentSessionSheet` (kind `run`) hydrates with `hydrateRunTranscript`
 * and then folds each live event with `foldRunTranscriptEvent`.
 */
import {
  foldTurnTrace,
  initialTurnTrace,
  isUserStopResult,
  visibleIterations,
  type RunCompletionLike,
  type TurnTraceState,
  type UiStreamEvent,
} from "@reactive-agents/ui-core";
import type { ChatTurn, ReasoningStep } from "./stores/chat-types.js";
import type { SteeringRow } from "./chat-steering.js";

/** One run event as the run store and the live socket hold it. */
export interface RunTranscriptEvent {
  readonly ts: number;
  readonly type: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

/** A guidance message sent to the run, as the transcript shows it. */
export interface RunSteerEntry {
  readonly id: string;
  readonly text: string;
  readonly ts: number;
  /** Iteration whose model call first saw the message, once the kernel reported it. */
  readonly iteration?: number;
  /** True until the server's own steer event for the same text arrives. */
  readonly optimistic?: boolean;
}

/** Folded transcript state of one run. */
export interface RunTranscriptState {
  readonly runId: string;
  readonly trace: TurnTraceState;
  /** The task the run was started with (`AgentStarted`), when it carried one. */
  readonly task?: string;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly tokensUsed: number;
  readonly error?: string;
  readonly steers: readonly RunSteerEntry[];
  readonly sawEvents: boolean;
}

/** Event names the server may use for a steer that was queued onto the run. */
const STEER_QUEUED = new Set(["UserSteeringQueued", "SteeringQueued", "RunSteered", "UserSteered", "SteerQueued", "SteerReceived"]);
const STEER_APPLIED = new Set(["UserSteeringApplied", "SteeringApplied"]);

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

const USER_STOP_REASONS = new Set([
  "user-stop",
  "user_stop",
  "user-stopped",
  "user_stopped",
  "terminate",
  "stopped",
  "cancelled",
]);

function isUserStopPayload(p: Readonly<Record<string, unknown>>): boolean {
  const terminatedBy = str(p.terminatedBy);
  const reason = str(p.reason);
  const status = str(p.status);
  if (terminatedBy !== undefined && USER_STOP_REASONS.has(terminatedBy)) return true;
  if (reason !== undefined && USER_STOP_REASONS.has(reason)) return true;
  if (status === "stopped" || status === "cancelled") return true;
  return isUserStopResult(p as RunCompletionLike);
}

/** The empty transcript of `runId`. */
export function initialRunTranscript(runId: string): RunTranscriptState {
  return { runId, trace: initialTurnTrace(), tokensUsed: 0, steers: [], sawEvents: false };
}

function textOfResult(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return undefined;
  }
}

/** Adapt one bus event to the stream events ui-core folds. Unknown types map to nothing. */
export function uiEventsOfRunEvent(e: RunTranscriptEvent): readonly UiStreamEvent[] {
  const p = e.payload;
  switch (e.type) {
    case "TextDelta": {
      const text = str(p.text) ?? str(p.delta);
      return text ? [{ _tag: "TextDelta", text }] : [];
    }
    case "IterationProgress":
    case "ReasoningIterationProgress": {
      const iteration = num(p.iteration) ?? 1;
      const tools = Array.isArray(p.toolsCalledThisStep) ? p.toolsCalledThisStep.filter((t): t is string => typeof t === "string") : undefined;
      return [{
        _tag: "IterationProgress",
        iteration,
        maxIterations: num(p.maxIterations) ?? iteration,
        status: str(p.status) ?? "running",
        ...(tools ? { toolsCalledThisStep: tools } : {}),
      }];
    }
    case "ThoughtEmitted": {
      const content = str(p.content) ?? str(p.thought);
      return content ? [{ _tag: "ThoughtEmitted", content, iteration: num(p.iteration) ?? 1 }] : [];
    }
    case "ThinkingEmitted": {
      const content = str(p.content);
      return content ? [{ _tag: "ThinkingEmitted", content, iteration: num(p.iteration) ?? 1 }] : [];
    }
    case "ReasoningStepCompleted": {
      const thought = str(p.thought) ?? str(p.reasoning);
      const step = num(p.step) ?? num(p.totalSteps) ?? 1;
      return thought ? [{ _tag: "ThoughtEmitted", content: thought, iteration: step }] : [];
    }
    case "ToolCallStarted": {
      const toolName = str(p.toolName);
      if (!toolName) return [];
      return [{ _tag: "ToolCallStarted", toolName, callId: str(p.callId) ?? `${toolName}@${e.ts}`, ...(p.args !== undefined ? { args: p.args } : {}) }];
    }
    case "ToolCallCompleted":
    case "ToolCallFailed": {
      const toolName = str(p.toolName);
      if (!toolName) return [];
      const success = e.type === "ToolCallCompleted" && p.success !== false;
      const result = textOfResult(p.result ?? p.preview);
      const error = success ? undefined : (str(p.error) ?? result ?? "Tool call failed");
      return [{
        _tag: "ToolCallCompleted",
        toolName,
        callId: str(p.callId) ?? `${toolName}@${num(p.startedAt) ?? e.ts}`,
        durationMs: num(p.durationMs) ?? 0,
        success,
        ...(p.args !== undefined ? { args: p.args } : {}),
        ...(success && result !== undefined ? { result } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(str(p.failureKind) !== undefined ? { failureKind: str(p.failureKind) } : {}),
        ...(p.resultTruncated === true ? { resultTruncated: true } : {}),
      }];
    }
    case "AgentCompleted": {
      if (p.success === false && isUserStopPayload(p)) {
        return [{
          _tag: "StreamCancelled",
          reason: str(p.reason) ?? str(p.terminatedBy) ?? "Stopped",
          iterationsCompleted: num(p.totalIterations) ?? num(p.iteration) ?? 0,
        }];
      }
      const failed = p.success === false;
      const output = str(p.output) ?? str(p.result) ?? str(p.finalAnswer) ?? "";
      return [{
        _tag: "StreamCompleted",
        output: failed ? "" : output,
        metadata: {
          ...(num(p.durationMs) !== undefined ? { duration: num(p.durationMs) } : {}),
          ...(num(p.totalTokens) !== undefined ? { tokensUsed: num(p.totalTokens) } : {}),
          ...(num(p.totalIterations) !== undefined ? { iterations: num(p.totalIterations) } : {}),
        },
        ...(failed ? { success: false, error: str(p.error) ?? "Run failed" } : {}),
      }];
    }
    case "TaskFailed":
      return [{ _tag: "StreamError", cause: str(p.error) ?? str(p.reason) ?? "Run failed" }];
    case "AgentAborted":
      if (isUserStopPayload(p)) {
        return [{ _tag: "StreamCancelled", reason: str(p.reason) ?? "Stopped", iterationsCompleted: num(p.iteration) ?? 0 }];
      }
      return [{ _tag: "StreamError", cause: str(p.error) ?? str(p.reason) ?? "Run failed" }];
    case "AgentStopped":
    case "AgentTerminated":
    case "ExecutionCancelled":
      return [{ _tag: "StreamCancelled", reason: str(p.reason) ?? "Stopped", iterationsCompleted: num(p.iteration) ?? 0 }];
    default:
      return [];
  }
}

/** Fold one run event into the transcript. Pure; events that change nothing return `state`. */
export function foldRunTranscriptEvent(state: RunTranscriptState, e: RunTranscriptEvent): RunTranscriptState {
  const p = e.payload;
  let next: RunTranscriptState = state.sawEvents ? state : { ...state, sawEvents: true };

  if (e.type === "AgentStarted") {
    const task = str(p.task) ?? str(p.prompt) ?? str(p.input);
    next = { ...next, startedAt: next.startedAt ?? e.ts, ...(task && !next.task ? { task } : {}) };
  } else if (e.type === "LLMRequestCompleted") {
    const used = num(p.tokensUsed) ?? (num(p.tokensIn) ?? 0) + (num(p.tokensOut) ?? 0);
    next = { ...next, tokensUsed: next.tokensUsed + used };
  } else if (STEER_QUEUED.has(e.type)) {
    const text = (str(p.text) ?? str(p.message) ?? "").trim();
    if (text === "") return next;
    const id = str(p.id) ?? str(p.messageId) ?? `steer-${e.ts}`;
    if (next.steers.some((s) => s.id === id && s.optimistic !== true)) return next;
    const optimistic = next.steers.findIndex((s) => s.optimistic === true && s.text === text);
    const kept = optimistic === -1 ? next.steers : next.steers.filter((_, i) => i !== optimistic);
    next = { ...next, steers: [...kept, { id, text, ts: e.ts }] };
  } else if (STEER_APPLIED.has(e.type)) {
    const id = str(p.id) ?? str(p.messageId);
    const iteration = num(p.iteration);
    if (id && iteration !== undefined) {
      const known = next.steers.some((s) => s.id === id);
      const text = str(p.text);
      next = known
        ? { ...next, steers: next.steers.map((s) => (s.id === id ? { ...s, iteration } : s)) }
        : text
          ? { ...next, steers: [...next.steers, { id, text, ts: e.ts, iteration }] }
          : next;
    }
  }

  const ui = uiEventsOfRunEvent(e);
  if (ui.length === 0) return next === state ? state : next;
  let trace = next.trace;
  for (const u of ui) trace = foldTurnTrace(trace, u);
  const terminal = ui.some((u) => u._tag === "StreamCompleted" || u._tag === "StreamError" || u._tag === "StreamCancelled");
  const cause = ui.find((u): u is Extract<UiStreamEvent, { _tag: "StreamError" }> => u._tag === "StreamError")?.cause;
  const failedCompletion = ui.find((u): u is Extract<UiStreamEvent, { _tag: "StreamCompleted" }> => u._tag === "StreamCompleted" && u.success === false);
  return {
    ...next,
    trace,
    ...(terminal ? { endedAt: e.ts } : {}),
    ...(cause !== undefined ? { error: cause } : failedCompletion?.error !== undefined ? { error: failedCompletion.error } : {}),
  };
}

/** Hydrate from stored rows (payload already parsed), oldest first. */
export function hydrateRunTranscript(runId: string, rows: readonly RunTranscriptEvent[]): RunTranscriptState {
  return rows.reduce(foldRunTranscriptEvent, initialRunTranscript(runId));
}

/** Parse the `payload` JSON text of a `GET /api/runs/:id/events` row; malformed legacy rows keep an empty payload. */
export function parseRunEventRow(row: { readonly ts: number; readonly type: string; readonly payload: unknown }): RunTranscriptEvent {
  let payload: Record<string, unknown> = {};
  if (typeof row.payload === "string") {
    try {
      const parsed: unknown = JSON.parse(row.payload);
      if (typeof parsed === "object" && parsed !== null) payload = parsed as Record<string, unknown>;
    } catch {
      payload = {};
    }
  } else if (typeof row.payload === "object" && row.payload !== null) {
    payload = row.payload as Record<string, unknown>;
  }
  return { ts: row.ts, type: row.type, payload };
}

/** Show a steer the user just sent before the server's own event arrives (replaced when it does). */
export function addOptimisticSteer(state: RunTranscriptState, text: string, ts: number): RunTranscriptState {
  const trimmed = text.trim();
  if (trimmed === "") return state;
  return { ...state, steers: [...state.steers, { id: `local-${ts}-${state.steers.length}`, text: trimmed, ts, optimistic: true }] };
}

/** Drop optimistic steers (the send failed). */
export function dropOptimisticSteers(state: RunTranscriptState): RunTranscriptState {
  return state.steers.some((s) => s.optimistic) ? { ...state, steers: state.steers.filter((s) => !s.optimistic) } : state;
}

/** Whether the run's transcript has reached a terminal event. */
export function isRunTranscriptEnded(state: RunTranscriptState): boolean {
  return state.trace.ended !== undefined;
}

/** Project the folded transcript onto the turn `ChatTranscript` renders. */
export function runTranscriptTurn(state: RunTranscriptState, opts: { readonly live: boolean; readonly now?: number } = { live: false }): ChatTurn {
  const t = state.trace;
  const split = visibleIterations(t);
  const steps: ReasoningStep[] = split.map((v) => ({
    iteration: v.iteration,
    maxIterations: t.maxIterations,
    ...(v.narration ? { thought: v.narration, narration: v.narration } : {}),
    ...(v.thinking ? { thinking: v.thinking } : {}),
  }));
  const steering: SteeringRow[] = state.steers.map((s) => ({ id: s.id, iteration: s.iteration ?? t.iteration, text: s.text }));
  const ended = t.ended !== undefined;
  const streaming = opts.live && !ended;
  const failed = t.ended === "errored" || state.error !== undefined;
  const base: ChatTurn = {
    id: 1,
    role: "assistant",
    content: t.answer ?? "",
    tokensUsed: state.tokensUsed,
    ts: state.startedAt ?? 0,
    runId: state.runId,
    streaming,
    toolCalls: [...t.calls],
    reasoningSteps: steps,
    ...(streaming && t.pending !== "" ? { liveText: t.pending } : {}),
    ...(t.progressSeen ? { streamProgress: { iteration: t.iteration, maxIterations: t.maxIterations } } : {}),
    ...(steering.length > 0 ? { steering } : {}),
    ...(t.checklist !== undefined ? { checklist: t.checklist } : {}),
    ...(t.exitGate !== undefined ? { exitGate: t.exitGate } : {}),
    ...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
  };
  if (ended && t.ended === "cancelled") return { ...base, cancelled: true, incomplete: true };
  if (failed && ended) return { ...base, incomplete: true, runFailed: { ending: "failed", ...(state.error !== undefined ? { error: state.error } : {}) } };
  return base;
}
