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
  /** The reason in plain words; an unknown reason is kept as recorded. */
  readonly reasonText: string;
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

/** The event tag the fold reads. */
export const TOOL_SURFACE_EVENT_TAG = "ToolSurfaceResolvedEmitted";

const REASON_TEXT: readonly (readonly [RegExp, string])[] = [
  [/^forbidden-by-contract/, "The run's contract forbids this tool."],
  [/^offer precondition/, "Not offered yet: a precondition for offering it is not met."],
  [/^nothing to discover/, "Nothing to discover: every permitted tool is already visible."],
  [/^nothing to recall yet/, "Nothing to recall yet: no tool has run."],
  [/^abstain is offered after/, "Abstain is offered after the first iteration."],
  [/^final-answer not offered yet/, "final-answer is held back while required tools are still pending."],
  [/^pinned tool no longer registered/, "A tool pinned for this run is no longer registered."],
  [/^shed on the pinning turn/, "Dropped on the first iteration because the context window is too small."],
  [/^listed in the tool index/, "Named in the tool index only. A call by name loads its full schema on the next iteration."],
  [/^past the /, "No room left in the tool index: it is not listed, but a call by name still resolves."],
  [/^pressure-critical/, "Context pressure is critical: only final-answer is offered."],
  [/^lazy-undisclosed/, "Not disclosed yet: the harness reveals a tool once the task requires it or the agent uses or discovers it."],
  [/^classification-pruned/, "Pruned for this task: it is not required or relevant, and the agent was not allowed it by name."],
  [/^recall-overflow gate/, "Recall is withheld until the context window holds a recallable key."],
  [/^harness-scope tool is off the native tool list/, "A harness control tool: with native tool calling it rides the response shape, not the tool list."],
  [/^withheld by plan posture/, "The plan posture withholds it while the plan is built or reviewed."],
];

/**
 * A kernel surface reason in plain words. A `visible: ...` reason is already a sentence, so only its
 * prefix goes; an unknown `hidden: ...` reason comes back as recorded.
 */
export function toolSurfaceReasonText(reason: string): string {
  const body = reason.replace(/^(hidden|visible): /, "");
  if (reason.startsWith("visible: ")) return body;
  if (reason.startsWith("hidden: ")) {
    for (const [pattern, text] of REASON_TEXT) if (pattern.test(body)) return text;
  }
  return reason;
}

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
    const reason = reasons.get(name) ?? "";
    return { name, status, reason, reasonText: toolSurfaceReasonText(reason) };
  });
  rows.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.name.localeCompare(b.name));
  const counts = { callable: 0, listed: 0, hidden: 0 };
  for (const r of rows) counts[r.status]++;
  return { iteration: latestIteration === -Infinity ? 0 : latestIteration, resolutions, rows, counts };
}

/** The rows whose tool name or reason contains `query` (case-insensitive); a blank query keeps every row. */
export function filterToolSurface(rows: readonly ToolSurfaceRow[], query: string): readonly ToolSurfaceRow[] {
  const q = query.trim().toLowerCase();
  if (q === "") return rows;
  return rows.filter((r) => `${r.name} ${r.reason} ${r.reasonText}`.toLowerCase().includes(q));
}
