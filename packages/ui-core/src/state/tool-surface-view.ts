/**
 * The tool surface of a run: which tools the model could see and call, and why each other tool
 * was left out. Folded from `ToolSurfaceResolvedEmitted` (core `harness-events.ts`), which the
 * kernel emits once per iteration (one model call). Pure and framework-free: any run or chat UI
 * can answer "why can't the agent see tool X" from it.
 *
 * The event carries `visible` (tools whose schema the model was shown), `callable` (tools it may
 * call; a subset of what was shown, minus a tool the harness gated off after the surface was
 * built) and `reasons` (a `visible: ...` or `hidden: ...` line per tool of the augmented set).
 * A tool that is in none of the three was never registered for the run, so no event can explain it.
 */

/** The slice of a stored or live event this fold reads; the fold ignores every other event type. */
export interface ToolSurfaceEventLike {
  readonly type: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly ts: number;
}

/** `callable`: shown and callable. `listed`: shown, not callable this iteration. `hidden`: not shown. */
export type ToolSurfaceStatus = "callable" | "listed" | "hidden";

/** One tool of the surface. */
export interface ToolSurfaceRow {
  readonly name: string;
  readonly status: ToolSurfaceStatus;
  /** The reason as the kernel recorded it (`hidden: ...` / `visible: ...`); empty when it recorded none. */
  readonly reason: string;
}

/** The latest resolved surface of a run. */
export interface ToolSurfaceView {
  /** The iteration the surface was resolved for. */
  readonly iteration: number;
  /** How many iterations resolved a surface (the view shows the latest). */
  readonly resolutions: number;
  /** Callable first, then listed, then hidden; by name within each. */
  readonly rows: readonly ToolSurfaceRow[];
  readonly counts: Readonly<Record<ToolSurfaceStatus, number>>;
}

const TOOL_SURFACE_EVENT_TAG = "ToolSurfaceResolvedEmitted";

const names = (v: unknown): readonly string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

const reasonsOf = (v: unknown): ReadonlyMap<string, string> => {
  const out = new Map<string, string>();
  if (!Array.isArray(v)) return out;
  for (const r of v) {
    if (r && typeof r === "object" && "tool" in r && "reason" in r && typeof r.tool === "string" && typeof r.reason === "string") out.set(r.tool, r.reason);
  }
  return out;
};

const STATUS_ORDER: Readonly<Record<ToolSurfaceStatus, number>> = { callable: 0, listed: 1, hidden: 2 };

/**
 * The run's latest tool surface, or `undefined` when the run recorded none (an older run, or one
 * that never reached a model call). The highest iteration wins; on a tie the later event does.
 */
export function foldToolSurface(events: readonly ToolSurfaceEventLike[]): ToolSurfaceView | undefined {
  let latest: ToolSurfaceEventLike | undefined;
  let latestIteration = -Infinity;
  let resolutions = 0;
  for (const e of events) {
    if (e.type !== TOOL_SURFACE_EVENT_TAG) continue;
    resolutions++;
    const iteration = typeof e.payload.iteration === "number" ? e.payload.iteration : 0;
    if (iteration >= latestIteration) {
      latest = e;
      latestIteration = iteration;
    }
  }
  if (!latest) return undefined;
  const visible = new Set(names(latest.payload.visible));
  const callable = new Set(names(latest.payload.callable));
  const reasons = reasonsOf(latest.payload.reasons);
  const all = new Set([...visible, ...callable, ...reasons.keys()]);
  const rows: ToolSurfaceRow[] = [...all].map((name) => {
    const status: ToolSurfaceStatus = callable.has(name) ? "callable" : visible.has(name) ? "listed" : "hidden";
    return { name, status, reason: reasons.get(name) ?? "" };
  });
  rows.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.name.localeCompare(b.name));
  const counts = { callable: 0, listed: 0, hidden: 0 };
  for (const r of rows) counts[r.status]++;
  return { iteration: latestIteration === -Infinity ? 0 : latestIteration, resolutions, rows, counts };
}
