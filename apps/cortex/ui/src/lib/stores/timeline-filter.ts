// apps/cortex/ui/src/lib/stores/timeline-filter.ts
import type { TraceEvent } from "@reactive-agents/trace";
import type { ConvMessage } from "./trace-store.js";

import { isHarnessEvent, type HarnessRow } from "../harness-rows.js";
import type { ControlRowFacts } from "../run-control-events.js";
import { laneFromPurpose } from "../recorded-call-data.js";

/** `harness` = the harness stepped in (streaks, redirects, early stops, loop guards, verifier; `lib/harness-rows.ts`). */
export type TimelineCategory = "reasoning" | "llm" | "tool" | "control" | "harness" | "aux";
export const ALL_CATEGORIES: readonly TimelineCategory[] = ["reasoning", "llm", "tool", "control", "harness", "aux"];
/** Default-visible set: everything except aux/internal noise. */
export const DEFAULT_VISIBLE = new Set<TimelineCategory>(["reasoning", "llm", "tool", "control", "harness"]);

export interface TimelineRow {
  readonly id: string;
  readonly seq: number;
  readonly ts: number;
  readonly iteration: number;        // 0 = before first ReasoningIterationProgress
  readonly category: TimelineCategory;
  readonly kind: string;             // trace kind, or reasoning-thought/-action/-observation/-final
  readonly title: string;            // collapsed one-liner
  readonly trace?: TraceEvent;       // present for non-reasoning rows
  readonly harness?: HarnessRow;     // present for `harness` rows (label, severity, one-line reason)
  readonly control?: ControlRowFacts; // present for run-control rows (`RunControlRequested` / `RunControlApplied`)
  readonly reasoning?: {
    readonly thought?: string;
    readonly action?: string;
    readonly observation?: string;
    readonly rawResponse?: string;
    readonly messages?: readonly ConvMessage[];
    readonly entropy?: number;
  };
}

const CONTROL_KINDS = new Set([
  "strategy-switched", "verifier-verdict", "guard-fired", "reactive-decision",
  "decision-evaluated", "intervention-dispatched", "intervention-suppressed",
  "curator-decision", "harness-signal-injected",
]);

const AUX_SYSTEM_PROMPT_MARKERS = ["tool classifier", "classify", "respond with only valid json"];

/**
 * Guards that fire on every think pass as instrumentation (what shipped on the
 * wire, how a tool call was extracted). A passing one is routine, so it lives in
 * aux; a non-pass outcome (e.g. `tool_call_extracted` warn = unresolved) stays control.
 */
const PASS_LEVEL_GUARDS = new Set(["wire-request", "tool_call_extracted"]);

/** Per-pass instrumentation guard that passed: hidden by default. */
export function isRoutineGuard(trace: TraceEvent): boolean {
  if (trace.kind !== "guard-fired") return false;
  const t = trace as { guard?: string; outcome?: string };
  return typeof t.guard === "string" && PASS_LEVEL_GUARDS.has(t.guard) && t.outcome === "pass";
}

/** llm-exchange calls that are harness plumbing, not the agent's real reasoning. */
export function isAux(trace: TraceEvent): boolean {
  if (trace.kind === "kernel-state-snapshot") return true;
  if (isRoutineGuard(trace)) return true;
  if (trace.kind !== "llm-exchange") return false;
  const t = trace as Extract<TraceEvent, { kind: "llm-exchange" }>;
  // The recorded purpose is authoritative; the sniffing below is the fallback for traces without one.
  const lane = laneFromPurpose(t.purpose);
  if (lane !== undefined) return lane === "aux";
  if (t.requestKind === "completeStructured") return true;
  const sys = (t.systemPrompt ?? "").toLowerCase();
  return AUX_SYSTEM_PROMPT_MARKERS.some((m) => sys.includes(m));
}

export function categoryOf(trace: TraceEvent): TimelineCategory {
  if (isAux(trace)) return "aux";
  if (trace.kind === "llm-exchange") return "llm";
  if (trace.kind === "tool-call-start" || trace.kind === "tool-call-end") return "tool";
  if (isHarnessEvent(trace)) return "harness";
  if (CONTROL_KINDS.has(trace.kind)) return "control";
  return "aux"; // run-started/-completed/entropy/etc. — not surfaced as primary rows
}

export function filterRows(rows: readonly TimelineRow[], active: ReadonlySet<TimelineCategory>): TimelineRow[] {
  return rows.filter((r) => active.has(r.category));
}

export function countByCategory(rows: readonly TimelineRow[]): Record<TimelineCategory, number> {
  const out: Record<TimelineCategory, number> = { reasoning: 0, llm: 0, tool: 0, control: 0, harness: 0, aux: 0 };
  for (const r of rows) out[r.category] += 1;
  return out;
}
