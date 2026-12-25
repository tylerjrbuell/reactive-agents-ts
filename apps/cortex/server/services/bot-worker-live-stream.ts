/**
 * Live streaming projection for runtime subagent workers (`cortex_bot_workers`).
 *
 * Bridges live subagent events (`TextDelta`, `ThoughtEmitted`, `ReasoningStepCompleted`,
 * `ToolCallStarted`, `ToolCallCompleted`, `ToolCallFailed`, `LLMRequestCompleted`,
 * `IterationProgress`, `StreamCompleted`) into:
 * 1. The worker's `DetachedTurn` buffer (`GET /api/chat/sessions/:id/chat/stream/active`
 *    + `GET /api/chat/sessions/:id` live snapshot) so clicking into a running subagent
 *    mid-run immediately hydrates all accumulated tokens, tool calls, and work steps
 *    and continues streaming live.
 * 2. Live WebSocket frames (`cortex.chat.stream`) broadcast on the Cortex desk bridge
 *    keyed by `worker.sessionId`.
 * 3. Rich persisted trace metadata (`reasoningSteps` + `toolCalls`) returned on settlement
 *    so `cortex_chat_turns` preserves the full transcript after completion.
 */
import type { Context } from "effect";
import { Effect } from "effect";
import { clipToolResultText } from "@reactive-agents/ui-core";
import type { CortexEventBridge } from "./event-bridge.js";
import type { ChatStreamEvent, DetachedTurn, DetachedTurns } from "./chat-detached-turn.js";
import { asOptionalString } from "./autonomics-config.js";
import { CORTEX_DESK_LIVE_AGENT_ID, type CortexLiveMessage } from "../types.js";

/** Live WebSocket message `type` for bridged worker chat stream frames. */
export const CORTEX_CHAT_STREAM_TYPE = "cortex.chat.stream";

const MAX_TRACKED_CALLS = 128;
const STORED_TOOL_RESULT_CAP = 2_000;

export interface RecordedWorkerToolCall {
  readonly id: string;
  readonly name: string;
  readonly status: "done" | "failed";
  readonly iteration: number;
  readonly args?: unknown;
  readonly result?: string;
}

export interface RecordedWorkerReasoningStep {
  readonly iteration: number;
  readonly thought: string;
  readonly thinking?: string;
}

export interface SettledLiveWorkerSummary {
  readonly accumulatedText: string;
  readonly tokensUsed: number;
  readonly toolCalls: readonly RecordedWorkerToolCall[];
  readonly reasoningSteps: readonly RecordedWorkerReasoningStep[];
}

export type BotWorkerStreamBroadcaster = (
  sessionId: string,
  subAgentId: string,
  event: ChatStreamEvent,
) => void;

interface LiveWorkerStreamEntry {
  readonly subAgentId: string;
  readonly parentBotId: string;
  readonly sessionId: string;
  task: string;
  turn: DetachedTurn | null;
  finishTurn: (() => void) | null;
  readonly seenToolStarts: Set<string>;
  readonly seenToolCompletions: Set<string>;
  readonly seenThoughts: Set<string>;
  readonly seenSteeringQueued: Set<string>;
  readonly seenSteeringApplied: Set<string>;
  readonly steeringTexts: Map<string, string>;
  textSource: "stream" | "ingest" | null;
  accumulatedText: string;
  tokensUsed: number;
  currentIteration: number;
  readonly toolCalls: RecordedWorkerToolCall[];
  readonly reasoningSteps: RecordedWorkerReasoningStep[];
  settled: boolean;
}

let installedDetachedTurns: DetachedTurns | null = null;
let installedBroadcaster: BotWorkerStreamBroadcaster | null = null;

/** Active live worker streams keyed by runtime `subAgentId`. */
const liveBySubAgent = new Map<string, LiveWorkerStreamEntry>();

/** Install (or clear with `null`) the shared `DetachedTurns` registry used by `/api/chat`. */
export function installBotWorkerDetachedTurns(turns: DetachedTurns | null): void {
  installedDetachedTurns = turns;
}

/** Install (or clear with `null`) the live WS broadcaster for worker chat stream frames. */
export function installBotWorkerStreamBroadcaster(broadcaster: BotWorkerStreamBroadcaster | null): void {
  installedBroadcaster = broadcaster;
}

