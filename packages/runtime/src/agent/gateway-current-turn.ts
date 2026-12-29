/**
 * Typed current turn for gateway chat runs.
 *
 * The gateway folds episodic context and framing into one enriched instruction string
 * (`buildEnrichedInstruction`) and hands the run an event, not a task. Prior turns
 * ride the event as structured session messages ({@link stampSessionHistory}). The
 * chat manager stamps the user's actual message on the event's metadata (the
 * same carrier `outboundServer` uses); `makeExecuteEvent` reads it back onto
 * `task.metadata.currentTurn`, so intent readers see the message, not the frame.
 */
import type { TaskCurrentTurn } from "@reactive-agents/core";
import type { KernelMessage } from "@reactive-agents/reasoning";

/** Event-metadata key that carries the typed current turn. */
export const EVENT_CURRENT_TURN_KEY = "currentTurn";

/**
 * Copy of `event` with the current turn stamped on its metadata. A non-object
 * event (nothing to carry it on) is returned unchanged.
 */
export const stampCurrentTurn = (event: unknown, turn: TaskCurrentTurn): unknown => {
    if (typeof event !== "object" || event === null) return event;
    const meta = (event as { metadata?: unknown }).metadata;
    const base = typeof meta === "object" && meta !== null ? meta : {};
    return { ...event, metadata: { ...base, [EVENT_CURRENT_TURN_KEY]: turn } };
};

/** Event-metadata key that carries the structured prior turns of a chat conversation. */
export const EVENT_SESSION_HISTORY_KEY = "sessionHistory";

/**
 * Copy of `event` with the conversation's prior turns (`sessionTurn`-marked kernel
 * messages) on its metadata, so the run seeds them structurally instead of reading
 * them out of the instruction text. Empty history or a non-object event: unchanged.
 */
export const stampSessionHistory = (event: unknown, history: readonly KernelMessage[]): unknown => {
    if (history.length === 0 || typeof event !== "object" || event === null) return event;
    const meta = (event as { metadata?: unknown }).metadata;
    const base = typeof meta === "object" && meta !== null ? meta : {};
    return { ...event, metadata: { ...base, [EVENT_SESSION_HISTORY_KEY]: history } };
};

/** Prior turns stamped by {@link stampSessionHistory}; `undefined` when the event carries none. */
export const sessionHistoryFromEvent = (event: unknown): readonly KernelMessage[] | undefined => {
    const meta = (event as { metadata?: Record<string, unknown> } | null | undefined)?.metadata;
    const history = meta?.[EVENT_SESSION_HISTORY_KEY];
    return Array.isArray(history) && history.length > 0 ? (history as readonly KernelMessage[]) : undefined;
};

/** Spread-ready `{ currentTurn }` read back off an event stamped by {@link stampCurrentTurn}; `{}` otherwise. */
export const currentTurnFromEvent = (event: unknown): { currentTurn?: TaskCurrentTurn } => {
    const meta = (event as { metadata?: Record<string, unknown> } | null | undefined)?.metadata;
    const turn = meta?.[EVENT_CURRENT_TURN_KEY] as { content?: unknown; priorTurnCount?: unknown } | undefined;
    if (turn === undefined || turn === null || typeof turn.content !== "string") return {};
    return {
        currentTurn: {
            content: turn.content,
            ...(typeof turn.priorTurnCount === "number" ? { priorTurnCount: turn.priorTurnCount } : {}),
        },
    };
};
