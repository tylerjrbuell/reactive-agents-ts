/**
 * Context pressure as a gauge reading. Reads the framework's `ContextPressure` event (the
 * harness reports it as the window fills) and, when a run has none, falls back to iteration
 * progress so a gauge never sits empty. Pure; events are the loose `{ type, payload }` shape
 * any event log can supply.
 */

/** A framework event as an event log holds it. */
export interface ContextEventLike {
  readonly type: string;
  readonly payload: Record<string, unknown>;
  readonly ts?: number;
}

/** How full the window is, in words. */
export type PressureLevel = "low" | "medium" | "high" | "critical";

/** One gauge reading. */
export interface ContextPressureReading {
  /** 0..100. */
  readonly utilizationPct: number;
  readonly level: PressureLevel;
  readonly tokensUsed: number;
  /** Tokens still free in the window; `undefined` when the reading is a fallback. */
  readonly tokensAvailable?: number | undefined;
  /** `true` when there was no `ContextPressure` event and the reading is iteration progress instead. */
  readonly isFallback: boolean;
  readonly iteration?: number | undefined;
  readonly maxIterations?: number | undefined;
}

/** The gauge's tone: loud only for the two upper levels. */
export type PressureTone = "neutral" | "warn" | "bad";

/** Tone of a level: `critical` is bad, `high` is warn, the rest neutral. */
export function pressureTone(level: PressureLevel): PressureTone {
  return level === "critical" ? "bad" : level === "high" ? "warn" : "neutral";
}

const num = (x: unknown): number | undefined => (typeof x === "number" && Number.isFinite(x) ? x : undefined);
const isLevel = (x: unknown): x is PressureLevel => x === "low" || x === "medium" || x === "high" || x === "critical";

function tokensFromPayload(p: Record<string, unknown>): number {
  const raw = p.tokensUsed;
  if (typeof raw === "number") return raw;
  if (raw && typeof raw === "object" && "total" in raw && typeof (raw as { total: unknown }).total === "number") return (raw as { total: number }).total;
  return 0;
}

/**
 * The latest `ContextPressure` reading, else iteration progress derived from request and
 * progress events, else `null` (nothing to show yet).
 */
export function contextPressureOf(events: readonly ContextEventLike[]): ContextPressureReading | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e?.type !== "ContextPressure") continue;
    const p = e.payload;
    const pct = num(p.utilizationPct) ?? 0;
    return {
      utilizationPct: pct,
      level: isLevel(p.level) ? p.level : "low",
      tokensUsed: num(p.tokensUsed) ?? 0,
      tokensAvailable: num(p.tokensAvailable),
      isFallback: false,
      iteration: num(p.iteration),
      maxIterations: num(p.maxIterations),
    };
  }
  // Fallback derived signal when explicit ContextPressure events are unavailable.
  let usedFromRequests = 0;
  let totalFromCompleted = 0;
  let iteration = 0;
  let maxIterations = 0;
  for (const e of events) {
    if (e.type === "LLMRequestCompleted") usedFromRequests += tokensFromPayload(e.payload);
    if (e.type === "ReasoningIterationProgress") {
      iteration = num(e.payload.iteration) ?? iteration;
      maxIterations = num(e.payload.maxIterations) ?? maxIterations;
    }
    // AgentCompleted and FinalAnswerProduced carry authoritative totals: the fallback when
    // per-request usage is 0 (local models often omit usage).
    if (e.type === "AgentCompleted") {
      const t = e.payload.totalTokens;
      if (typeof t === "number" && t > 0) totalFromCompleted = t;
    }
    if (e.type === "FinalAnswerProduced") {
      const t = e.payload.totalTokens;
      if (typeof t === "number" && t > totalFromCompleted) totalFromCompleted = t;
    }
  }
  const tokensUsed = usedFromRequests > 0 ? usedFromRequests : totalFromCompleted;
  if (tokensUsed <= 0 && maxIterations <= 0) return null;
  const ratio = maxIterations > 0 ? Math.min(1, iteration / maxIterations) : 0;
  const utilizationPct = Math.max(0, Math.min(100, ratio * 100));
  const level: PressureLevel = utilizationPct >= 90 ? "critical" : utilizationPct >= 75 ? "high" : utilizationPct >= 45 ? "medium" : "low";
  return { utilizationPct, level, tokensUsed, tokensAvailable: undefined, isFallback: true, iteration, maxIterations };
}

/** The window behind one `ContextPressure` reading, and whether it is only the framework's guess. */
export interface PressureWindow {
  /** Total window in tokens (`tokensUsed + tokensAvailable`). */
  readonly tokens: number;
  /** `true` when the window is the fallback guess for a model with no known window (`windowSource: "estimated"`). */
  readonly estimated: boolean;
}

/**
 * The window a `ContextPressure` reading stands on, or `undefined` when there is none worth
 * showing. A guessed (`estimated`) window that the prompt already filled is disproven (the model
 * took more than the guess), so it yields `undefined`: show tokens alone, never "100% of a guess".
 * A confirmed window is returned even when full: that is real pressure.
 */
export function pressureWindowOf(p: {
  readonly tokensUsed: number;
  readonly tokensAvailable: number;
  readonly windowSource?: string | undefined;
}): PressureWindow | undefined {
  const tokens = p.tokensUsed + p.tokensAvailable;
  if (!Number.isFinite(tokens) || tokens <= 0) return undefined;
  const estimated = p.windowSource === "estimated";
  if (estimated && p.tokensAvailable <= 0) return undefined;
  return { tokens, estimated };
}

/**
 * The model's window as the framework reported it: the latest `ContextPressure` event carries
 * `tokensUsed` and `tokensAvailable` (window minus used). `undefined` when none reported it.
 * A reading on a guessed window (`windowSource: "estimated"`) is skipped: this number is used as
 * a confirmed fallback window, and a guess must not pass as one. A call's recorded window
 * (`ContextCall.recordedWindow`) carries the guess with its `estimated` source instead.
 */
export function contextWindowOf(events: readonly ContextEventLike[]): number | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e?.type !== "ContextPressure") continue;
    if (e.payload.windowSource === "estimated") continue;
    const used = e.payload.tokensUsed;
    const avail = e.payload.tokensAvailable;
    if (typeof used === "number" && typeof avail === "number" && Number.isFinite(used + avail) && used + avail > 0) return used + avail;
  }
  return undefined;
}
