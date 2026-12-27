/** Mirrors `COMPACTED_USER_MARKER` in server/db/chat-queries.ts: the stand-in user row in front of a compaction summary. */
export const COMPACTED_USER_MARKER = "[Earlier conversation compacted]";

/** Mirrors `COMPACTION_SECTIONS` in server/services/compaction-summary.ts: the summary's section names, in order. */
export const COMPACTION_SECTIONS = [
  "Goal",
  "Decisions",
  "Facts & identifiers",
  "Files & artifacts",
  "Open questions",
  "Next steps",
] as const;

/** Mirrors `UNSTRUCTURED_SUMMARY_HEADING` (without `## `): the server's wrapper for a summary it could not match. */
const UNSTRUCTURED_HEADING = "Summary (unstructured)";

/** One `## Heading` block of a compaction summary. `heading` is "" for text before the first heading. */
export type CompactionSection = { readonly heading: string; readonly body: string };

/**
 * Mirrors `normalizeSectionHeading` in server/services/compaction-summary.ts: trimmed,
 * whitespace collapsed, lower case, trailing colons and parentheticals removed.
 */
export function normalizeSectionHeading(heading: string): string {
  let s = heading.trim().replace(/\s+/g, " ");
  for (;;) {
    const next = s.replace(/\s*:\s*$/, "").replace(/\s*\([^()]*\)\s*$/, "");
    if (next === s) break;
    s = next;
  }
  return s.toLowerCase();
}

const CANONICAL = new Map<string, string>(COMPACTION_SECTIONS.map((s) => [normalizeSectionHeading(s), s]));

/**
 * Split a compaction summary into its `## Heading` sections (the server asks for
 * Goal / Decisions / Facts & identifiers / Files & artifacts / Open questions /
 * Next steps). A heading that normalizes to one of those names shows as that name,
 * so `## Facts & identifiers (names, IDs)` reads `Facts & identifiers`. An empty
 * `Summary (unstructured)` wrapper is dropped. `null` when there is no `##` heading
 * at all, so the caller renders the plain text. `###` lines and lines inside code
 * fences are body text.
 */
export function parseCompactionSections(text: string): CompactionSection[] | null {
  const sections: { heading: string; lines: string[] }[] = [];
  let current: { heading: string; lines: string[] } = { heading: "", lines: [] };
  let inFence = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const m = !inFence ? /^##\s+(.+?)\s*$/.exec(line) : null;
    if (m) {
      sections.push(current);
      current = { heading: CANONICAL.get(normalizeSectionHeading(m[1]!)) ?? m[1]!, lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  sections.push(current);
  if (!sections.some((s) => s.heading !== "")) return null;
  const out = sections
    .map((s) => ({ heading: s.heading, body: s.lines.join("\n").trim() }))
    .filter((s) => (s.heading !== "" && s.heading !== UNSTRUCTURED_HEADING) || s.body !== "");
  return out.length > 0 ? out : null;
}

/**
 * Where the active "Compacting…" row renders: the index after the last turn (the settled
 * divider and summary replace the history there), or `null` when no compaction runs or the
 * thread is empty.
 */
export function compactingAnchorIndex(turns: readonly { role: string }[], compacting: boolean): number | null {
  return compacting && turns.length > 0 ? turns.length : null;
}

/** Index of the last user row that is a real message (not the compaction marker), or -1. */
export function lastRealUserIndex(turns: readonly { role: string; content: string }[]): number {
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]!;
    if (t.role === "user" && t.content !== COMPACTED_USER_MARKER) return i;
  }
  return -1;
}

/** Indices of compaction marker rows and of the summary row that follows each. */
export function compactionRows(turns: readonly { role: string; content: string }[]): { markers: ReadonlySet<number>; summaries: ReadonlySet<number> } {
  const markers = new Set<number>();
  const summaries = new Set<number>();
  turns.forEach((t, i) => {
    if (t.role === "user" && t.content === COMPACTED_USER_MARKER) {
      markers.add(i);
      if (turns[i + 1]?.role === "assistant") summaries.add(i + 1);
    }
  });
  return { markers, summaries };
}

