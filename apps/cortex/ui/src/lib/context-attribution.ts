// apps/cortex/ui/src/lib/context-attribution.ts
/**
 * Where the context window went. Pure and framework-free (no Svelte, no fetch),
 * built on `CallInspection` so it can move to `@reactive-agents/ui-core` unchanged.
 *
 * Three small pieces, each additive:
 * - `attributeContext(call, window?, recorded?)`: share of the window per section for one call.
 * - `contextTimeline(calls, window?, recorded?)`: one point per main call, for the per-loop chart.
 * - `contextFindings(calls, window?, recorded?)`: typed findings; a rule is one entry in `RULES`.
 *
 * HONESTY: the trace has no per-section token count today, so every number here is an
 * ESTIMATE from recorded text (`estimateTokens`, the one place to change). A section whose
 * text was never traced says `not-recorded` and carries 0 tokens; it is never invented.
 * When the framework records exact numbers, a `RecordedContextSource` returns them and the
 * very same view models flip `source` to `recorded` with no UI change.
 */
import type { CallInspection } from "./llm-call-inspection.js";
import { apportionRecorded, type RecordedWindow } from "./recorded-call-data.js";

/** Characters per token for the estimate. Rough for English; code and non-Latin text run denser (more tokens). */
export const ESTIMATE_CHARS_PER_TOKEN = 4;

/** The single token estimator: change it here and every number follows. */
export function estimateTokens(text: string | undefined): number {
  return text ? Math.ceil(text.length / ESTIMATE_CHARS_PER_TOKEN) : 0;
}

/** Window fraction at which context pressure is reported (inclusive). */
export const PRESSURE_WARN_AT = 0.8;
/** Window fraction at which context pressure is critical (inclusive). */
export const PRESSURE_CRITICAL_AT = 0.95;
/** A repeated tool result below this many estimated tokens is noise, not bloat. */
export const DUPLICATE_MIN_TOKENS = 50;
/** Wasted tokens at which a duplicate finding becomes a warning rather than info. */
export const DUPLICATE_WARN_TOKENS = 1000;
/** One tool result holding this share of the call's context is "dominant". */
export const DOMINANT_RESULT_SHARE = 0.4;
/** ...but only when it is at least this many estimated tokens. */
export const DOMINANT_RESULT_MIN_TOKENS = 1000;

/** Every section of the window, in display order. */
export type ContextSectionId = "system" | "guidance" | "skills" | "memory" | "tools" | "history" | "toolResults" | "modelTurns" | "other";

/** How a number was obtained: from recorded counts, from an estimate over recorded text, or not at all. */
export type AttributionSource = "estimated" | "recorded" | "not-recorded";

/** One slice of the window. */
export interface ContextSection {
  readonly id: ContextSectionId;
  readonly label: string;
  readonly tokens: number;
  /** Share of the attributed total, 0..1 (0 when nothing is attributed; never NaN). */
  readonly share: number;
  readonly source: AttributionSource;
  /** The tracer clipped the text behind this slice, so `tokens` is a lower bound. */
  readonly clipped: boolean;
  /** Why this slice is empty or approximate, when it is. */
  readonly note?: string | undefined;
}

/** The ids and labels, in order: single source for the donut, legend, table and timeline. */
export const CONTEXT_SECTION_LABELS: Readonly<Record<ContextSectionId, string>> = {
  system: "System prompt",
  guidance: "Injected guidance",
  skills: "Skills",
  memory: "Memory and recall",
  tools: "Tool schemas",
  history: "Conversation history",
  toolResults: "Tool results",
  modelTurns: "Model replies",
  other: "Other",
};
const ORDER = Object.keys(CONTEXT_SECTION_LABELS) as ContextSectionId[];

/** Per-section tokens a framework event carries (the adapter seam). */
export interface RecordedSection {
  readonly id: ContextSectionId;
  readonly tokens: number;
  /** `estimated` when the figure rests only on a chars-based estimate; default `recorded`. */
  readonly source?: "recorded" | "estimated" | undefined;
  readonly note?: string | undefined;
}
/** Returns exact section counts for a call, or `undefined` when none were recorded for it. */
export type RecordedContextSource = (call: CallInspection) => readonly RecordedSection[] | undefined;

