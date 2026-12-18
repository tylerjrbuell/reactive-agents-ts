/**
 * Run-level facts the failure dashboard needs that the per-run diagnosis does not
 * carry: which model, provider and strategy ran, when it started, who started it,
 * and how each tool fared. Read straight from the recorded trace events
 * (`run-started`, `tool-call-end`); nothing here re-derives a cause (that is
 * `run-cause.ts`, the framework's own analyzer).
 */
import { isReplacedCall, traceStats, type Trace } from "@reactive-agents/trace";

/** One tool's calls and failures inside one run. */
export interface RunToolStat {
  readonly tool: string;
  readonly calls: number;
  readonly failures: number;
  /** The most repeated failure text of this run for the tool (clipped), absent with no failure. */
  readonly sampleError?: string;
}

/** Facts read from one trace. */
export interface RunTraceFacts {
  readonly model: string;
  readonly provider: string;
  /** `run-started.config.builder.strategy`; absent on traces recorded before it existed. */
  readonly strategy?: string;
  /** The trace has a `run-started` event; one without it (a direct model call, a damaged file) is not a run to count. */
  readonly hasRunStarted: boolean;
  /** `run-started` time, epoch ms; `0` when the trace has no `run-started`. */
  readonly startedAt: number;
  /** Who started the run (`user`, `cortex-chat`, `cortex-utility`, ...), when recorded. */
  readonly origin?: string;
  /** Delegation depth: 0 for a top-level run. */
  readonly depth: number;
  /** Reasoning iterations, from the framework's own trace count (`traceStats.iterations`). */
  readonly iterations: number;
  /** Total tokens the run reported (`traceStats.totalTokens`: the run's `run-completed` total). */
  readonly totalTokens: number;
  readonly tools: readonly RunToolStat[];
}

/** Longest failure text kept per tool; a tool error can carry a whole schema. */
export const ERROR_CLIP = 160;

const rec = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** A tool error as one short line: tool-error wrapper and recovery text removed, whitespace folded, clipped. */
export function clipToolError(raw: string): string {
  const first = raw.split(/\n\s*\n/)[0] ?? raw;
  const unwrapped = first.replace(/^\[Tool error:\s*/i, "").replace(/\]\s*$/, "");
  const one = unwrapped.replace(/\s+/g, " ").trim();
  return one.length > ERROR_CLIP ? `${one.slice(0, ERROR_CLIP - 1)}…` : one;
}

/** Read {@link RunTraceFacts} from a loaded trace. Pure. */
export function traceFacts(trace: Trace): RunTraceFacts {
  let started: Record<string, unknown> | undefined;
  const calls = new Map<string, { calls: number; failures: number; errors: Map<string, number> }>();
  for (const e of trace.events) {
    const ev: Record<string, unknown> = { ...e };
    if (ev["kind"] === "run-started" && started === undefined) started = ev;
    if (e.kind !== "tool-call-end") continue;
    // Ontology (replaced call): a call the harness answered itself never ran the tool and must not count as a tool failure.
    if (isReplacedCall(e)) continue;
    const tool = str(ev["toolName"]);
    if (tool === undefined || typeof ev["ok"] !== "boolean") continue;
    const stat = calls.get(tool) ?? { calls: 0, failures: 0, errors: new Map<string, number>() };
    stat.calls += 1;
    if (ev["ok"] === false) {
      stat.failures += 1;
      const err = str(ev["error"]);
      if (err !== undefined) {
        const clipped = clipToolError(err);
        stat.errors.set(clipped, (stat.errors.get(clipped) ?? 0) + 1);
      }
    }
    calls.set(tool, stat);
  }
  const stats = traceStats(trace);
  const builder = rec(rec(started?.["config"])?.["builder"]);
  const tools: RunToolStat[] = [...calls.entries()]
    .map(([tool, s]) => {
      const top = [...s.errors.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
      return { tool, calls: s.calls, failures: s.failures, ...(top !== undefined ? { sampleError: top } : {}) };
    })
    .sort((a, b) => a.tool.localeCompare(b.tool));
  const strategy = str(builder?.["strategy"]);
  const origin = str(started?.["origin"]);
  return {
    model: str(started?.["model"]) ?? "unknown",
    provider: str(started?.["provider"]) ?? "unknown",
    ...(strategy !== undefined ? { strategy } : {}),
    hasRunStarted: started !== undefined,
    startedAt: num(started?.["timestamp"]) ?? 0,
    ...(origin !== undefined ? { origin } : {}),
    depth: num(started?.["depth"]) ?? 0,
    iterations: stats.iterations,
    totalTokens: stats.totalTokens,
    tools,
  };
}
