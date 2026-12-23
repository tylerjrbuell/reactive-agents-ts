/**
 * Composable zero-token Stimulus combinators:
 * - Glob pattern matching (`matchGlobPattern`)
 * - Windowed event correlation / join (`CorrelationWindowStore`)
 * - Derived event transform / fan-out (`buildDerivedEventPayload`)
 *
 * Pure, deterministic, zero-timer primitives shared across all live Reflex sources.
 */
import { Schema } from "effect";

/** Correlation join mode: `all` (unordered A AND B within window) or `sequence` (A followed by B). */
export const CorrelationModeSchema = Schema.Literal("all", "sequence");
export type CorrelationMode = typeof CorrelationModeSchema.Type;

/** Composable windowed correlation / join configuration (`config.correlate`). */
export const TriggerCorrelationConfigSchema = Schema.Struct({
  mode: CorrelationModeSchema,
  events: Schema.Array(Schema.String),
  windowSeconds: Schema.Number,
  joinKeyPath: Schema.optional(Schema.String),
});
export type TriggerCorrelationConfig = typeof TriggerCorrelationConfigSchema.Type;

/** Composable derived event transform & fan-out configuration (`config.emit`). */
export const TriggerEmitConfigSchema = Schema.Struct({
  eventName: Schema.String,
  payloadMap: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.String })),
  stopAfterEmit: Schema.optional(Schema.Boolean),
});
export type TriggerEmitConfig = typeof TriggerEmitConfigSchema.Type;

/** Match a string against a glob pattern supporting `*`, `**`, and `?`. */
export function matchGlobPattern(pattern: string, value: string): boolean {
  const pat = pattern.trim();
  if (pat === "*" || pat === "**") return true;
  if (!pat) return value === "";
  let re = "^";
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i]!;
    if (ch === "*") {
      if (pat[i + 1] === "*") {
        re += ".*";
        i += 1;
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += ".";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re).test(value);
}

/** Match an event name against a pattern supporting `*` glob wildcards. */
export function matchWildcardEvent(pattern: string, eventName: string): boolean {
  const pat = pattern.trim();
  const ev = eventName.trim();
  if (pat === "*" || pat === ev) return true;
  if (!pat.includes("*")) return false;
  const escaped = pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(ev);
}

interface CorrelationObservation {
  readonly eventName: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly timestamp: number;
}

interface CorrelationBucket {
  /** Observations indexed by required event slot index. */
  slots: Map<number, CorrelationObservation>;
  /** Next expected slot index for `sequence` mode. */
  seqIndex: number;
  /** First observation timestamp in the active sequence/window. */
  windowStartMs: number;
}

export interface CorrelationEvaluationResult {
  readonly matched: boolean;
  readonly reason: string;
  readonly joinKey: string;
  readonly joinedEvents?: readonly string[];
  readonly joinedPayloads?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

/**
 * Deterministic, zero-timer bounded correlation window store for `correlate` / `join`.
 *
 * Prunes expired buckets on every `evaluate()` using the caller-supplied `nowMs`
 * so tests are 100% deterministic and zero background timers are ever allocated.
 */
export class CorrelationWindowStore {
  private readonly buckets = new Map<string, CorrelationBucket>();
  private readonly maxBuckets: number;

  constructor(maxBuckets = 512) {
    this.maxBuckets = Math.max(16, maxBuckets);
  }

  /** Record an observation and evaluate whether the correlation window is satisfied. */
  evaluate(params: {
    readonly triggerId: string;
    readonly config: TriggerCorrelationConfig;
    readonly eventName: string;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly joinKey: string;
    readonly nowMs: number;
  }): CorrelationEvaluationResult {
    const { triggerId, config, eventName, payload, joinKey, nowMs } = params;
    const patterns = config.events.map((e) => e.trim()).filter(Boolean);
    if (patterns.length < 2) {
      return {
        matched: true,
        reason: "Correlation bypassed (fewer than 2 required events).",
        joinKey,
      };
    }

    const windowMs = Math.max(1, config.windowSeconds) * 1_000;
    const bucketKey = `${triggerId}::${joinKey}`;
    let bucket = this.buckets.get(bucketKey);

    // Expire stale bucket
    if (bucket && nowMs - bucket.windowStartMs > windowMs) {
      this.buckets.delete(bucketKey);
      bucket = undefined;
    }

    if (config.mode === "sequence") {
      return this.evaluateSequence(bucketKey, bucket, patterns, eventName, payload, joinKey, nowMs, windowMs);
    }
    return this.evaluateAll(bucketKey, bucket, patterns, eventName, payload, joinKey, nowMs, windowMs);
  }

