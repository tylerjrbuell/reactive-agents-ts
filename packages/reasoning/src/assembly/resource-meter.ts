// File: src/assembly/resource-meter.ts
//
// The resource meter (harness switch `resourceMeter`, default OFF): one short
// line telling the model what its run has left at the start of an iteration
// (one model call). GH #329: a compact per-iteration reading may help a model
// finish multi-step work inside a bounded budget. Ships opt-in; a cross-tier
// ablation decides anything more.
//
// Pure: the reading comes from run-scoped sources only (the run's iteration
// budget, the run budget meter and limits, the projected request), never a
// per-pass reset value, and the clock is a parameter. `volatileTailStage`
// places the text in the message tail, so it never touches the cached prefix.
//
// Tokens come from the shared estimator the assembly already uses
// (`textTokens` / `threadTokens`, result-headroom.ts).

import type { ResourceMeterReading } from "@reactive-agents/core";
import type { ProviderRequest } from "./types.js";
import { textTokens, threadTokens } from "./result-headroom.js";
import type { RunBudgetLimits, RunBudgetMeter } from "../kernel/run-budget.js";
import { maxIterationsOf } from "../kernel/state/max-iterations.js";

/** Most tokens the meter line may take (shared estimator), whoever wrote it. */
export const RESOURCE_METER_TOKEN_CAP = 25;

/**
 * The run state the meter reads. `KernelState` satisfies it. Every source is
 * run-scoped: `runMaxIterations` / `runIterationsLeft` (a multi-pass run's
 * budget), the run budget meter and the run's original budget limits.
 */
export interface ResourceMeterState {
  /** Iterations this kernel pass has run. */
  readonly iteration: number;
  /** Model calls this kernel pass has made. */
  readonly llmCalls?: number;
  /** Tokens this kernel pass has spent (used when no run meter is armed). */
  readonly tokens: number;
  readonly meta: {
    readonly maxIterations?: number;
    readonly runMaxIterations?: number;
    readonly runIterationsLeft?: number;
    readonly budgetLimits?: RunBudgetLimits;
    readonly runBudgetLimits?: RunBudgetLimits;
    readonly runBudgetMeter?: RunBudgetMeter;
  };
}

/** The projected request the meter sizes, and the window it is sized against. */
export interface ResourceMeterProjection {
  readonly request: Pick<ProviderRequest, "systemPrompt" | "messages" | "tools">;
  /** The effective context window in tokens (the projection's capability window). */
  readonly window: number;
  /**
   * Wire tokens of the tools array (`ToolSchemaAllocation.spent`). Absent: the
   * request's tool schemas are estimated instead.
   */
  readonly schemaTokens?: number;
}

/**
 * Read the run's resources at the start of an iteration. Pure (`nowMs` is the
 * clock). A field is absent when its source is unknown; a present 0 means used up.
 *
 * - `contextPct`: estimated tokens of the projected request (system prompt,
 *   messages, tools) over `window`, rounded, clamped to 0..100.
 * - `iterationsLeft` / `maxIterations`: the run's iteration budget, counting
 *   the current call (the last call reads 1). Floored at 0.
 * - `tokensLeft`: the run token limit (run limits first, then the pass's)
 *   minus the run meter's tokens (the pass's tokens without a meter), floored at 0.
 * - `msLeft`: the meter's start time plus its time limit, minus `nowMs`, floored at 0.
 * - `cache`: `"hit"` when the last call that reported cache usage read from
 *   the prompt cache, `"miss"` when it read 0.
 */
