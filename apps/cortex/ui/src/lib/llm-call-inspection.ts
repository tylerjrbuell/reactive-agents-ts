// apps/cortex/ui/src/lib/llm-call-inspection.ts
/**
 * Per-LLM-call inspection model: what the model was given, what it answered, and
 * which harness signals shaped the call. Pure and framework-free (no Svelte, no
 * fetch) so it can move to `@reactive-agents/ui-core` unchanged: it reads only the
 * ordered trace events of one run (`TracedEvent[]`) and returns plain data.
 *
 * Tolerant by construction: old or partial traces miss fields, and every missing
 * field stays `undefined` ("not recorded") instead of throwing or being invented.
 * Large payloads are kept whole here; the view bounds them (`BoundedText`).
 */
import type { TraceEvent } from "@reactive-agents/trace";
import { isAux } from "./stores/timeline-filter.js";
import type { TimelineGroup } from "./stores/timeline-store.js";
import { laneFromPurpose, readRecordedCallData, type RecordedCallData } from "./recorded-call-data.js";
import { allocationOf, type AllocationView } from "./tool-allocation.js";

/** One trace event with the identity the run view and the chat trace both agree on. */
export interface TracedEvent {
  /** Stable id of the event inside this run (the timeline row's `seq`). */
  readonly seq: number;
  /** The kernel loop the event belongs to (0 = before the first loop). */
  readonly iteration: number;
  readonly event: TraceEvent;
}

/** A message in the thread sent to the model. */
export interface InspectedMessage {
  readonly role: string;
  readonly content: string;
  /** The tracer clipped this message. */
  readonly truncated: boolean;
  /** Count of non-text parts (images, files); their bytes are never traced. */
  readonly parts: number;
}

/** A tool call the model asked for in its response. */
export interface InspectedToolCall {
  readonly name: string;
  readonly argsText?: string | undefined;
}

/** What the model answered. */
export interface InspectedResponse {
  readonly content: string;
  readonly truncated: boolean;
  readonly toolCalls: readonly InspectedToolCall[];
  readonly stopReason?: string | undefined;
  /** Set only when the LLM call failed. */
  readonly error?: { readonly class: string; readonly message: string } | undefined;
  readonly thinkingChars?: number | undefined;
  readonly thinkingPreview?: string | undefined;
}

/** A harness signal (recovery nudge, redirect, guard message) the model saw on this call. */
export interface InspectedSignal {
  /** Ledger id, else a content key for traces recorded before ids existed. */
  readonly id: string;
  readonly kind: string;
  readonly origin: string;
  readonly preview: string;
  readonly contentLen: number;
  readonly targetTool?: string | undefined;
  /** A `signal-rendered` event confirms the signal reached the model's window. */
  readonly rendered: boolean;
  readonly renderedSection?: string | undefined;
  /** What the model did next: remediated, ignored, contradicted, ambiguous. */
  readonly effect?: string | undefined;
}

/** The tools the model could see and call this loop, and why. */
export interface InspectedToolSurface {
  readonly visible: readonly string[];
  readonly callable: readonly string[];
  readonly reasons: readonly { readonly tool: string; readonly reason: string }[];
  /** The tool schema allocator's decision this loop; absent on traces recorded before it. */
  readonly allocation?: AllocationView | undefined;
}

/** A tool the harness ran after this call. */
export interface InspectedToolRun {
  readonly name: string;
  readonly argsText?: string | undefined;
  readonly resultText?: string | undefined;
  readonly resultTruncated: boolean;
  readonly ok?: boolean | undefined;
  /** Set when the harness replaced the call instead of executing the tool (ontology). */
  readonly replaced?: string | undefined;
  readonly error?: string | undefined;
  readonly durationMs?: number | undefined;
}

/** Token, cost and time facts of the call. */
export interface InspectedUsage {
  readonly tokensIn?: number | undefined;
  readonly tokensOut?: number | undefined;
  readonly cacheReadTokensIn?: number | undefined;
  readonly cacheCreationTokensIn?: number | undefined;
  readonly costUsd?: number | undefined;
  readonly durationMs?: number | undefined;
}