/** Build a {@link BotWorkerStreamBroadcaster} backed by `CortexEventBridge`. */
export function createBridgeWorkerStreamBroadcaster(
  bridge: Context.Tag.Service<CortexEventBridge>,
): BotWorkerStreamBroadcaster {
  return (sessionId, subAgentId, event) => {
    const msg: CortexLiveMessage = {
      v: 1,
      ts: Date.now(),
      agentId: CORTEX_DESK_LIVE_AGENT_ID,
      runId: subAgentId,
      sessionId,
      source: "eventbus",
      type: CORTEX_CHAT_STREAM_TYPE,
      payload: {
        sessionId,
        subAgentId,
        event: { ...event },
      },
    };
    Effect.runFork(bridge.broadcast(CORTEX_DESK_LIVE_AGENT_ID, msg));
  };
}

/** Reset all in-memory live worker streams (intended for unit tests). */
export function resetLiveWorkerStreams(): void {
  for (const entry of liveBySubAgent.values()) {
    entry.finishTurn?.();
  }
  liveBySubAgent.clear();
}

/** Lookup the drill-in `chatSessionId` for a tracked live `subAgentId`. */
export function getLiveWorkerSessionId(subAgentId: string): string | undefined {
  return liveBySubAgent.get(subAgentId)?.sessionId;
}

/** A worker's tool result as stored text, cut to `STORED_TOOL_RESULT_CAP`. A shell result keeps its stderr and exit code. */
export function storedToolResultText(toolName: string, raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const text = typeof raw === "string" ? raw : JSON.stringify(raw);
  if (text.length <= STORED_TOOL_RESULT_CAP) return text;
  const cut = clipToolResultText(toolName, text, STORED_TOOL_RESULT_CAP);
  // Cut at the end: mark it. A shell result cut inside its sections says so itself and must end with its exit code.
  return text.startsWith(cut) ? `${cut}…` : cut;
}

function emitToWorkerTurn(entry: LiveWorkerStreamEntry, event: ChatStreamEvent): void {
  entry.turn?.push(event);
  if (installedBroadcaster) {
    try {
      installedBroadcaster(entry.sessionId, entry.subAgentId, event);
    } catch {
      /* WS broadcast must never interrupt event projection */
    }
  }
}

/**
 * Idempotently open (or attach to) a live `DetachedTurn` for a running subagent worker's
 * drill-in chat session. Safe to call from both `SubAgentSpawned`/`AgentStarted` and
 * `SubAgentActivity` without creating duplicate turns.
 */
export function openLiveWorkerStream(
  subAgentId: string,
  opts: {
    readonly parentBotId: string;
    readonly sessionId: string;
    readonly task?: string | undefined;
  },
): void {
  const existing = liveBySubAgent.get(subAgentId);
  if (existing) {
    if (opts.task && !existing.task) existing.task = opts.task;
    // If DetachedTurns was installed after spawn, lazily attach if not settled
    if (!existing.turn && !existing.settled && installedDetachedTurns) {
      const opened = installedDetachedTurns.openPush(
        existing.sessionId,
        existing.task || "Delegated subagent task",
        { userTurnPersisted: true },
      );
      existing.turn = opened.turn;
      existing.finishTurn = opened.finish;
    }
    return;
  }

  let turn: DetachedTurn | null = null;
  let finishTurn: (() => void) | null = null;
  if (installedDetachedTurns) {
    const opened = installedDetachedTurns.openPush(
      opts.sessionId,
      opts.task?.trim() || "Delegated subagent task",
      { userTurnPersisted: true },
    );
    turn = opened.turn;
    finishTurn = opened.finish;
  }

  liveBySubAgent.set(subAgentId, {
    subAgentId,
    parentBotId: opts.parentBotId,
    sessionId: opts.sessionId,
    task: opts.task?.trim() ?? "",
    turn,
    finishTurn,
    seenToolStarts: new Set(),
    seenToolCompletions: new Set(),
    seenThoughts: new Set(),
    seenSteeringQueued: new Set(),
    seenSteeringApplied: new Set(),
    steeringTexts: new Map(),
    textSource: null,
    accumulatedText: "",
    tokensUsed: 0,
    currentIteration: 1,
    toolCalls: [],
    reasoningSteps: [],
    settled: false,
  });
}

