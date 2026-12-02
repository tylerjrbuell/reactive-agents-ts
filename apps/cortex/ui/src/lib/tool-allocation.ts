/**
 * The tool schema allocator's per-turn decision, read from a recorded `tool-surface-resolved`
 * event for the LLM-call inspector. Pure and defensive: a trace recorded before the allocator
 * has no `allocation` field and reads as `undefined` (never "every tool shipped full").
 * The shape mirrors core `ToolSurfaceAllocation`; the UI reads the loose recorded JSON.
 */
import { formatContextTokens as formatTokens } from "@reactive-agents/ui-core";

/** How one tool was presented on the wire this turn. */
export type ToolPresentation = "full" | "compact" | "index";

const PRESENTATIONS: readonly ToolPresentation[] = ["full", "compact", "index"];

/** One tool's row: its presentation, the rule behind it (framework reason, shown verbatim) and its wire tokens. */
export interface AllocationRow {
  readonly tool: string;
  readonly presentation: ToolPresentation;
  readonly reason: string;
  readonly tokens: number;
}

/** The allocation as the inspector shows it. */
export interface AllocationView {
  readonly mode: string;
  /** Wire tokens of every full and compact tool. */
  readonly spent: number;
  /** Absent in `all` mode. */
  readonly budget?: number;
  /** Tokens past the budget (pinned and promoted tools never yield to it); 0 when within or unbudgeted. */
  readonly overrun: number;
  readonly counts: Readonly<Record<ToolPresentation, number>>;
  /** Full first, then compact, then index; costliest first within each. */
  readonly rows: readonly AllocationRow[];
}

type Loose = Record<string, unknown>;
const asObj = (v: unknown): Loose | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Loose) : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const presentationOf = (v: unknown): ToolPresentation | undefined => PRESENTATIONS.find((p) => p === v);

/** The allocation a recorded `tool-surface-resolved` event carries; `undefined` when it has none. */
export function allocationOf(event: unknown): AllocationView | undefined {
  const a = asObj(asObj(event)?.allocation);
  if (!a) return undefined;
  const entries = Array.isArray(a.entries) ? a.entries : [];
  const rows = entries.flatMap((e): AllocationRow[] => {
    const o = asObj(e);
    const presentation = presentationOf(o?.presentation);
    if (!o || typeof o.tool !== "string" || presentation === undefined) return [];
    return [{ tool: o.tool, presentation, reason: typeof o.reason === "string" ? o.reason : "", tokens: num(o.tokens) ?? 0 }];
  });
  const counts = { full: 0, compact: 0, index: 0 };
  for (const r of rows) counts[r.presentation] += 1;
  const spent = num(a.spent) ?? rows.reduce((n, r) => (r.presentation === "index" ? n : n + r.tokens), 0);
  const budget = num(a.budget);
  const overrun = num(a.overrun) ?? (budget === undefined ? 0 : Math.max(0, spent - budget));
  const order = (p: ToolPresentation): number => PRESENTATIONS.indexOf(p);
  const sorted = [...rows].sort((x, y) => order(x.presentation) - order(y.presentation) || y.tokens - x.tokens);
  return { mode: typeof a.mode === "string" ? a.mode : "auto", spent, ...(budget === undefined ? {} : { budget }), overrun, counts, rows: sorted };
}

/** The call-header chip: `tools 1.3k / 4.0k`, plus `, over by N` when pinned tools pushed past the budget. */
export function allocationChip(v: AllocationView): { readonly text: string; readonly over: boolean } {
  const base = v.budget === undefined ? `tools ${formatTokens(v.spent)}` : `tools ${formatTokens(v.spent)} / ${formatTokens(v.budget)}`;
  return v.overrun > 0 ? { text: `${base}, over by ${v.overrun.toLocaleString()}`, over: true } : { text: base, over: false };
}