/** Inline compaction indicator phase for both in-turn auto-compaction and manual `/compact`. */
export type CompactionPhase = "idle" | "compacting" | "done";

/** State rendered by `ChatCompactionIndicator` inline between pre- and post-compaction content. */
export interface CompactionState {
  readonly phase: CompactionPhase;
  /** Context token count before compaction, when known. */
  readonly tokensBefore?: number;
  /** Context token count after compaction, when known. */
  readonly tokensAfter?: number;
  /** Number of items or exchanges compacted, when known. */
  readonly count?: number;
  /** Kernel iteration where in-turn compaction ran, when applicable. */
  readonly iteration?: number;
  /** Optional reason from the kernel's `compaction-marker` ledger entry. */
  readonly reason?: string;
  /** What was preserved during compaction (e.g. `["pinned tools", "skills", "facts"]`). */
  readonly kept?: readonly string[];
}

/** Idle compaction state (renders nothing). */
export const EMPTY_COMPACTION: CompactionState = { phase: "idle" };

const validTokens = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;

/** Enter the active `compacting` phase. */
export function compactionStarted(opts?: {
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly count?: number;
  readonly iteration?: number;
  readonly reason?: string;
  readonly kept?: readonly string[];
}): CompactionState {
  const tokensBefore = validTokens(opts?.tokensBefore);
  const tokensAfter = validTokens(opts?.tokensAfter);
  const kept = opts?.kept?.filter((s) => s.trim().length > 0);
  return {
    phase: "compacting",
    ...(tokensBefore !== undefined && tokensBefore > 0 ? { tokensBefore } : {}),
    ...(tokensAfter !== undefined ? { tokensAfter } : {}),
    ...(opts?.count !== undefined && opts.count > 0 ? { count: opts.count } : {}),
    ...(opts?.iteration !== undefined ? { iteration: opts.iteration } : {}),
    ...(opts?.reason !== undefined && opts.reason.trim() !== "" ? { reason: opts.reason.trim() } : {}),
    ...(kept && kept.length > 0 ? { kept } : {}),
  };
}

/** Transition `compacting` -> `done`; a no-op when already idle. */
export function compactionFinished(
  state: CompactionState,
  opts?: {
    readonly count?: number;
    readonly tokensBefore?: number;
    readonly tokensAfter?: number;
  },
): CompactionState {
  if (state.phase !== "compacting") return state;
  const count = opts?.count ?? state.count;
  const tokensBefore = validTokens(opts?.tokensBefore) ?? state.tokensBefore;
  const tokensAfter = validTokens(opts?.tokensAfter) ?? state.tokensAfter;
  return {
    phase: "done",
    ...(tokensBefore !== undefined && tokensBefore > 0 ? { tokensBefore } : {}),
    ...(tokensAfter !== undefined ? { tokensAfter } : {}),
    ...(count !== undefined && count > 0 ? { count } : {}),
    ...(state.iteration !== undefined ? { iteration: state.iteration } : {}),
    ...(state.reason !== undefined ? { reason: state.reason } : {}),
    ...(state.kept !== undefined ? { kept: state.kept } : {}),
  };
}

/** Reset compaction state back to `idle`. */
export function compactionReset(): CompactionState {
  return EMPTY_COMPACTION;
}

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> => typeof v === "object" && v !== null;

const SETTLE_TAGS: ReadonlySet<string> = new Set([
  "TextDelta",
  "ToolCallStarted",
  "TokenUsage",
  "StreamCompleted",
  "StreamCancelled",
  "StreamError",
]);