/** The context of one call, attributed. */
export interface ContextAttribution {
  readonly callId: number;
  /** Sum of the sections' tokens. */
  readonly total: number;
  /** The provider's reported input tokens, when the call recorded them. */
  readonly reportedIn?: number | undefined;
  /** Tokens the window fraction is computed from: `reportedIn` when recorded, else `total`. */
  readonly used: number;
  readonly usedSource: "recorded" | "estimated";
  /** The model's window; `undefined` degrades to absolute tokens. */
  readonly window?: number | undefined;
  /** Where `window` came from: the call's recorded `contextWindow`, or `inferred` from context-pressure events / the host. */
  readonly windowSource?: "provider" | "capability" | "declared" | "inferred" | undefined;
  /** Input tokens served from the provider's prompt cache; `undefined` when the provider did not report it (not 0). */
  readonly cachedIn?: number | undefined;
  /** Provenance of the slices that hold tokens: all recorded, all estimated, or a mix. */
  readonly basis: "recorded" | "estimated" | "mixed";
  /** `used / window`, or `undefined` without a window. May exceed 1. */
  readonly windowShare?: number | undefined;
  readonly sections: readonly ContextSection[];
  /** The largest slice, or `undefined` when nothing is attributed. */
  readonly top?: ContextSection | undefined;
  /** Every number here is an estimate (no slice is recorded). */
  readonly estimated: boolean;
}

const finite = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const validWindow = (w: number | undefined): number | undefined => (finite(w) && w > 0 ? w : undefined);

interface RawSection {
  tokens: number;
  source: AttributionSource;
  clipped: boolean;
  note?: string;
}

function estimateSections(call: CallInspection): Record<ContextSectionId, RawSection> {
  const raw = Object.fromEntries(ORDER.map((id) => [id, { tokens: 0, source: "estimated", clipped: false } satisfies RawSection])) as Record<ContextSectionId, RawSection>;

  // Guidance the harness rendered into the prompt is carved out of the system prompt, not counted twice.
  const guidance = call.signals.filter((s) => s.rendered).reduce((n, s) => n + Math.ceil(s.contentLen / ESTIMATE_CHARS_PER_TOKEN), 0);
  if (call.systemPrompt === undefined) {
    raw.system = { tokens: 0, source: "not-recorded", clipped: false, note: "The system prompt was not recorded." };
  } else {
    raw.system = { tokens: Math.max(0, estimateTokens(call.systemPrompt) - guidance), source: "estimated", clipped: call.systemPromptTruncated };
  }
  raw.guidance = { tokens: guidance, source: "estimated", clipped: false };

  raw.skills = { tokens: 0, source: "not-recorded", clipped: false, note: "Skills are part of the system prompt; their size is not recorded separately." };
  raw.memory = { tokens: 0, source: "not-recorded", clipped: false, note: "Recalled memory is part of the prompt or thread; its size is not recorded separately." };
  raw.tools = {
    tokens: 0,
    source: "not-recorded",
    clipped: false,
    note: call.toolSchemaNames ? `Only the tool names (${call.toolSchemaNames.length}) are traced, not the schemas, so their size is not estimated.` : "The tool schemas were not recorded.",
  };

  if (call.messages === undefined) {
    for (const id of ["history", "toolResults", "modelTurns"] as const) raw[id] = { tokens: 0, source: "not-recorded", clipped: false, note: "The message thread was not recorded." };
    return raw;
  }
  for (const m of call.messages) {
    // A system-role message duplicates the recorded system prompt; count it only when that is missing.
    const id: ContextSectionId = m.role === "tool" ? "toolResults" : m.role === "assistant" ? "modelTurns" : m.role === "system" ? "system" : "history";
    if (id === "system" && call.systemPrompt !== undefined) continue;
    const slot = raw[id];
    slot.tokens += estimateTokens(m.content);
    slot.clipped = slot.clipped || m.truncated;
    if (id === "system") slot.source = "estimated";
  }
  return raw;
}

