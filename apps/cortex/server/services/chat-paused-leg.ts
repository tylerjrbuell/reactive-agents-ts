/**
 * The first leg of a paused chat turn. A turn that pauses on an approval gate is held, not
 * saved, so everything it streamed before the pause (tool calls, narration, strategy phases)
 * would otherwise be gone once the decision resumes it as a fresh run: the resumed turn showed
 * only the approved call and what followed. The held row keeps the leg's stream events; the
 * decision's live turn replays them first (the page draws them like any streamed event) and
 * folds them into the stored trace, so the finished turn reads as one turn. A re-pause stores
 * the accumulated events again (same run id, second gate).
 */
import type { getChatTurns } from "../db/chat-queries.js";
import type { ChatStreamEvent } from "./chat-detached-turn.js";
import { TurnTraceRecorder, type StoredTurnTrace } from "./chat-turn-trace.js";

/** The database handle, typed by the existing query modules (no new `bun:sqlite` import). */
type Database = Parameters<typeof getChatTurns>[0];

/** Most events kept for one paused turn; the newest are kept. */
export const MAX_PAUSED_LEG_EVENTS = 4_000;
/** Most serialized bytes kept for one paused turn; the oldest events are dropped to fit. */
export const MAX_PAUSED_LEG_BYTES = 1_500_000;

/** Ends a stream; never part of a leg (the pause is the end of the first leg, the resumed run ends the turn). */
export const isTerminalStreamEvent = (e: ChatStreamEvent): boolean =>
  e._tag === "StreamCompleted" || e._tag === "StreamError" || e._tag === "StreamCancelled";

/** The leg as stored JSON, or `undefined` when there is nothing to keep. Bounded by count and bytes. */
export function encodePausedLeg(events: readonly ChatStreamEvent[]): string | undefined {
  let kept = events.filter((e) => !isTerminalStreamEvent(e)).slice(-MAX_PAUSED_LEG_EVENTS);
  if (kept.length === 0) return undefined;
  let json = JSON.stringify(kept);
  while (json.length > MAX_PAUSED_LEG_BYTES && kept.length > 1) {
    kept = kept.slice(Math.ceil(kept.length / 4));
    json = JSON.stringify(kept);
  }
  return json.length > MAX_PAUSED_LEG_BYTES ? undefined : json;
}

const isStreamEvent = (v: unknown): v is ChatStreamEvent =>
  v !== null && typeof v === "object" && typeof (v as { _tag?: unknown })._tag === "string";

/** The stored leg back as events; malformed or absent storage reads as no events. Never throws. */
export function decodePausedLeg(json: string | null | undefined): readonly ChatStreamEvent[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter(isStreamEvent).filter((e) => !isTerminalStreamEvent(e)) : [];
  } catch {
    return [];
  }
}

const MAX_PAUSED_NARRATION_CHARS = 4_000;

/** Project stored `leg_events_json` into a bounded pre-pause trace + narration for paused approval cards. */
export function projectPausedLeg(legEventsJson: string | null | undefined): {
  readonly pausedTurnTrace?: StoredTurnTrace;
  readonly pausedNarration?: string;
} {
  const events = decodePausedLeg(legEventsJson);
  if (events.length === 0) return {};
  const rec = new TurnTraceRecorder();
  rec.seed(events);
  const trace = rec.finish();
  let narration = "";
  for (const ev of events) {
    if (ev._tag === "TextDelta" && typeof ev.text === "string" && narration.length < MAX_PAUSED_NARRATION_CHARS) {
      narration += ev.text;
    }
  }
  const trimmedNarration = narration.slice(0, MAX_PAUSED_NARRATION_CHARS).trim();
  const hasTrace =
    trace !== undefined &&
    ((trace.toolCalls?.length ?? 0) > 0 ||
      (trace.reasoningSteps?.length ?? 0) > 0 ||
      (trace.subAgents?.length ?? 0) > 0 ||
      trace.checklist !== undefined ||
      trace.strategyRun !== undefined);
  return {
    ...(hasTrace ? { pausedTurnTrace: trace } : {}),
    ...(trimmedNarration.length > 0 ? { pausedNarration: trimmedNarration } : {}),
  };
}

/** One tool call of a held turn. `result` is absent for the call the turn is held on. */
export interface HeldToolCall {
  readonly name: string;
  readonly args?: unknown;
  readonly result?: string;
}

/**
 * The tool calls of the session's turns held on an approval: those that succeeded before the pause,
 * then the one waiting for the decision. A held turn is not in the thread yet, so this is the only
 * record of what it did when Cortex restarts before the decision.
 */
export function heldToolCalls(db: Database, sessionId: string): HeldToolCall[] {
  const rows = db
    .prepare(`SELECT tool_name, leg_events_json FROM chat_pending_approvals WHERE session_id = ? ORDER BY created_at ASC, run_id ASC`)
    .all(sessionId) as { tool_name: string; leg_events_json: string | null }[];
  return rows.flatMap((row) => [
    ...decodePausedLeg(row.leg_events_json).flatMap((e): HeldToolCall[] =>
      e._tag === "ToolCallCompleted" && e.success
        ? [{ name: e.toolName, args: e.args, ...(e.result !== undefined ? { result: e.result } : {}) }]
        : [],
    ),
    { name: row.tool_name },
  ]);
}
