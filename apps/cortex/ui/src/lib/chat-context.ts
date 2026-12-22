import type { ChatContext, ChatTurn } from "./stores/chat-store.js";

/** Newest context-window reading across a conversation, so the ring keeps showing it while idle or mid-run. */
export function latestContext(turns: readonly ChatTurn[]): ChatContext | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    const c = turns[i]?.context;
    if (c) return c;
  }
  return undefined;
}

/**
 * Keep the turn's peak prompt context during live streaming so a tiny final
 * wrap-up / `tools-withheld` pass never wipes the header meter down to a few
 * hundred tokens. Resets when `compacted` is true (mid-turn compaction shrunk history).
 */
export function preferPeakContext(
  previous: ChatContext | undefined,
  next: ChatContext,
  compacted = false,
): ChatContext {
  if (!previous || compacted) return next;
  return next.tokensUsed >= previous.tokensUsed ? next : previous;
}

/**
 * Adopt freshly fetched server turns without losing a live reading the server
 * has not persisted (older rows, or a stream that ended before the write):
 * when none of the new turns carries one, the previous reading rides on the last assistant turn.
 */
export function carryContext(
  previous: readonly ChatTurn[],
  next: readonly ChatTurn[],
  opts: { readonly afterCompaction?: boolean } = {},
): ChatTurn[] {
  let out = [...next];
  // After a compaction the server sends the estimate for the kept transcript. A reading from
  // before it describes history that no longer exists, so nothing from before should ride along.
  if (opts.afterCompaction) return out;
  const idx = out.map((t) => t.role).lastIndexOf("assistant");
  if (idx < 0) return out;
  if (!latestContext(out)) {
    const kept = latestContext(previous);
    if (kept) out = out.map((t, i) => (i === idx ? { ...t, context: kept } : t));
  }
  // Preserve settled in-turn compaction metadata across an ordinary post-stream refresh when the
  // server row did not carry one (e.g. older row or pre-flush), without overwriting server data.
  const prevIdx = previous.map((t) => t.role).lastIndexOf("assistant");
  const prevCompaction = prevIdx >= 0 ? previous[prevIdx]?.compaction : undefined;
  if (prevCompaction && prevCompaction.phase !== "idle" && out[idx]?.compaction === undefined) {
    out = out.map((t, i) => (i === idx ? { ...t, compaction: { ...prevCompaction, phase: "done" } } : t));
  }
  return out;
}