function finishSections(raw: Record<ContextSectionId, RawSection>): ContextSection[] {
  const total = ORDER.reduce((n, id) => n + raw[id].tokens, 0);
  return ORDER.filter((id) => id !== "other" || raw[id].tokens > 0).map((id): ContextSection => {
    const r = raw[id];
    return { id, label: CONTEXT_SECTION_LABELS[id], tokens: r.tokens, share: total > 0 ? r.tokens / total : 0, source: r.source, clipped: r.clipped, note: r.note };
  });
}

/** Sections from a recorded source: counts for the ids it names (each `recorded` or `estimated`), the rest `not-recorded`. */
function recordedSections(rows: readonly RecordedSection[]): ContextSection[] {
  const raw = Object.fromEntries(ORDER.map((id) => [id, { tokens: 0, source: "not-recorded", clipped: false } satisfies RawSection])) as Record<ContextSectionId, RawSection>;
  for (const r of rows) {
    if (!finite(r.tokens)) continue;
    const prev = raw[r.id];
    const source: AttributionSource = r.source === "estimated" || prev.source === "estimated" ? "estimated" : "recorded";
    raw[r.id] = { tokens: prev.source === "not-recorded" ? r.tokens : prev.tokens + r.tokens, source, clipped: false, ...(r.note ? { note: r.note } : {}) };
  }
  return finishSections(raw);
}

/**
 * The framework's own per-call record as a `RecordedContextSource`: section kinds mapped to slices
 * (`SECTION_KIND_TO_SLICE`), the shipped tool schemas as `tools`, all scaled to the provider's
 * `tokensIn` (`apportionRecorded`). `undefined` for calls without recorded sections (older traces).
 */
export const recordedFromCall: RecordedContextSource = (call) => {
  const slices = apportionRecorded(call.recorded, call.usage.tokensIn);
  if (!slices) return undefined;
  const rows: RecordedSection[] = slices.map((s) => ({ id: s.slice, tokens: s.tokens, source: s.source }));
  const has = (id: ContextSectionId): boolean => rows.some((r) => r.id === id);
  // Slices this call genuinely did not carry are a recorded zero, not "not recorded".
  for (const id of ["system", "guidance", "skills", "memory", "history", "toolResults"] as const) if (!has(id)) rows.push({ id, tokens: 0, source: "recorded" });
  if (!has("tools") && call.recorded?.toolSchemas) rows.push({ id: "tools", tokens: 0, source: "recorded" });
  rows.push({ id: "modelTurns", tokens: 0, source: "recorded", note: "Model replies are counted in conversation history." });
  return rows;
};

/** The call's window with its source: its recorded `contextWindow`, else the host-supplied fallback. */
function windowFor(call: CallInspection, fallback: number | undefined): { window: number | undefined; source: ContextAttribution["windowSource"] } {
  const rec = call.recorded?.window;
  if (rec) return { window: rec.tokens, source: rec.source };
  const w = validWindow(fallback);
  return { window: w, source: w !== undefined ? "inferred" : undefined };
}

/** The latest main call's recorded window, which beats the one inferred from `ContextPressure`. */
export function recordedWindowOf(calls: readonly CallInspection[]): RecordedWindow | undefined {
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const c = calls[i];
    if (c && c.lane === "main" && c.recorded?.window) return c.recorded.window;
  }
  return undefined;
}

/**
 * Attribute one call's context to sections. Prefers `recorded` counts when the source has
 * them for this call, else estimates from the traced text. Total function: a partial or
 * empty call yields zeros, never NaN.
 */
export function attributeContext(call: CallInspection, window?: number, recorded?: RecordedContextSource): ContextAttribution {
  const rec = recorded?.(call) ?? recordedFromCall(call);
  const sections = rec ? recordedSections(rec) : finishSections(estimateSections(call));
  const total = sections.reduce((n, s) => n + s.tokens, 0);
  const reportedIn = finite(call.usage.tokensIn) && call.usage.tokensIn > 0 ? call.usage.tokensIn : undefined;
  const used = reportedIn ?? total;
  const { window: w, source: windowSource } = windowFor(call, window);
  const top = total > 0 ? sections.reduce((a, b) => (b.tokens > a.tokens ? b : a)) : undefined;
  const held = sections.filter((s) => s.tokens > 0 && s.source !== "not-recorded");
  const basis = held.length > 0 && held.every((s) => s.source === "recorded") ? "recorded" : held.some((s) => s.source === "recorded") ? "mixed" : "estimated";
  return {
    callId: call.id,
    total,
    reportedIn,
    used,
    usedSource: reportedIn !== undefined ? "recorded" : "estimated",
    window: w,
    windowSource,
    windowShare: w !== undefined ? used / w : undefined,
    cachedIn: finite(call.usage.cacheReadTokensIn) ? call.usage.cacheReadTokensIn : undefined,
    sections,
    top,
    basis,
    estimated: sections.every((s) => s.source !== "recorded"),
  };
}