/**
 * Fold a chat SSE event into inline compaction state.
 * A `LedgerEntry` with `entry.kind === "compaction-marker"` starts `compacting` (capturing
 * `tokensBefore` from the entry or the latest `contextTokens` reading); the first post-compaction
 * `ContextPressure` / `TokenUsage` fills `tokensAfter` and settles `compacting` -> `done` without
 * overwriting once captured.
 */
export function compactionFromStreamEvent(
  state: CompactionState,
  event: unknown,
  contextTokens?: number,
): CompactionState {
  if (!isRecord(event)) return state;
  const tag = event["_tag"];
  if (typeof tag !== "string") return state;
  if (tag === "LedgerEntry") {
    const entry = event["entry"];
    if (!isRecord(entry) || entry["kind"] !== "compaction-marker") return state;
    const dropped = Array.isArray(entry["droppedRefs"]) ? entry["droppedRefs"].length : undefined;
    const iteration = typeof entry["iteration"] === "number" ? entry["iteration"] : undefined;
    const reason = typeof entry["reason"] === "string" ? entry["reason"] : undefined;
    const entryBefore = validTokens(entry["tokensBefore"]);
    const entryAfter = validTokens(entry["tokensAfter"]);
    const before = entryBefore ?? validTokens(contextTokens);
    const keptRaw = Array.isArray(entry["kept"])
      ? entry["kept"].filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : undefined;
    const nextState = compactionStarted({
      ...(before !== undefined && before > 0 ? { tokensBefore: before } : {}),
      ...(entryAfter !== undefined ? { tokensAfter: entryAfter } : {}),
      ...(dropped !== undefined ? { count: dropped } : {}),
      ...(iteration !== undefined ? { iteration } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(keptRaw && keptRaw.length > 0 ? { kept: keptRaw } : {}),
    });
    // Pre-turn auto-compact markers already carry settled before/after token counts.
    if (reason === "auto-compact" && entryBefore !== undefined && entryAfter !== undefined) {
      return compactionFinished(nextState);
    }
    return nextState;
  }
  if (tag === "ContextPressure") {
    const used = validTokens(event["tokensUsed"]);
    if (used === undefined) return state;
    if (state.phase === "compacting") return compactionFinished(state, { tokensAfter: used });
    if (state.phase === "done" && state.tokensAfter === undefined) return { ...state, tokensAfter: used };
    return state;
  }
  if (tag === "TokenUsage") {
    const tokensIn = validTokens(event["tokensIn"]);
    const after = tokensIn !== undefined && tokensIn > 0 ? tokensIn : undefined;
    if (state.phase === "compacting") return compactionFinished(state, after !== undefined ? { tokensAfter: after } : undefined);
    if (state.phase === "done" && state.tokensAfter === undefined && after !== undefined) return { ...state, tokensAfter: after };
    return state;
  }
  if (SETTLE_TAGS.has(tag) && state.phase === "compacting") {
    return compactionFinished(state);
  }
  return state;
}

/** Compact token formatting for the inline compaction divider (`850`, `210.7k`, `10k`, `1.3M`). */
export function formatCompactionTokens(n: number): string {
  const v = Math.max(0, Math.round(n));
  if (v < 1_000) return String(v);
  if (v < 1_000_000) return `${(v / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** Concise one-line label for `ChatCompactionIndicator`. */
export function compactionLabel(state: CompactionState): string {
  if (state.phase === "idle") return "";
  const count = state.count;
  const items = count !== undefined && count > 0 ? `${count} ${count === 1 ? "item" : "items"}` : undefined;
  if (state.phase === "compacting") {
    return items ? `Compacting context (${items})…` : "Compacting context…";
  }
  const before = state.tokensBefore;
  const after = state.tokensAfter;
  if (before !== undefined && before > 0 && after !== undefined && after > 0) {
    return `Context compacted · ${formatCompactionTokens(before)} → ${formatCompactionTokens(after)} tokens`;
  }
  if (before !== undefined && before > 0 && after === 0) {
    return `Context compacted · ${formatCompactionTokens(before)} tokens saved`;
  }
  if (after !== undefined && after > 0) {
    return `Context compacted · ${formatCompactionTokens(after)} tokens`;
  }
  return items ? `Context compacted · ${items} archived` : "Context compacted";
}

/** Minimal transcript body segment shape needed to place the compaction divider by iteration. */
export type CompactionSplitSegment =
  | { readonly kind: "prose"; readonly iteration?: number }
  | {
      readonly kind: "tools";
      readonly steps?: ReadonlyArray<{ readonly iterations?: readonly number[] }>;
      readonly calls?: ReadonlyArray<{ readonly iteration?: number }>;
    };

function segmentStartIteration(seg: CompactionSplitSegment): number | undefined {
  if (seg.kind === "prose") return typeof seg.iteration === "number" ? seg.iteration : undefined;
  const stepIter = seg.steps?.[0]?.iterations?.[0];
  if (typeof stepIter === "number") return stepIter;
  const callIter = seg.calls?.[0]?.iteration;
  return typeof callIter === "number" ? callIter : undefined;
}

/**
 * Partition transcript body segments into those before and after an in-turn compaction boundary.
 * Segments with start iteration `< compaction.iteration` render above the divider; segments at or
 * after `compaction.iteration` render below it. Without an iteration, all segments stay in `before`.
 */
export function splitBodyAtCompaction<T extends CompactionSplitSegment>(
  body: readonly T[],
  compaction: CompactionState | undefined,
): { readonly before: T[]; readonly after: T[] } {
  if (!compaction || compaction.phase === "idle" || compaction.iteration === undefined) {
    return { before: [...body], after: [] };
  }
  const cut = compaction.iteration;
  const before: T[] = [];
  const after: T[] = [];
  for (const seg of body) {
    const iter = segmentStartIteration(seg);
    if (iter !== undefined && iter >= cut) after.push(seg);
    else before.push(seg);
  }
  return { before, after };
}

/**
 * Turn index where manual `/compact` will insert its separator (after the last turn by default,
 * or right before the kept tail exchanges when `keepLast > 0`), mirroring the server's `keepLast`
 * default (`0`) so the in-progress hairline lands where the settled one stays.
 */
export function manualCompactionBoundaryIndex(
  turns: readonly { readonly role: string; readonly content: string }[],
  keepLast = 0,
): number {
  const userIdx = turns.flatMap((t, i) => (t.role === "user" ? [i] : []));
  const keep = Math.max(0, keepLast);
  if (keep === 0 || userIdx.length <= keep) return turns.length;
  const boundary = userIdx[userIdx.length - keep]!;
  if (boundary <= 2 && turns[0]?.content === COMPACTED_USER_MARKER) return turns.length;
  return boundary >= 2 ? boundary : turns.length;
}

/** Default input-budget threshold (%) at which auto-compact triggers before a turn. */
export const DEFAULT_AUTO_COMPACT_THRESHOLD_PCT = 78;

/** Threshold (%) at which the pre-turn compaction nudge chip appears above the composer. */
export const DEFAULT_PRE_TURN_NUDGE_PCT = 70;

/** Default items preserved by Cortex compaction (shown in the glass-box compaction pill). */
export const DEFAULT_COMPACTION_KEPT: readonly string[] = ["pinned tools", "skills", "facts"] as const;

/**
 * Compute effective input token budget (`window - outputBudget`), mirroring server `auto-compact.ts`.
 * Reserves `maxOutputTokens` (capped at 25% of window) or 15% (capped at 4096) when unset.
 */
export function computeInputBudget(windowTokens: number, maxOutputTokens = 0): number {
  const safeWindow = Math.max(1024, Math.round(windowTokens));
  const outputReserve =
    maxOutputTokens > 0
      ? Math.min(Math.round(maxOutputTokens), Math.floor(safeWindow * 0.25))
      : Math.min(4096, Math.floor(safeWindow * 0.15));
  return Math.max(1024, safeWindow - outputReserve);
}

/** Format preserved items list as `"pinned tools, skills & facts"`. */
export function formatKeptList(kept: readonly string[] = DEFAULT_COMPACTION_KEPT): string {
  const items = kept.filter((s) => s.trim().length > 0);
  if (items.length === 0) return "pinned tools, skills & facts";
  if (items.length === 1) return items[0]!;
  return `${items.slice(0, -1).join(", ")} & ${items.at(-1)}`;
}

/**
 * Glass-box inline compaction pill label (`Compacted 24k → 8k · kept pinned tools, skills & facts`).
 * Used when `state.reason === "auto-compact"` or `state.kept` is present; falls back to `compactionLabel`.
 */
export function compactionPillLabel(state: CompactionState): string {
  if (state.phase === "idle") return "";
  if (state.phase === "compacting") return compactionLabel(state);
  const useGlassBox = state.reason === "auto-compact" || (state.kept !== undefined && state.kept.length > 0);
  if (!useGlassBox) return compactionLabel(state);
  const keptText = formatKeptList(state.kept);
  const before = state.tokensBefore;
  const after = state.tokensAfter;
  if (before !== undefined && before > 0 && after !== undefined && after >= 0) {
    return `Compacted ${formatCompactionTokens(before)} → ${formatCompactionTokens(after)} · kept ${keptText}`;
  }
  return `Compacted context · kept ${keptText}`;
}

/** View model for the pre-turn compaction nudge chip above the composer. */
export interface CompactionNudgeView {
  readonly show: boolean;
  readonly inputPct: number;
  readonly tokensUsed: number;
  readonly inputBudget: number;
  readonly label: string;
}

/**
 * Decide whether to show the pre-turn compaction nudge chip between turns:
 * active whenever context sits at >= 70% of the *input* budget (`window - outputBudget`).
 */
export function preTurnCompactionNudge(
  context: { readonly tokensUsed?: number; readonly windowTokens?: number; readonly utilizationPct?: number } | undefined,
  opts: {
    readonly sending: boolean;
    readonly compacting: boolean;
    readonly turnCount: number;
    readonly maxOutputTokens?: number;
    readonly thresholdPct?: number;
  },
): CompactionNudgeView {
  const threshold = opts.thresholdPct ?? DEFAULT_PRE_TURN_NUDGE_PCT;
  if (opts.sending || opts.compacting || opts.turnCount === 0 || !context) {
    return { show: false, inputPct: 0, tokensUsed: 0, inputBudget: 0, label: "" };
  }
  const tokensUsed = typeof context.tokensUsed === "number" && Number.isFinite(context.tokensUsed) ? Math.max(0, Math.round(context.tokensUsed)) : 0;
  const windowTokens = typeof context.windowTokens === "number" && Number.isFinite(context.windowTokens) && context.windowTokens > 0 ? context.windowTokens : undefined;
  const inputBudget = windowTokens !== undefined ? computeInputBudget(windowTokens, opts.maxOutputTokens ?? 0) : 0;
  const inputPct =
    inputBudget > 0 && tokensUsed > 0
      ? Math.round((tokensUsed / inputBudget) * 100)
      : typeof context.utilizationPct === "number" && Number.isFinite(context.utilizationPct)
        ? Math.round(context.utilizationPct)
        : 0;
  if (inputPct < threshold) {
    return { show: false, inputPct, tokensUsed, inputBudget, label: "" };
  }
  const tokensPart =
    tokensUsed > 0 && inputBudget > 0
      ? ` (${formatCompactionTokens(tokensUsed)} / ${formatCompactionTokens(inputBudget)})`
      : "";
  return {
    show: true,
    inputPct,
    tokensUsed,
    inputBudget,
    label: `Context at ${inputPct}% of input budget${tokensPart}`,
  };
}
