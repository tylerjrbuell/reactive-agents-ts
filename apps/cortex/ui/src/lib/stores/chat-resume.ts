/**
 * Resuming a chat turn that kept running on the server after its page was closed or
 * reloaded. A streamed turn is detached from the connection that started it
 * (server `chat-detached-turn.ts`), so a turn waiting on an approval or a question
 * is still there when the page comes back: ask the server what is running, draw the
 * turn's two bubbles, and attach to its event stream (replayed from the start, then
 * live), which brings back the pending card and the rest of the reply. Pure helpers
 * plus one fetch; the store does the wiring.
 */
import { CORTEX_SERVER_URL } from "../constants.js";
import type { ChatTurn } from "./chat-store.js";

/** One tool call from the server's in-flight live turn snapshot. */
export interface LiveTurnToolCallSnapshotWire {
  readonly id: string;
  readonly name: string;
  readonly status: "running" | "done" | "failed";
  readonly iteration: number;
  readonly args?: unknown;
  readonly result?: string;
  readonly error?: string;
}

/** One reasoning step from the server's in-flight live turn snapshot. */
export interface LiveTurnStepSnapshotWire {
  readonly iteration: number;
  readonly thought: string;
  readonly thinking?: string;
}

/** In-memory summary of an in-flight turn's accumulated tokens, tool calls, and steps. */
export interface LiveTurnSnapshotWire {
  readonly content?: string;
  readonly tokensUsed?: number;
  readonly toolCalls?: readonly LiveTurnToolCallSnapshotWire[];
  readonly reasoningSteps?: readonly LiveTurnStepSnapshotWire[];
  readonly eventCount?: number;
}

/** What the server reports for a session's running turn. */
export interface ActiveTurnInfo {
  /** The user message the turn answers (stored with the turn only when it ends). */
  readonly message: string;
  /** Epoch ms the turn started. */
  readonly startedAt: number;
  /** True when the user prompt turn is already persisted in `cortex_chat_turns` (e.g. subagent worker drill-in). */
  readonly userTurnPersisted?: boolean;
  /** Accumulated live progress so the UI renders tokens/tool calls immediately before SSE connects. */
  readonly liveSnapshot?: LiveTurnSnapshotWire;
}

/** Parse a server active-turn payload (`GET /chat/active` or `session.activeTurn`). */
export function parseActiveTurnInfo(raw: unknown): ActiveTurnInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const body = raw as {
    active?: unknown;
    message?: unknown;
    startedAt?: unknown;
    userTurnPersisted?: unknown;
    liveSnapshot?: unknown;
  };
  if (body.active !== true || typeof body.message !== "string") return undefined;
  const snap =
    body.liveSnapshot && typeof body.liveSnapshot === "object"
      ? (body.liveSnapshot as LiveTurnSnapshotWire)
      : undefined;
  return {
    message: body.message,
    startedAt: typeof body.startedAt === "number" ? body.startedAt : Date.now(),
    ...(body.userTurnPersisted === true ? { userTurnPersisted: true } : {}),
    ...(snap ? { liveSnapshot: snap } : {}),
  };
}

/** The URL a turn's stream is sent from (POST) and attached to (GET `…/stream/active?cursor=`). */
export const chatStreamEndpoint = (sessionId: string): string =>
  `${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}/chat/stream`;

/** The attach target of {@link chatStreamEndpoint}: the session's running (or just finished) turn. */
export const ATTACH_ACTIVE_TURN = { runId: "active" } as const;

/** The session's running turn; `undefined` when none is running or the server did not say. Never throws. */
export async function fetchActiveTurn(
  sessionId: string,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<ActiveTurnInfo | undefined> {
  try {
    const res = await fetchFn(
      `${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}/chat/active`,
      signal ? { signal } : undefined,
    );
    if (!res.ok) return undefined;
    return parseActiveTurnInfo(await res.json());
  } catch {
    return undefined;
  }
}

/**
 * Whether `resumeActiveTurn` needs to insert a synthetic user bubble before the streaming
 * assistant bubble. False when the user prompt is already persisted as the trailing turn
 * (e.g. subagent worker drill-in sessions seeded on spawn).
 */
export function needsResumedUserTurn(existingTurns: readonly ChatTurn[], info: ActiveTurnInfo): boolean {
  const last = existingTurns[existingTurns.length - 1];
  if (!last || last.role !== "user") return true;
  if (info.userTurnPersisted === true) return false;
  return last.content.trim() !== info.message.trim();
}

/**
 * The two bubbles a resumed turn is drawn into: the user's message and a streaming
 * assistant turn (pre-hydrated from `info.liveSnapshot` when available so tokens and
 * tool calls render immediately on the first frame).
 */
export function resumedTurns(
  info: ActiveTurnInfo,
  now: number,
  runModel: { readonly provider?: string; readonly model?: string } = {},
): { readonly user: ChatTurn; readonly assistant: ChatTurn } {
  const snap = info.liveSnapshot;
  const snapContent = typeof snap?.content === "string" ? snap.content : "";
  const snapTools = Array.isArray(snap?.toolCalls) && snap.toolCalls.length > 0
    ? snap.toolCalls.map((c) => ({
        id: c.id,
        name: c.name,
        status: c.status,
        iteration: c.iteration,
        ...(c.args !== undefined ? { args: c.args } : {}),
        ...(c.result !== undefined ? { result: c.result } : {}),
      }))
    : undefined;
  const snapSteps = Array.isArray(snap?.reasoningSteps) && snap.reasoningSteps.length > 0
    ? snap.reasoningSteps.map((s) => ({
        iteration: s.iteration,
        maxIterations: 0,
        thought: s.thought,
        ...(s.thinking ? { thinking: s.thinking } : {}),
      }))
    : undefined;
  const hasSnapshotActivity =
    snapContent.length > 0 || (snapTools?.length ?? 0) > 0 || (snapSteps?.length ?? 0) > 0;

  return {
    user: { id: now, role: "user", content: info.message, tokensUsed: 0, ts: info.startedAt },
    assistant: {
      id: now + 1,
      role: "assistant",
      content: snapContent,
      ...(snapContent.length > 0 ? { liveText: snapContent } : {}),
      tokensUsed: typeof snap?.tokensUsed === "number" ? snap.tokensUsed : 0,
      ts: info.startedAt,
      streaming: true,
      ...(hasSnapshotActivity ? {} : { awaitingModelSince: now }),
      ...(snapTools ? { toolCalls: snapTools } : {}),
      ...(snapSteps ? { reasoningSteps: snapSteps } : {}),
      ...runModel,
    },
  };
}

/**
 * Whether the page should attach to a running turn: the server has one and this
 * page is not already streaming a turn of its own (or one it resumed).
 */
export function shouldResume(info: ActiveTurnInfo | undefined, state: { readonly sending: boolean; readonly turns: readonly ChatTurn[] }): info is ActiveTurnInfo {
  if (info === undefined || state.sending) return false;
  return !state.turns.some((t) => t.streaming === true);
}