/** One LLM round-trip, as the inspector shows it. */
export interface CallInspection {
  /** The timeline row `seq` of the llm-exchange event (the deep-link key). */
  readonly id: number;
  /** 1-based position among every call of the run. */
  readonly position: number;
  readonly iteration: number;
  readonly ts: number;
  /** `main` is the agent's own reasoning call; `aux` is harness plumbing (classifier, structured output). */
  readonly lane: "main" | "aux";
  readonly purpose?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly requestKind?: string | undefined;
  readonly temperature?: number | undefined;
  readonly maxTokens?: number | undefined;
  readonly systemPrompt?: string | undefined;
  readonly systemPromptTruncated: boolean;
  /** The tool names the model was allowed to call (schemas are traced by name only). */
  readonly toolSchemaNames?: readonly string[] | undefined;
  readonly messages?: readonly InspectedMessage[] | undefined;
  readonly response?: InspectedResponse | undefined;
  readonly usage: InspectedUsage;
  readonly signals: readonly InspectedSignal[];
  readonly toolSurface?: InspectedToolSurface | undefined;
  readonly toolRuns: readonly InspectedToolRun[];
  /** Per-call data the framework records (sections, window, schemas, changes, callId); `undefined` on older traces. */
  readonly recorded?: RecordedCallData | undefined;
}

// ── tolerant readers ────────────────────────────────────────────────────────

type Loose = Record<string, unknown>;
const asObj = (x: unknown): Loose | undefined => (x !== null && typeof x === "object" && !Array.isArray(x) ? (x as Loose) : undefined);
const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);
const num = (x: unknown): number | undefined => (typeof x === "number" && Number.isFinite(x) ? x : undefined);
const strList = (x: unknown): string[] | undefined => (Array.isArray(x) ? x.filter((v): v is string => typeof v === "string") : undefined);

/** A value as readable text: strings as given, anything else as indented JSON (never throws). */
function textOf(x: unknown): string | undefined {
  if (x === undefined) return undefined;
  if (typeof x === "string") return x;
  try {
    return JSON.stringify(x, null, 2);
  } catch {
    return String(x);
  }
}

function messagesOf(raw: unknown): InspectedMessage[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.flatMap((m): InspectedMessage[] => {
    const o = asObj(m);
    if (!o) return [];
    return [{
      role: str(o.role) ?? "unknown",
      content: textOf(o.content) ?? "",
      truncated: o.truncated === true,
      parts: Array.isArray(o.parts) ? o.parts.length : 0,
    }];
  });
}

function responseOf(raw: unknown): InspectedResponse | undefined {
  const o = asObj(raw);
  if (!o) return undefined;
  const calls = Array.isArray(o.toolCalls)
    ? o.toolCalls.flatMap((c): InspectedToolCall[] => {
        const co = asObj(c);
        const name = str(co?.name);
        return name === undefined ? [] : [{ name, argsText: textOf(co?.arguments) }];
      })
    : [];
  const err = asObj(o.error);
  return {
    content: str(o.content) ?? "",
    truncated: o.truncated === true,
    toolCalls: calls,
    stopReason: str(o.stopReason),
    error: err ? { class: str(err.class) ?? "unknown", message: str(err.message) ?? "" } : undefined,
    thinkingChars: num(o.thinkingChars),
    thinkingPreview: str(o.thinkingPreview),
  };
}

function usageOf(raw: unknown): InspectedUsage {
  const o = asObj(raw) ?? {};
  return {
    tokensIn: num(o.tokensIn),
    tokensOut: num(o.tokensOut),
    cacheReadTokensIn: num(o.cacheReadTokensIn),
    cacheCreationTokensIn: num(o.cacheCreationTokensIn),
    costUsd: num(o.costUsd),
    durationMs: num(o.durationMs),
  };
}

/** A signal's identity: the ledger id, else its content (traces recorded before ids). */
const signalKey = (id: string | undefined, kind: string, origin: string, preview: string): string => (id ? id : `${kind}|${origin}|${preview}`);

// ── builder ─────────────────────────────────────────────────────────────────