  private evaluateAll(
    bucketKey: string,
    existing: CorrelationBucket | undefined,
    patterns: readonly string[],
    eventName: string,
    payload: Readonly<Record<string, unknown>>,
    joinKey: string,
    nowMs: number,
    windowMs: number,
  ): CorrelationEvaluationResult {
    const bucket: CorrelationBucket = existing ?? {
      slots: new Map(),
      seqIndex: 0,
      windowStartMs: nowMs,
    };

    // Prune individual expired slot entries
    for (const [idx, obs] of bucket.slots) {
      if (nowMs - obs.timestamp > windowMs) {
        bucket.slots.delete(idx);
      }
    }

    let matchedSlot = -1;
    // Prefer an unfilled matching slot first, else update the first matching slot
    for (let i = 0; i < patterns.length; i++) {
      if (matchWildcardEvent(patterns[i]!, eventName) && !bucket.slots.has(i)) {
        matchedSlot = i;
        break;
      }
    }
    if (matchedSlot === -1) {
      for (let i = 0; i < patterns.length; i++) {
        if (matchWildcardEvent(patterns[i]!, eventName)) {
          matchedSlot = i;
          break;
        }
      }
    }

    if (matchedSlot === -1) {
      return {
        matched: false,
        reason: `Event "${eventName}" does not match any correlated event [${patterns.join(", ")}].`,
        joinKey,
      };
    }

    bucket.slots.set(matchedSlot, { eventName, payload, timestamp: nowMs });
    if (bucket.slots.size === 1) {
      bucket.windowStartMs = nowMs;
    }
    this.setBucket(bucketKey, bucket);

    if (bucket.slots.size < patterns.length) {
      const missing = patterns.filter((_, i) => !bucket.slots.has(i));
      return {
        matched: false,
        reason: `Correlating (${bucket.slots.size}/${patterns.length}) for key "${joinKey}"; waiting for: ${missing.join(", ")}.`,
        joinKey,
      };
    }

    // All required events observed within window — consume bucket and emit joined result
    const joinedEvents: string[] = [];
    const joinedPayloads: Record<string, Readonly<Record<string, unknown>>> = {};
    for (let i = 0; i < patterns.length; i++) {
      const obs = bucket.slots.get(i)!;
      joinedEvents.push(obs.eventName);
      joinedPayloads[patterns[i]!] = obs.payload;
      joinedPayloads[obs.eventName] = obs.payload;
    }
    this.buckets.delete(bucketKey);

    return {
      matched: true,
      reason: `Correlated all ${patterns.length} events [${joinedEvents.join(" + ")}] within ${Math.round(windowMs / 1000)}s (key "${joinKey}").`,
      joinKey,
      joinedEvents,
      joinedPayloads,
    };
  }