function recordToolCall(entry: LiveWorkerStreamEntry, call: RecordedWorkerToolCall): void {
  if (!entry.toolCalls.some((c) => c.id === call.id)) {
    entry.toolCalls.push(call);
    if (entry.toolCalls.length > MAX_TRACKED_CALLS) entry.toolCalls.shift();
  }
}

function recordThought(entry: LiveWorkerStreamEntry, iteration: number, thought: string, thinking?: string): boolean {
  const key = `${iteration}|${thought}|${thinking ?? ""}`;
  if (entry.seenThoughts.has(key)) return false;
  entry.seenThoughts.add(key);
  const existing = entry.reasoningSteps.find((s) => s.iteration === iteration);
  if (existing) {
    const nextThought = thought
      ? existing.thought
        ? `${existing.thought}\n${thought}`
        : thought
      : existing.thought;
    const nextThinking = thinking
      ? existing.thinking
        ? `${existing.thinking}\n${thinking}`
        : thinking
      : existing.thinking;
    const idx = entry.reasoningSteps.indexOf(existing);
    entry.reasoningSteps[idx] = {
      iteration,
      thought: nextThought,
      ...(nextThinking ? { thinking: nextThinking } : {}),
    };
  } else {
    entry.reasoningSteps.push({
      iteration,
      thought,
      ...(thinking ? { thinking } : {}),
    });
  }
  return true;
}

/**
 * Project a live subagent runtime event (from either EventBus ingest or parent
 * `SubAgentActivity` SSE stream) into the worker's live `DetachedTurn` + WS broadcast.
 */