/**
 * Every LLM call of a run, in order, joined with the harness signals, tool surface
 * and tool runs around it. `events` must be in run order.
 *
 * - A signal belongs to the first main call of the loop its `signal-rendered` names;
 *   without a render record it belongs to the next main call after it was injected.
 * - The tool surface is the loop's `tool-surface-resolved` nearest before the call.
 * - A tool run belongs to the latest main call before it.
 */
export function buildCallInspections(events: readonly TracedEvent[]): CallInspection[] {
  const renderedIn = new Map<string, { iter: number; section?: string | undefined; llmCallId?: string | undefined }>();
  const effectOf = new Map<string, string>();
  for (const { event } of events) {
    const e = asObj(event) ?? {};
    const id = str(e.signalId);
    if (!id) continue;
    if (event.kind === "signal-rendered") renderedIn.set(id, { iter: num(e.renderedInIter) ?? -1, section: str(e.renderedSection), llmCallId: str(e.llmCallId) });
    else if (event.kind === "signal-effect") {
      const r = str(e.response);
      if (r) effectOf.set(id, r);
    }
  }

  // Array indexes of every llm-exchange and which of them are main-lane.
  const callIdx: number[] = [];
  const isMain = new Map<number, boolean>();
  events.forEach((t, i) => {
    if (t.event.kind !== "llm-exchange") return;
    callIdx.push(i);
    // The recorded purpose decides the lane; prompt sniffing is the fallback for traces without one.
    const byPurpose = laneFromPurpose(asObj(t.event)?.purpose);
    isMain.set(i, byPurpose !== undefined ? byPurpose === "main" : !isAux(t.event));
  });
  // Recorded per-call data (callId, sections, window, schemas), and callId -> event index for the id joins.
  const recordedList = readRecordedCallData(callIdx.map((i) => events[i]?.event));
  const recordedAt = new Map<number, RecordedCallData | undefined>(callIdx.map((i, n) => [i, recordedList[n]]));
  const indexByCallId = new Map<string, number>();
  for (const i of callIdx) {
    const cid = recordedAt.get(i)?.callId;
    if (cid !== undefined && !indexByCallId.has(cid)) indexByCallId.set(cid, i);
  }
  const mainIdx = callIdx.filter((i) => isMain.get(i));
  const firstMainOfIter = new Map<number, number>();
  for (const i of mainIdx) {
    const it = events[i]?.iteration ?? 0;
    if (!firstMainOfIter.has(it)) firstMainOfIter.set(it, i);
  }
  const nextMainAfter = (i: number): number | undefined => mainIdx.find((m) => m > i);

  const signalsByCall = new Map<number, InspectedSignal[]>();
  events.forEach((t, i) => {
    if (t.event.kind !== "harness-signal-injected") return;
    const e = asObj(t.event) ?? {};
    const id = str(e.signalId);
    const kind = str(e.signalKind) ?? "other";
    const origin = str(e.origin) ?? "";
    const preview = str(e.contentPreview) ?? "";
    const key = signalKey(id, kind, origin, preview);
    const render = id ? renderedIn.get(id) : undefined;
    const target = (render?.llmCallId !== undefined ? indexByCallId.get(render.llmCallId) : undefined) ?? (render ? firstMainOfIter.get(render.iter) : undefined) ?? nextMainAfter(i);
    if (target === undefined) return;
    const sig: InspectedSignal = {
      id: key,
      kind,
      origin,
      preview,
      contentLen: num(e.contentLen) ?? preview.length,
      targetTool: str(e.targetTool),
      rendered: render !== undefined,
      renderedSection: render?.section,
      effect: id ? effectOf.get(id) : undefined,
    };
    signalsByCall.set(target, [...(signalsByCall.get(target) ?? []), sig]);
  });

  const surfaces = events.flatMap((t, i) => (t.event.kind === "tool-surface-resolved" ? [{ i, iteration: t.iteration, ev: asObj(t.event) ?? {} }] : []));
  const surfaceFor = (callI: number, iteration: number): InspectedToolSurface | undefined => {
    const same = surfaces.filter((s) => s.iteration === iteration);
    const pick = [...same].reverse().find((s) => s.i < callI) ?? same.find((s) => s.i > callI);
    if (!pick) return undefined;
    const reasons = Array.isArray(pick.ev.reasons)
      ? pick.ev.reasons.flatMap((r): { tool: string; reason: string }[] => {
          const ro = asObj(r);
          const tool = str(ro?.tool);
          return tool === undefined ? [] : [{ tool, reason: str(ro?.reason) ?? "" }];
        })
      : [];
    const allocation = allocationOf(pick.ev);
    return { visible: strList(pick.ev.visible) ?? [], callable: strList(pick.ev.callable) ?? [], reasons, ...(allocation ? { allocation } : {}) };
  };

  // Tool runs: each start/end pair belongs to the latest main call before it.
  const runsByCall = new Map<number, InspectedToolRun[]>();
  const ownerOf = (i: number): number | undefined => [...mainIdx].reverse().find((m) => m < i);
  events.forEach((t, i) => {
    if (t.event.kind !== "tool-call-start" && t.event.kind !== "tool-call-end") return;
    const e = asObj(t.event) ?? {};
    const llmCallId = str(e.llmCallId);
    const owner = (llmCallId !== undefined ? indexByCallId.get(llmCallId) : undefined) ?? ownerOf(i);
    if (owner === undefined) return;
    const name = str(e.toolName) ?? "unknown";
    const runs = runsByCall.get(owner) ?? [];
    if (t.event.kind === "tool-call-start") {
      runs.push({ name, argsText: textOf(e.args), resultTruncated: false });
    } else {
      const at = runs.findIndex((r) => r.name === name && r.ok === undefined && r.resultText === undefined && r.durationMs === undefined);
      const base: InspectedToolRun = at >= 0 ? (runs[at] as InspectedToolRun) : { name, argsText: textOf(e.args), resultTruncated: false };
      const done: InspectedToolRun = {
        ...base,
        resultText: textOf(e.result),
        resultTruncated: e.resultTruncated === true,
        ok: typeof e.ok === "boolean" ? e.ok : undefined,
        ...(str(e.replaced) ? { replaced: str(e.replaced) } : {}),
        error: str(e.error),
        durationMs: num(e.durationMs),
      };
      if (at >= 0) runs[at] = done;
      else runs.push(done);
    }
    runsByCall.set(owner, runs);
  });

  return callIdx.map((i, n): CallInspection => {
    const t = events[i] as TracedEvent;
    const e = asObj(t.event) ?? {};
    const resp = asObj(e.response);
    const main = isMain.get(i) === true;
    return {
      id: t.seq,
      position: n + 1,
      iteration: t.iteration,
      ts: num(e.timestamp) ?? 0,
      lane: main ? "main" : "aux",
      purpose: str(e.purpose),
      provider: str(e.provider),
      model: str(e.model),
      requestKind: str(e.requestKind),
      temperature: num(e.temperature),
      maxTokens: num(e.maxTokens),
      systemPrompt: str(e.systemPrompt),
      systemPromptTruncated: e.systemPromptTruncated === true,
      toolSchemaNames: strList(e.toolSchemaNames),
      messages: messagesOf(e.messages),
      response: responseOf(resp),
      usage: usageOf(resp),
      signals: signalsByCall.get(i) ?? [],
      toolSurface: main ? surfaceFor(i, t.iteration) : undefined,
      toolRuns: runsByCall.get(i) ?? [],
      recorded: recordedAt.get(i),
    };
  });
}