export function readResourceMeter(
  state: ResourceMeterState,
  projection: ResourceMeterProjection,
  nowMs: number = Date.now(),
): ResourceMeterReading {
  const meta = state.meta;
  const contextPct = contextShare(projection);

  const used = Math.max(state.iteration, state.llmCalls ?? 0);
  const maxIterations = meta.runMaxIterations ?? maxIterationsOf(meta);
  const iterationsLeft = Math.max(0, (meta.runIterationsLeft ?? maxIterationsOf(meta)) - used);

  const tokenLimit = (meta.runBudgetLimits ?? meta.budgetLimits)?.tokenLimit;
  const meter = meta.runBudgetMeter;
  const tokensLeft = tokenLimit !== undefined && Number.isFinite(tokenLimit)
    ? Math.max(0, tokenLimit - (meter?.tokens ?? state.tokens))
    : undefined;

  const msLeft = meter?.startedAtMs !== undefined && meter.timeoutMs !== undefined
    ? Math.max(0, meter.startedAtMs + meter.timeoutMs - nowMs)
    : undefined;

  const cacheRead = meter?.lastCacheReadTokens;
  const cache = cacheRead === undefined ? undefined : cacheRead > 0 ? "hit" as const : "miss" as const;

  return {
    ...(contextPct !== undefined ? { contextPct } : {}),
    iterationsLeft,
    maxIterations,
    ...(tokensLeft !== undefined ? { tokensLeft } : {}),
    ...(msLeft !== undefined ? { msLeft } : {}),
    ...(cache !== undefined ? { cache } : {}),
  };
}

function contextShare(p: ResourceMeterProjection): number | undefined {
  if (!Number.isFinite(p.window) || p.window <= 0) return undefined;
  const tools = p.request.tools;
  const toolTokens = p.schemaTokens ?? (tools.length > 0 ? textTokens(JSON.stringify(tools)) : 0);
  const tokens = textTokens(p.request.systemPrompt) + threadTokens(p.request.messages) + toolTokens;
  return Math.min(100, Math.max(0, Math.round((tokens * 100) / p.window)));
}

/**
 * The meter line for `reading`, e.g.
 * `Meter: ctx 42%, 3/10 iters left, 12k tok left, 40s left, cache hit`.
 * Absent fields are left out; `null` when the reading has none. Numbers are
 * compact (k/M/B, s/m/h/d) so every reading fits {@link RESOURCE_METER_TOKEN_CAP}.
 * Separators are commas: the estimator reads `;` as code and counts it denser.
 */
export function renderResourceMeter(reading: ResourceMeterReading): string | null {
  const items: string[] = [];
  if (reading.contextPct !== undefined) items.push(`ctx ${Math.round(reading.contextPct)}%`);
  if (reading.iterationsLeft !== undefined) {
    const max = reading.maxIterations !== undefined ? `/${compactCount(reading.maxIterations)}` : "";
    items.push(`${compactCount(reading.iterationsLeft)}${max} iters left`);
  }
  if (reading.tokensLeft !== undefined) items.push(`${compactCount(reading.tokensLeft)} tok left`);
  if (reading.msLeft !== undefined) items.push(`${compactDuration(reading.msLeft)} left`);
  if (reading.cache !== undefined) items.push(`cache ${reading.cache}`);
  return items.length === 0 ? null : `Meter: ${items.join(", ")}`;
}

const COUNT_UNITS: ReadonlyArray<readonly [string, number]> = [["B", 1e9], ["M", 1e6], ["k", 1e3]];

/** A whole count in at most 5 characters: 950, 12k, 3M, 999B, 999B+. */
function compactCount(n: number): string {
  const v = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
  if (v >= 1e12) return "999B+";
  for (const [unit, size] of COUNT_UNITS) {
    if (v >= size) return `${Math.floor(v / size)}${unit}`;
  }
  return `${v}`;
}

/** Milliseconds as whole seconds under 2 minutes, minutes under 2 hours, hours under 2 days, else days. */
function compactDuration(ms: number): string {
  const s = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
  if (s < 120) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 120) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${compactCount(Math.floor(h / 24))}d`;
}

/**
 * `text` trimmed and cut to at most `cap` tokens by the shared estimator: the
 * longest prefix (whole code points, trailing space dropped) that fits. Never
 * exceeds the cap; text that fits is returned trimmed and otherwise unchanged.
 */
export function capResourceMeterText(text: string, cap: number = RESOURCE_METER_TOKEN_CAP): string {
  const trimmed = text.trim();
  if (textTokens(trimmed) <= cap) return trimmed;
  const points = Array.from(trimmed);
  // The estimator counts at most 4 chars per token plus framing, so no fitting prefix is longer than cap*4 points.
  let end = Math.min(points.length, Math.max(0, cap) * 4);
  let cut = points.slice(0, end).join("").trimEnd();
  while (end > 0 && textTokens(cut) > cap) {
    end--;
    cut = points.slice(0, end).join("").trimEnd();
  }
  return cut;
}