// ── timeline ────────────────────────────────────────────────────────────────

/** One main call on the per-loop chart. */
export interface ContextTimelinePoint {
  readonly callId: number;
  readonly position: number;
  readonly iteration: number;
  readonly attribution: ContextAttribution;
}

/** The run's context size per main call, against the window. */
export interface ContextTimeline {
  readonly window?: number | undefined;
  readonly points: readonly ContextTimelinePoint[];
  /** The tallest bar: the chart's scale (window when known and larger, else the biggest call). */
  readonly scaleMax: number;
}

/** One point per main-lane call, in order. Aux calls (classifier, structured output) are separate windows and left out. */
export function contextTimeline(calls: readonly CallInspection[], window?: number, recorded?: RecordedContextSource): ContextTimeline {
  const w = validWindow(recordedWindowOf(calls)?.tokens ?? window);
  const points = calls
    .filter((c) => c.lane === "main")
    .map((c): ContextTimelinePoint => ({ callId: c.id, position: c.position, iteration: c.iteration, attribution: attributeContext(c, w, recorded) }));
  const peak = points.reduce((n, p) => Math.max(n, p.attribution.used, p.attribution.total), 0);
  return { window: w, points, scaleMax: Math.max(peak, w ?? 0, 1) };
}

// ── findings ────────────────────────────────────────────────────────────────

/** How loud a finding is. */
export type FindingSeverity = "info" | "warn" | "critical";

/** One thing worth the reader's attention, linked to the call that shows it. */
export interface ContextFinding {
  /** Stable key: rule plus call. */
  readonly id: string;
  readonly rule: "pressure" | "duplicate-result" | "dominant-result" | "clipped-prompt";
  readonly severity: FindingSeverity;
  /** The call to open ("Inspect call"). */
  readonly callId: number;
  readonly iteration: number;
  readonly message: string;
}

interface RuleInput {
  readonly calls: readonly CallInspection[];
  readonly timeline: ContextTimeline;
}
type Rule = (input: RuleInput) => ContextFinding[];

const k = (n: number): string => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)));
const pct = (f: number): string => `${Math.round(f * 100)}%`;
const times = (n: number): string => (n === 2 ? "twice" : `${n} times`);

const pressureRule: Rule = ({ timeline }) => {
  let peak: ContextTimelinePoint | undefined;
  for (const p of timeline.points) {
    const s = p.attribution.windowShare;
    if (s === undefined) continue;
    const best = peak?.attribution.windowShare ?? -1;
    if (s >= best) peak = p;
  }
  const a = peak?.attribution;
  if (!peak || !a || a.windowShare === undefined || a.windowShare < PRESSURE_WARN_AT) return [];
  const top = a.top ? `; the largest part is ${a.top.label.toLowerCase()} (${pct(a.top.share)} of what is attributed${a.estimated ? ", estimated" : ""})` : "";
  return [{
    id: `pressure:${peak.callId}`,
    rule: "pressure",
    severity: a.windowShare >= PRESSURE_CRITICAL_AT ? "critical" : "warn",
    callId: peak.callId,
    iteration: peak.iteration,
    message: `Iteration ${peak.iteration} used ${pct(a.windowShare)} of the context window (${k(a.used)} of ${k(a.window ?? 0)} tokens)${top}.`,
  }];
};

