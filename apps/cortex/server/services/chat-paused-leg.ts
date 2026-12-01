/**
 * The first leg of a paused chat turn. A turn that pauses on an approval gate is held, not
 * saved, so everything it streamed before the pause (tool calls, narration, strategy phases)
 * would otherwise be gone once the decision resumes it as a fresh run: the resumed turn showed
 * only the approved call and what followed. The held row keeps the leg's stream events; the
 * decision's live turn replays them first (the page draws them like any streamed event) and
 * folds them into the stored trace, so the finished turn reads as one turn. A re-pause stores
 * the accumulated events again (same run id, second gate).
 */
import type { ChatStreamEvent } from "./chat-detached-turn.js";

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
