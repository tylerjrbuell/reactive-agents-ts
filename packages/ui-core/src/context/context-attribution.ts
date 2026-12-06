/**
 * Where the context window went. Pure and framework-free: no DOM, no fetch, no trace types.
 * A host maps whatever it records about a model call (a trace, an event log, its own store) to
 * the plain `ContextCall` input below, and these functions answer:
 *
 * - `attributeContext(call, window?)`: share of the window per section for one call.
 * - `contextTimeline(calls, window?)`: one point per main call, for a per-iteration chart.
 * - `contextFindings(calls, window?)`: typed findings (pressure, repeated or dominant tool
 *   results, a clipped prompt); a rule is one entry in `RULES`.
 *
 * HONESTY: a host that records no per-section token counts gets ESTIMATES from recorded text
 * (`estimateContextTokens`, the one place to change). A section whose text was never recorded says
 * `not-recorded` and carries 0 tokens; it is never invented. When the host supplies exact
 * counts (`ContextCall.recordedSections`) the very same view models flip `source` to
 * `recorded` with no UI change.
 */

import type { ContextWindowSource } from "../protocol/events.js";

/** Characters per token for the estimate. Rough for English; code and non-Latin text run denser (more tokens). */
export const ESTIMATE_CHARS_PER_TOKEN = 4;

/**
 * The single token estimator for context attribution: change it here and every number follows.
 * (Named apart from `estimateTokens`, the CJK-aware estimator for streamed chat text.)
 */
export function estimateContextTokens(text: string | undefined): number {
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
  /** The host clipped the text behind this slice, so `tokens` is a lower bound. */
  readonly clipped: boolean;
  /** Why this slice is empty or approximate, when it is. */
  readonly note?: string | undefined;
}

/** The ids and labels, in order: single source for the donut, legend, table and chart. */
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

/** Section ids in display order. */
export const CONTEXT_SECTION_IDS: readonly ContextSectionId[] = ORDER;

/** One message of the thread a call carried. */
export interface ContextMessage {
  /** `tool`, `assistant`, `system`; anything else counts as conversation history. */
  readonly role: string;
  readonly content: string;
  /** The host clipped this message's text. */
  readonly truncated?: boolean | undefined;
}

/** One tool result a call carried. */
export interface ContextToolRun {
  readonly name: string;
  readonly resultText?: string | undefined;
}

/** Per-section tokens a host recorded for a call (the exact-count seam). */
export interface RecordedSection {
  readonly id: ContextSectionId;
  readonly tokens: number;
  /** `estimated` when the figure rests only on a chars-based estimate; default `recorded`. */
  readonly source?: "recorded" | "estimated" | undefined;
  readonly note?: string | undefined;
}

/** The window a call ran under, with where the number came from. */
export interface ContextWindowReading {
  readonly tokens: number;
  /** `estimated` = the framework's fallback guess for a model with no known window. */
  readonly source: ContextWindowSource;
}

/** One model call, as the context view models read it. Every field but the ids is optional. */
export interface ContextCall {
  /** Stable key of the call (a deep-link target). */
  readonly id: number;
  /** 1-based position among every call of the run. */
  readonly position: number;
  readonly iteration: number;
  /** `main` is the agent's own reasoning call; `aux` is harness plumbing and is left out of timelines. */
  readonly lane: "main" | "aux";
  readonly systemPrompt?: string | undefined;
  readonly systemPromptTruncated?: boolean | undefined;
  /** The tool names the model was allowed to call (when schemas are recorded by name only). */
  readonly toolSchemaNames?: readonly string[] | undefined;
  readonly messages?: readonly ContextMessage[] | undefined;
  /** Character length of each guidance signal the harness rendered into the prompt (carved out of the system prompt). */
  readonly guidanceChars?: readonly number[] | undefined;
  /** The provider's reported input tokens. */
  readonly tokensIn?: number | undefined;
  /** Input tokens served from the provider's prompt cache. */
  readonly cacheReadTokensIn?: number | undefined;
  readonly toolRuns?: readonly ContextToolRun[] | undefined;
  /** Exact per-section counts; when present they replace the estimate. */
  readonly recordedSections?: readonly RecordedSection[] | undefined;
  /** The window as recorded for this call. */
  readonly recordedWindow?: ContextWindowReading | undefined;
}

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
  /**
   * Where `window` came from: the call's recorded window source, or `inferred` when the host
   * supplied the window (from context-pressure events or its own config) because the call
   * recorded none. Never `estimated`: a guessed window is not used as the window here (the
   * attribution degrades to absolute tokens), so no share or pressure finding rests on a guess.
   * `inferred` says which record the number came from; `estimated` would say the number itself
   * is a guess. Different axes, so they are not merged.
   */
  readonly windowSource?: Exclude<ContextWindowSource, "estimated"> | "inferred" | undefined;
  /** Input tokens served from the provider's prompt cache; `undefined` when not reported (not 0). */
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

const blankSections = (source: AttributionSource): Record<ContextSectionId, RawSection> =>
  Object.fromEntries(ORDER.map((id) => [id, { tokens: 0, source, clipped: false } satisfies RawSection])) as Record<ContextSectionId, RawSection>;