  private evaluateSequence(
    bucketKey: string,
    existing: CorrelationBucket | undefined,
    patterns: readonly string[],
    eventName: string,
    payload: Readonly<Record<string, unknown>>,
    joinKey: string,
    nowMs: number,
    windowMs: number,
  ): CorrelationEvaluationResult {
    let bucket: CorrelationBucket = existing ?? {
      slots: new Map(),
      seqIndex: 0,
      windowStartMs: nowMs,
    };

    const expectedPattern = patterns[bucket.seqIndex]!;
    if (matchWildcardEvent(expectedPattern, eventName)) {
      if (bucket.seqIndex === 0) {
        bucket.windowStartMs = nowMs;
      }
      bucket.slots.set(bucket.seqIndex, { eventName, payload, timestamp: nowMs });
      bucket.seqIndex += 1;
    } else if (matchWildcardEvent(patterns[0]!, eventName)) {
      // Restart sequence from step 0 if first event recurs
      bucket = {
        slots: new Map([[0, { eventName, payload, timestamp: nowMs }]]),
        seqIndex: 1,
        windowStartMs: nowMs,
      };
    } else {
      return {
        matched: false,
        reason: `Sequence waiting for "${expectedPattern}" (step ${bucket.seqIndex + 1}/${patterns.length}); received "${eventName}".`,
        joinKey,
      };
    }

    this.setBucket(bucketKey, bucket);

    if (bucket.seqIndex < patterns.length) {
      return {
        matched: false,
        reason: `Sequence step ${bucket.seqIndex}/${patterns.length} matched ("${eventName}"); waiting for "${patterns[bucket.seqIndex]}".`,
        joinKey,
      };
    }

    const joinedEvents: string[] = [];
    const joinedPayloads: Record<string, Readonly<Record<string, unknown>>> = {};
    for (let i = 0; i < patterns.length; i++) {
      const obs = bucket.slots.get(i)!;
      joinedEvents.push(obs.eventName);
      joinedPayloads[patterns[i]!] = obs.payload;
      joinedPayloads[obs.eventName] = obs.payload;
    }
    this.buckets.delete(bucketKey);

    return {
      matched: true,
      reason: `Matched sequence [${joinedEvents.join(" -> ")}] within ${Math.round(windowMs / 1000)}s (key "${joinKey}").`,
      joinKey,
      joinedEvents,
      joinedPayloads,
    };
  }

  private setBucket(key: string, bucket: CorrelationBucket): void {
    if (!this.buckets.has(key) && this.buckets.size >= this.maxBuckets) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey !== undefined) {
        this.buckets.delete(oldestKey);
      }
    }
    this.buckets.set(key, bucket);
  }

  /** Clear all pending correlation buckets (e.g. on supervisor stop or trigger delete). */
  clear(triggerId?: string): void {
    if (!triggerId) {
      this.buckets.clear();
      return;
    }
    const prefix = `${triggerId}::`;
    for (const key of this.buckets.keys()) {
      if (key.startsWith(prefix)) {
        this.buckets.delete(key);
      }
    }
  }

  /** Number of active pending correlation buckets (for diagnostics/tests). */
  get size(): number {
    return this.buckets.size;
  }
}

/** Resolve a dot-path inside an arbitrary JSON object. */
function resolvePath(obj: unknown, pathStr: string): unknown {
  const parts = pathStr.trim().split(".").filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      cur = (cur as Record<string, unknown>)[part];
    }
  }
  return cur;
}

/**
 * Transform a matched stimulus into a derived named event for DAG fan-out
 * (`config.emit`). Pure and deterministic.
 */
export function buildDerivedEvent(params: {
  readonly emit: TriggerEmitConfig;
  readonly sourceTriggerId: string;
  readonly sourceEventName: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly renderTemplate: (template: string) => string;
}): { readonly eventName: string; readonly payload: Record<string, unknown> } {
  const renderedEventName = params.renderTemplate(params.emit.eventName).trim() || params.emit.eventName.trim();
  const derivedPayload: Record<string, unknown> = params.emit.payloadMap
    ? {}
    : { ...params.payload };

  if (params.emit.payloadMap) {
    for (const [targetKey, sourceExpr] of Object.entries(params.emit.payloadMap)) {
      const trimmed = sourceExpr.trim();
      if (trimmed.includes("{{")) {
        derivedPayload[targetKey] = params.renderTemplate(trimmed);
      } else {
        derivedPayload[targetKey] = resolvePath(params.payload, trimmed);
      }
    }
  }

  derivedPayload._sourceTriggerId = params.sourceTriggerId;
  derivedPayload._sourceEventName = params.sourceEventName;

  return { eventName: renderedEventName, payload: derivedPayload };
}