export function pushLiveWorkerEvent(
  subAgentId: string,
  source: "stream" | "ingest",
  raw: { readonly _tag: string } & Readonly<Record<string, unknown>>,
): void {
  const entry = liveBySubAgent.get(subAgentId);
  if (!entry || entry.settled) return;

  const tag = raw._tag;

  if (tag === "TextDelta") {
    const text = typeof raw.text === "string" ? raw.text : typeof raw.delta === "string" ? raw.delta : "";
    if (!text) return;
    // Prevent duplicate token streams if both SSE SubAgentActivity and EventBus emit TextDelta
    if (entry.textSource === null) entry.textSource = source;
    if (entry.textSource !== source) return;
    entry.accumulatedText += text;
    emitToWorkerTurn(entry, { _tag: "TextDelta", text } as ChatStreamEvent);
    return;
  }

  if (tag === "IterationProgress") {
    const iteration = typeof raw.iteration === "number" && raw.iteration > 0 ? raw.iteration : entry.currentIteration;
    const maxIterations = typeof raw.maxIterations === "number" && raw.maxIterations > 0 ? raw.maxIterations : iteration;
    entry.currentIteration = iteration;
    const toolsCalledThisStep = Array.isArray(raw.toolsCalledThisStep)
      ? raw.toolsCalledThisStep.filter((t): t is string => typeof t === "string")
      : undefined;
    emitToWorkerTurn(entry, {
      _tag: "IterationProgress",
      iteration,
      maxIterations,
      status: asOptionalString(raw.status) ?? "running",
      ...(toolsCalledThisStep ? { toolsCalledThisStep } : {}),
    } as ChatStreamEvent);
    return;
  }

  if (tag === "ThoughtEmitted") {
    const content = (asOptionalString(raw.content) ?? asOptionalString(raw.thought) ?? "").trim();
    const iteration = typeof raw.iteration === "number" && raw.iteration > 0 ? raw.iteration : entry.currentIteration;
    if (!content) return;
    if (!recordThought(entry, iteration, content)) return;
    emitToWorkerTurn(entry, { _tag: "ThoughtEmitted", content, iteration } as ChatStreamEvent);
    return;
  }

  if (tag === "ThinkingEmitted") {
    const content = (asOptionalString(raw.content) ?? "").trim();
    const iteration = typeof raw.iteration === "number" && raw.iteration > 0 ? raw.iteration : entry.currentIteration;
    if (!content) return;
    if (!recordThought(entry, iteration, "", content)) return;
    emitToWorkerTurn(entry, { _tag: "ThinkingEmitted", content, iteration } as ChatStreamEvent);
    return;
  }

  if (tag === "ReasoningStepCompleted") {
    const iteration =
      typeof raw.step === "number" && raw.step > 0
        ? raw.step
        : typeof raw.totalSteps === "number" && raw.totalSteps > 0
          ? raw.totalSteps
          : entry.currentIteration;
    entry.currentIteration = Math.max(entry.currentIteration, iteration);
    const thought = (asOptionalString(raw.thought) ?? asOptionalString(raw.reasoning) ?? "").trim();
    if (thought && recordThought(entry, iteration, thought)) {
      emitToWorkerTurn(entry, { _tag: "ThoughtEmitted", content: thought, iteration } as ChatStreamEvent);
    }
    const maxIterations = typeof raw.maxIterations === "number" && raw.maxIterations > 0 ? raw.maxIterations : iteration;
    emitToWorkerTurn(entry, {
      _tag: "IterationProgress",
      iteration,
      maxIterations,
      status: "thinking",
    } as ChatStreamEvent);
    return;
  }

  if (tag === "ToolCallStarted") {
    const toolName = asOptionalString(raw.toolName);
    if (!toolName) return;
    const callId = asOptionalString(raw.callId) ?? `${toolName}-${entry.currentIteration}-${entry.seenToolStarts.size + 1}`;
    if (entry.seenToolStarts.has(callId)) return;
    entry.seenToolStarts.add(callId);
    emitToWorkerTurn(entry, {
      _tag: "ToolCallStarted",
      toolName,
      callId,
      ...(raw.args !== undefined ? { args: raw.args } : {}),
    } as ChatStreamEvent);
    return;
  }

  if (tag === "ToolCallCompleted" || tag === "ToolCallFailed") {
    const toolName = asOptionalString(raw.toolName);
    if (!toolName) return;
    const callId = asOptionalString(raw.callId) ?? `${toolName}-${entry.currentIteration}-${entry.seenToolCompletions.size + 1}`;
    if (entry.seenToolCompletions.has(callId)) return;
    entry.seenToolCompletions.add(callId);
    const success = tag === "ToolCallCompleted" && raw.success !== false;
    const iteration = typeof raw.iteration === "number" && raw.iteration > 0 ? raw.iteration : entry.currentIteration;
    const resultStr = storedToolResultText(toolName, raw.result);
    const errorStr = !success ? (asOptionalString(raw.error) ?? resultStr ?? "Tool call failed") : undefined;
    const durationMs = typeof raw.durationMs === "number" ? raw.durationMs : 0;

    recordToolCall(entry, {
      id: callId,
      name: toolName,
      status: success ? "done" : "failed",
      iteration,
      ...(raw.args !== undefined ? { args: raw.args } : {}),
      ...(resultStr !== undefined ? { result: resultStr } : errorStr !== undefined ? { result: errorStr } : {}),
    });

    emitToWorkerTurn(entry, {
      _tag: "ToolCallCompleted",
      toolName,
      callId,
      durationMs,
      success,
      ...(raw.args !== undefined ? { args: raw.args } : {}),
      ...(resultStr !== undefined ? { result: resultStr } : {}),
      ...(errorStr !== undefined ? { error: errorStr } : {}),
    } as ChatStreamEvent);
    return;
  }

  if (tag === "UserSteeringQueued") {
    const id = asOptionalString(raw.id) ?? asOptionalString(raw.messageId) ?? `steer-${Date.now()}`;
    const text = (asOptionalString(raw.text) ?? asOptionalString(raw.message) ?? "").trim();
    if (!text || entry.seenSteeringQueued.has(id)) return;
    entry.seenSteeringQueued.add(id);
    entry.steeringTexts.set(id, text);
    emitToWorkerTurn(entry, {
      _tag: "UserSteeringQueued",
      id,
      text,
    });
    return;
  }

  if (tag === "UserSteeringApplied" || tag === "SteeringApplied") {
    const id = asOptionalString(raw.id) ?? asOptionalString(raw.messageId);
    if (!id || entry.seenSteeringApplied.has(id)) return;
    entry.seenSteeringApplied.add(id);
    const iteration =
      typeof raw.iteration === "number" && raw.iteration > 0 ? raw.iteration : entry.currentIteration;
    const text = asOptionalString(raw.text) ?? entry.steeringTexts.get(id);
    emitToWorkerTurn(entry, {
      _tag: "SteeringApplied",
      id,
      iteration,
      ...(text !== undefined ? { text } : {}),
    } as ChatStreamEvent);
    return;
  }

  if (tag === "LLMRequestCompleted" || tag === "TokenUsage") {
    const tokensTotal =
      typeof raw.tokensTotal === "number"
        ? raw.tokensTotal
        : typeof raw.tokensUsed === "number"
          ? raw.tokensUsed
          : 0;
    const tokensIn = typeof raw.tokensIn === "number" ? raw.tokensIn : typeof raw.inputTokens === "number" ? raw.inputTokens : undefined;
    const tokensOut = typeof raw.tokensOut === "number" ? raw.tokensOut : typeof raw.outputTokens === "number" ? raw.outputTokens : undefined;
    const costUsd = typeof raw.costUsd === "number" ? raw.costUsd : typeof raw.estimatedCost === "number" ? raw.estimatedCost : undefined;
    if (tokensTotal > 0 || tokensIn !== undefined || tokensOut !== undefined) {
      entry.tokensUsed += tokensTotal || ((tokensIn ?? 0) + (tokensOut ?? 0));
      emitToWorkerTurn(entry, {
        _tag: "TokenUsage",
        tokensTotal: tokensTotal || ((tokensIn ?? 0) + (tokensOut ?? 0)),
        ...(tokensIn !== undefined ? { tokensIn } : {}),
        ...(tokensOut !== undefined ? { tokensOut } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
      } as ChatStreamEvent);
    }
    return;
  }
}

/**
 * Finalize a live worker stream on subagent completion/failure: pushes the terminal
 * `StreamCompleted` frame into `DetachedTurn` + WS broadcast, closes the detached turn,
 * and returns the accumulated text/toolCalls/reasoningSteps for durable DB persistence.
 */
export function settleLiveWorkerStream(
  subAgentId: string,
  opts: {
    readonly status: "completed" | "failed";
    readonly output?: string | undefined;
    readonly error?: string | undefined;
    readonly tokensUsed?: number | undefined;
    readonly costUsd?: number | undefined;
    readonly toolsUsed?: readonly string[] | undefined;
  },
): SettledLiveWorkerSummary | null {
  const entry = liveBySubAgent.get(subAgentId);
  if (!entry) return null;

  const finalOutput =
    opts.status === "failed"
      ? (opts.error?.trim() || opts.output?.trim() || entry.accumulatedText.trim() || "Subagent failed.")
      : (opts.output?.trim() || entry.accumulatedText.trim() || "Subagent completed.");
  const finalTokens = Math.max(entry.tokensUsed, opts.tokensUsed ?? 0);
  const toolSummaryNames =
    opts.toolsUsed && opts.toolsUsed.length > 0
      ? [...new Set(opts.toolsUsed)]
      : [...new Set(entry.toolCalls.map((c) => c.name))];

  if (!entry.settled) {
    entry.settled = true;
    emitToWorkerTurn(entry, {
      _tag: "StreamCompleted",
      output: finalOutput,
      success: opts.status !== "failed",
      ...(opts.status === "failed" ? { error: opts.error?.trim() || finalOutput } : {}),
      metadata: {
        duration: Math.max(0, Date.now() - (entry.turn?.startedAt ?? Date.now())),
        cost: opts.costUsd ?? 0,
        tokensUsed: finalTokens,
        stepsCount: Math.max(entry.reasoningSteps.length, entry.toolCalls.length),
      },
      ...(toolSummaryNames.length > 0
        ? { toolSummary: toolSummaryNames.map((name) => ({ name, calls: 1, avgMs: 0 })) }
        : {}),
    } as ChatStreamEvent);
    entry.finishTurn?.();
  }

  const summary: SettledLiveWorkerSummary = {
    accumulatedText: entry.accumulatedText,
    tokensUsed: finalTokens,
    toolCalls: [...entry.toolCalls],
    reasoningSteps: [...entry.reasoningSteps],
  };
  liveBySubAgent.delete(subAgentId);
  return summary;
}