function estimateSections(call: ContextCall): Record<ContextSectionId, RawSection> {
  const raw = blankSections("estimated");

  // Guidance the harness rendered into the prompt is carved out of the system prompt, not counted twice.
  const guidance = (call.guidanceChars ?? []).reduce((n, len) => n + Math.ceil(len / ESTIMATE_CHARS_PER_TOKEN), 0);
  if (call.systemPrompt === undefined) {
    raw.system = { tokens: 0, source: "not-recorded", clipped: false, note: "The system prompt was not recorded." };
  } else {
    raw.system = { tokens: Math.max(0, estimateContextTokens(call.systemPrompt) - guidance), source: "estimated", clipped: call.systemPromptTruncated === true };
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
    slot.tokens += estimateContextTokens(m.content);
    slot.clipped = slot.clipped || m.truncated === true;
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

/** Sections from recorded counts: the ids it names (each `recorded` or `estimated`), the rest `not-recorded`. */
function recordedSections(rows: readonly RecordedSection[]): ContextSection[] {
  const raw = blankSections("not-recorded");
  for (const r of rows) {
    if (!finite(r.tokens)) continue;
    const prev = raw[r.id];
    const source: AttributionSource = r.source === "estimated" || prev.source === "estimated" ? "estimated" : "recorded";
    raw[r.id] = { tokens: prev.source === "not-recorded" ? r.tokens : prev.tokens + r.tokens, source, clipped: false, ...(r.note ? { note: r.note } : {}) };
  }
  return finishSections(raw);
}

/** A recorded window that is a measurement, not the framework's fallback guess. */
function confirmedWindow(rec: ContextWindowReading | undefined): (ContextWindowReading & { source: Exclude<ContextWindowSource, "estimated"> }) | undefined {
  if (!rec) return undefined;
  const { source } = rec;
  return source === "estimated" ? undefined : { tokens: rec.tokens, source };
}

/**
 * The call's window with its source: its recorded window, else the host-supplied fallback.
 * A recorded guess (`estimated`) counts as no recorded window.
 */
function windowFor(call: ContextCall, fallback: number | undefined): { window: number | undefined; source: ContextAttribution["windowSource"] } {
  const rec = confirmedWindow(call.recordedWindow);
  if (rec) return { window: rec.tokens, source: rec.source };
  const w = validWindow(fallback);
  return { window: w, source: w !== undefined ? "inferred" : undefined };
}

/**
 * The latest main call's recorded window, which beats one inferred from pressure events.
 * A recorded guess (`estimated`) is skipped: it must not stand in as the run's window.
 */
export function recordedWindowOf(calls: readonly ContextCall[]): ContextWindowReading | undefined {
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const c = calls[i];
    const rec = c && c.lane === "main" ? confirmedWindow(c.recordedWindow) : undefined;
    if (rec) return rec;
  }
  return undefined;
}

/**
 * Attribute one call's context to sections. Prefers `recordedSections` when the call has
 * them, else estimates from the recorded text. Total function: a partial or empty call
 * yields zeros, never NaN.
 */
export function attributeContext(call: ContextCall, window?: number): ContextAttribution {
  const rec = call.recordedSections;
  const sections = rec ? recordedSections(rec) : finishSections(estimateSections(call));
  const total = sections.reduce((n, s) => n + s.tokens, 0);
  const reportedIn = finite(call.tokensIn) && call.tokensIn > 0 ? call.tokensIn : undefined;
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
    cachedIn: finite(call.cacheReadTokensIn) ? call.cacheReadTokensIn : undefined,
    sections,
    top,
    basis,
    estimated: sections.every((s) => s.source !== "recorded"),
  };
}

// ── timeline ────────────────────────────────────────────────────────────────

/** One main call on the per-iteration chart. */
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
export function contextTimeline(calls: readonly ContextCall[], window?: number): ContextTimeline {
  const w = validWindow(recordedWindowOf(calls)?.tokens ?? window);
  const points = calls
    .filter((c) => c.lane === "main")
    .map((c): ContextTimelinePoint => ({ callId: c.id, position: c.position, iteration: c.iteration, attribution: attributeContext(c, w) }));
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
  readonly calls: readonly ContextCall[];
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
  const seen = new Map<string, { first: ContextCall; name: string; tokens: number; count: number; second?: ContextCall }>();
  for (const c of calls) {
    if (c.lane !== "main") continue;
    for (const r of c.toolRuns ?? []) {
      const text = r.resultText;
      if (!text || estimateContextTokens(text) < DUPLICATE_MIN_TOKENS) continue;
      const key = `${r.name}\u0000${text}`;
      const at = seen.get(key);
      if (at) {
        at.count += 1;
        at.second ??= c;
      } else seen.set(key, { first: c, name: r.name, tokens: estimateContextTokens(text), count: 1 });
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
  let worst: { call: ContextCall; tokens: number; share: number } | undefined;
  for (const c of calls) {
    if (c.lane !== "main" || !c.messages) continue;
    const total = attributeContext(c).total;
    if (total <= 0) continue;
    for (const m of c.messages) {
      if (m.role !== "tool") continue;
      const tokens = estimateContextTokens(m.content);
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
  const first = calls.find((c) => c.lane === "main" && c.systemPromptTruncated === true);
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
export function contextFindings(calls: readonly ContextCall[], window?: number): ContextFinding[] {
  const input: RuleInput = { calls, timeline: contextTimeline(calls, window) };
  const out = RULES.flatMap((rule) => {
    try {
      return rule(input);
    } catch {
      return [];
    }
  });
  return out.map((f, i) => ({ f, i })).sort((a, b) => SEVERITY_RANK[a.f.severity] - SEVERITY_RANK[b.f.severity] || a.i - b.i).map((x) => x.f);
}