/** The traced events of a timeline (run view or chat turn), in run order. Reasoning rows carry no trace and drop out. */
export function tracedEventsOf(groups: readonly TimelineGroup[]): TracedEvent[] {
  return groups
    .flatMap((g) => g.rows)
    .flatMap((r): TracedEvent[] => (r.trace ? [{ seq: r.seq, iteration: r.iteration, event: r.trace }] : []))
    .sort((a, b) => a.seq - b.seq);
}

// ── navigation ──────────────────────────────────────────────────────────────

/** Calls of one lane compare to each other (a classifier call to the last classifier call). */
export function previousComparable(calls: readonly CallInspection[], index: number): CallInspection | undefined {
  const at = calls[index];
  if (!at) return undefined;
  for (let i = index - 1; i >= 0; i -= 1) {
    const c = calls[i];
    if (c && c.lane === at.lane && (at.lane === "main" || c.purpose === at.purpose)) return c;
  }
  return undefined;
}

/**
 * Loop number to the `id` of that loop's first main call: where a "loop N"
 * link opens, and which loops have a call to inspect at all. Reads timeline
 * rows only, so a live run can ask it on every update without building the
 * full inspections.
 */
export function loopCallIds(groups: readonly TimelineGroup[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const r of groups.flatMap((g) => g.rows)) {
    if (r.kind !== "llm-exchange" || r.category !== "llm") continue;
    const seen = out.get(r.iteration);
    if (seen === undefined || r.seq < seen) out.set(r.iteration, r.seq);
  }
  return out;
}