const duplicateRule: Rule = ({ calls }) => {
  const seen = new Map<string, { first: CallInspection; name: string; tokens: number; count: number; second?: CallInspection }>();
  for (const c of calls) {
    if (c.lane !== "main") continue;
    for (const r of c.toolRuns) {
      const text = r.resultText;
      if (!text || estimateTokens(text) < DUPLICATE_MIN_TOKENS) continue;
      const key = `${r.name}\u0000${text}`;
      const at = seen.get(key);
      if (at) {
        at.count += 1;
        at.second ??= c;
      } else seen.set(key, { first: c, name: r.name, tokens: estimateTokens(text), count: 1 });
    }
  }
  return [...seen.values()]
    .filter((d) => d.count > 1)
    .map((d, n): ContextFinding => {
      const wasted = d.tokens * (d.count - 1);
      const at = d.second ?? d.first;
      return {
        // `n` keeps ids unique when one tool returned two different repeated results in the same call (the id keys the findings list).
        id: `duplicate-result:${d.first.id}:${d.name}:${n}`,
        rule: "duplicate-result",
        severity: wasted >= DUPLICATE_WARN_TOKENS ? "warn" : "info",
        callId: at.id,
        iteration: at.iteration,
        message: `${d.name} returned the same ~${k(d.tokens)}-token result ${times(d.count)}; the repeats cost about ${k(wasted)} tokens of window.`,
      };
    });
};

const dominantResultRule: Rule = ({ calls }) => {
  let worst: { call: CallInspection; tokens: number; share: number } | undefined;
  for (const c of calls) {
    if (c.lane !== "main" || !c.messages) continue;
    const total = attributeContext(c).total;
    if (total <= 0) continue;
    for (const m of c.messages) {
      if (m.role !== "tool") continue;
      const tokens = estimateTokens(m.content);
      const share = tokens / total;
      if (tokens >= DOMINANT_RESULT_MIN_TOKENS && share >= DOMINANT_RESULT_SHARE && (!worst || share >= worst.share)) worst = { call: c, tokens, share };
    }
  }
  if (!worst) return [];
  return [{
    id: `dominant-result:${worst.call.id}`,
    rule: "dominant-result",
    severity: "warn",
    callId: worst.call.id,
    iteration: worst.call.iteration,
    message: `One tool result is about ${k(worst.tokens)} tokens, ${pct(worst.share)} of iteration ${worst.call.iteration}'s context. Consider a narrower query or a smaller page.`,
  }];
};

const clippedPromptRule: Rule = ({ calls }) => {
  const first = calls.find((c) => c.lane === "main" && c.systemPromptTruncated);
  if (!first) return [];
  return [{
    id: `clipped-prompt:${first.id}`,
    rule: "clipped-prompt",
    severity: "info",
    callId: first.id,
    iteration: first.iteration,
    message: "The tracer clipped the system prompt, so its share here is a lower bound.",
  }];
};

/** The rules, in report order. A new rule is one entry here. */
const RULES: readonly Rule[] = [pressureRule, duplicateRule, dominantResultRule, clippedPromptRule];

const SEVERITY_RANK: Record<FindingSeverity, number> = { critical: 0, warn: 1, info: 2 };

/** Everything worth flagging about the run's context, loudest first (stable within a severity). A rule that throws is skipped. */
export function contextFindings(calls: readonly CallInspection[], window?: number, recorded?: RecordedContextSource): ContextFinding[] {
  const input: RuleInput = { calls, timeline: contextTimeline(calls, window, recorded) };
  const out = RULES.flatMap((rule) => {
    try {
      return rule(input);
    } catch {
      return [];
    }
  });
  return out.map((f, i) => ({ f, i })).sort((a, b) => SEVERITY_RANK[a.f.severity] - SEVERITY_RANK[b.f.severity] || a.i - b.i).map((x) => x.f);
}

// ── window ──────────────────────────────────────────────────────────────────

/**
 * The model's window as the framework reported it: the latest `ContextPressure` event carries
 * `tokensUsed` and `tokensAvailable` (window minus used). `undefined` when none reported it.
 */
export function contextWindowOf(events: readonly { readonly type: string; readonly payload: Record<string, unknown>; readonly ts?: number }[]): number | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e?.type !== "ContextPressure") continue;
    const used = e.payload.tokensUsed;
    const avail = e.payload.tokensAvailable;
    if (typeof used === "number" && typeof avail === "number" && Number.isFinite(used + avail) && used + avail > 0) return used + avail;
  }
  return undefined;
}