// ── diff ────────────────────────────────────────────────────────────────────

/** How one call differs from the previous comparable call. */
export interface CallDiff {
  /** The call compared against, `null` for the first call. */
  readonly comparedTo: number | null;
  readonly systemPrompt: {
    /** `unknown` = a prompt was not recorded on one side; never reported as a change. */
    readonly status: "first" | "unchanged" | "changed" | "unknown";
    readonly added: readonly string[];
    readonly removed: readonly string[];
  };
  /** Both calls recorded their tool names. */
  readonly toolsKnown: boolean;
  readonly toolsAdded: readonly string[];
  readonly toolsRemoved: readonly string[];
  /** Signals on this call that the previous call did not carry. */
  readonly signalsNew: readonly InspectedSignal[];
  /** Signals on the previous call that this call no longer carries. */
  readonly signalsCleared: readonly InspectedSignal[];
  readonly modelChanged: boolean;
  /** Anything above differs: drives the "changed since last call" mark. */
  readonly changed: boolean;
}

/** Lines in `a` not matched by a line in `b` (multiset difference, order kept). */
function lineDelta(a: readonly string[], b: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const l of b) left.set(l, (left.get(l) ?? 0) + 1);
  const out: string[] = [];
  for (const l of a) {
    const n = left.get(l) ?? 0;
    if (n > 0) left.set(l, n - 1);
    else out.push(l);
  }
  return out;
}

/**
 * Compare a call with the previous comparable one: tool names added/removed,
 * system prompt lines added/removed, signals new/cleared, model change. Pure.
 */
export function diffCalls(prev: CallInspection | undefined, next: CallInspection): CallDiff {
  if (!prev) {
    return { comparedTo: null, systemPrompt: { status: "first", added: [], removed: [] }, toolsKnown: false, toolsAdded: [], toolsRemoved: [], signalsNew: [], signalsCleared: [], modelChanged: false, changed: false };
  }
  const a = prev.systemPrompt;
  const b = next.systemPrompt;
  let systemPrompt: CallDiff["systemPrompt"];
  if (a === undefined || b === undefined) systemPrompt = { status: "unknown", added: [], removed: [] };
  else if (a === b) systemPrompt = { status: "unchanged", added: [], removed: [] };
  else systemPrompt = { status: "changed", added: lineDelta(b.split("\n"), a.split("\n")), removed: lineDelta(a.split("\n"), b.split("\n")) };

  const toolsKnown = prev.toolSchemaNames !== undefined && next.toolSchemaNames !== undefined;
  const prevTools = new Set(prev.toolSchemaNames ?? []);
  const nextTools = new Set(next.toolSchemaNames ?? []);
  const toolsAdded = toolsKnown ? [...nextTools].filter((t) => !prevTools.has(t)) : [];
  const toolsRemoved = toolsKnown ? [...prevTools].filter((t) => !nextTools.has(t)) : [];

  const prevSig = new Set(prev.signals.map((s) => s.id));
  const nextSig = new Set(next.signals.map((s) => s.id));
  const signalsNew = next.signals.filter((s) => !prevSig.has(s.id));
  const signalsCleared = prev.signals.filter((s) => !nextSig.has(s.id));
  const modelChanged = prev.model !== undefined && next.model !== undefined && prev.model !== next.model;

  const changed = systemPrompt.status === "changed" || toolsAdded.length > 0 || toolsRemoved.length > 0 || signalsNew.length > 0 || signalsCleared.length > 0 || modelChanged;
  return { comparedTo: prev.id, systemPrompt, toolsKnown, toolsAdded, toolsRemoved, signalsNew, signalsCleared, modelChanged, changed };
}
