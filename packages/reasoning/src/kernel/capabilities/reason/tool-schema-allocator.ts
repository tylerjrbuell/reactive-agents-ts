/**
 * Tool schema allocator: ONE pure function owns the size of the provider
 * `tools:` array each turn (design spec
 * wiki/Architecture/Design-Specs/2026-12-01-tool-schema-allocator.md, D1 of
 * wiki/Research/Harness-Reports/2026-12-01-context-economy-system-map.md).
 *
 * Input: the candidate tools, the run's need signals, a token budget `B`, the
 * tier. Output: each tool's presentation (`full` | `compact` | `index`) with
 * the rule that chose it, and the wire tokens spent. Cost is the one per-tool
 * cost function (`wireEntryTokens` via `wireSchemaCost`), so the allocator,
 * compaction and the per-call schema manifest bill the same unit.
 *
 * Fill order ("auto"), highest first:
 *   1. pinned, full: required, focused, called successfully, discovered, the
 *      agent's own tools (and harness tools). Never hidden by the budget; an
 *      overrun is recorded instead. On the `local` tier a pinned tool ships
 *      compact (the needed tools are most of a small model's cost).
 *   2. promoted, full: the tool's last call failed argument validation.
 *   3a. essential, compact past the budget: the write tool a change request
 *      names and its server's lookup tools (`essential`; A/B 2026-12-01 F1:
 *      `notion-search`/`notion-fetch` left as index lines collapsed csf-update).
 *   3. ranked, compact while it fits: relevance-ranked tools first, then the
 *      remaining tools in configured order. The fill stops at the first tool
 *      that does not fit, so a large relevant tool is never passed over for a
 *      smaller less relevant one.
 *   4. everything else: one index line (name and purpose). On native FC it
 *      ships as a callable stub (name, purpose, no parameters; outside the
 *      budget, its tokens on the entry), elsewhere as a line of the index
 *      text. A call resolves; a success pins the tool and an argument error
 *      promotes it to full from the next turn on. If no
 *      domain tool would carry a schema, the first candidate ships compact
 *      anyway (`floor`), so the model is never left with harness tools only.
 *
 * "all" ships every tool full and ignores the budget. "disclosed" (strict
 * `discover`, and lazy disclosure without the index) only presents a set that
 * disclosure already chose: rules 1-2, no ranking, no index.
 */
import type { ToolSchema } from "../attend/tool-formatting.js";
import { META_TOOLS as META_TOOL_SET } from "../../state/kernel-constants.js";
import type { ReasoningStep } from "../../../types/index.js";
import { isToolGateRefusal } from "../../utils/observation-helpers.js";
import { classifyToolProvenance } from "./wire-facts.js";
import type {
  ToolAllocationReason,
  ToolAllocationRecord,
  ToolAllocatorMode,
  ToolPresentation,
  ToolSurfaceAllocation,
} from "@reactive-agents/core";

// One vocabulary: presentation, reason and mode are core's types (the
// `tool-surface-resolved` event's `allocation` record), never local copies.
export type { ToolAllocationReason, ToolAllocatorMode, ToolPresentation } from "@reactive-agents/core";

/** One tool's allocation, keyed by name in {@link ToolSchemaAllocation.entries}. `tokens` is its wire cost at that presentation (`index`: its native-FC stub, else 0). */
export type ToolAllocationEntry = Omit<ToolAllocationRecord, "tool">;

/**
 * The allocator's output for one turn. The working form of core's
 * {@link ToolSurfaceAllocation}: entries keyed by name for lookup;
 * {@link toSurfaceAllocation} turns it into the serializable event record.
 */
export interface ToolSchemaAllocation {
  readonly mode: ToolAllocatorMode;
  /** One entry per candidate tool, keyed by name. */
  readonly entries: ReadonlyMap<string, ToolAllocationEntry>;
  /** Wire tokens of every `full`/`compact` tool (index stubs are outside the budget; their tokens are on their entries). */
  readonly spent: number;
  /** The budget the fill ran against. Absent in "all" mode (no budget). */
  readonly budget?: number;
  /** Tokens over the budget (pinned/promoted tools never yield to it). 0 when within. */
  readonly overrun: number;
}

/** Wire tokens of one tool at each schema-carrying presentation. */
export interface SchemaCost {
  readonly full: (ts: ToolSchema) => number;
  readonly compact: (ts: ToolSchema) => number;
  /**
   * An `index` tool's wire stub (native FC only; wire-parameter-schema.ts
   * `INDEX_STUB_WIRE_PROFILE`). Recorded on the entry; stubs ride outside the
   * budget and outside `spent`. Absent: index lines cost no wire tokens.
   */
  readonly index?: (ts: ToolSchema) => number;
}

/** Everything the allocator decides from. Pure data: no state, no services. */
export interface AllocatorInput {
  readonly mode: ToolAllocatorMode;
  /** Candidate tools, in configured order (harness tools included; they are always pinned). */
  readonly tools: readonly ToolSchema[];
  /** Need signals (see {@link toolNeedSignals}). */
  readonly pinned: ReadonlySet<string>;
  /** Tools whose last call failed argument validation (see {@link argumentErrorTools}). */
  readonly promoted: ReadonlySet<string>;
  /** Relevance order, most relevant first. Names outside `tools` are ignored. */
  readonly ranked: readonly string[];
  /**
   * Tools that ship at least compact whatever the budget says (rule 3a): the
   * write tool a change request names and its server's lookup tools
   * (comprehend/requested-write.ts). An overrun is recorded instead. Absent: none.
   */
  readonly essential?: ReadonlySet<string>;
  /** Token budget for the tools array. Ignored by "all". */
  readonly budget: number;
  /** Model tier: `local` pins compact (rule 1). */
  readonly tier: string;
  readonly cost: SchemaCost;
}

export { DEFAULT_TOOL_SCHEMA_BUDGET, MIN_TOOL_SCHEMA_BUDGET } from "../../../harness-config.js";

/**
 * True for a domain tool the agent itself brought (a `defineTool` tool or a
 * builtin), as opposed to one an MCP server's catalog brought. Same rule as
 * the wire facts' provenance (`classifyToolProvenance`: MCP = `server/tool`).
 */
export const isAgentTool = (ts: ToolSchema): boolean => {
  const provenance = classifyToolProvenance(ts.name, ts.scope);
  return provenance === "user" || provenance === "builtin";
};

/** The need signals a run has gathered; their union pins a tool (rule 1). */
export interface NeedSignals {
  readonly required: readonly string[];
  readonly focused: readonly string[];
  readonly calledOk: Iterable<string>;
  readonly discovered: Iterable<string>;
  /** The builtin floor (`withTools({ builtins })`) and other consumer-intent floors. */
  readonly floor: readonly string[];
}

/** The pinned set: every need signal plus the agent's own and harness tools among `tools`. */
export function toolNeedSignals(tools: readonly ToolSchema[], need: NeedSignals): ReadonlySet<string> {
  return new Set([
    ...need.required,
    ...need.focused,
    ...need.calledOk,
    ...need.discovered,
    ...need.floor,
    ...tools.filter((ts) => META_TOOL_SET.has(ts.name) || ts.scope === "harness" || isAgentTool(ts)).map((ts) => ts.name),
  ]);
}

/** Tool names with at least one successful call this run (tool-gate refusals never ran). */
export function calledOkTools(steps: readonly ReasoningStep[]): ReadonlySet<string> {
  const ok = new Set<string>();
  for (const s of steps) {
    const r = s.metadata?.observationResult;
    if (s.type === "observation" && r?.success === true && !isToolGateRefusal(s)) ok.add(r.toolName);
  }
  return ok;
}

/**
 * An argument-validation failure, by the messages the tool service's input
 * validator writes (`ToolValidationError`, tools/src/validation/input-validator.ts)
 * and the common wording of an MCP server's own schema rejection.
 */
const ARGUMENT_ERROR = /missing required parameter|parameter "[^"]*" (?:expected|expects|must be)|expects its arguments as a json object|invalid (?:argument|arguments|param|params|parameter|input)|failed validation|validation (?:error|failed)/i;

/** Tools whose LAST call failed argument validation (rule 2). A later success clears it. */
export function argumentErrorTools(steps: readonly ReasoningStep[]): ReadonlySet<string> {
  const last = new Map<string, boolean>();
  for (const s of steps) {
    const r = s.metadata?.observationResult;
    if (s.type !== "observation" || r === undefined || isToolGateRefusal(s)) continue;
    last.set(r.toolName, r.success === false && ARGUMENT_ERROR.test(s.content));
  }
  return new Set([...last].filter(([, err]) => err).map(([name]) => name));
}

/** True for a harness affordance (always pinned, never budgeted). */
const isHarness = (ts: ToolSchema): boolean => ts.scope === "harness" || (ts.scope !== "domain" && META_TOOL_SET.has(ts.name));

/**
 * Allocate this turn's tools array. Pure and deterministic: the same input
 * always gives the same allocation, in the order of `input.tools`.
 */
export function allocateToolSchemas(input: AllocatorInput): ToolSchemaAllocation {
  const { tools, cost } = input;
  const entries = new Map<string, ToolAllocationEntry>();
  const set = (ts: ToolSchema, presentation: ToolPresentation, reason: ToolAllocationReason): number => {
    const tokens = presentation === "full" ? cost.full(ts) : presentation === "compact" ? cost.compact(ts) : (cost.index?.(ts) ?? 0);
    entries.set(ts.name, { presentation, reason, tokens });
    return presentation === "index" ? 0 : tokens;
  };

  if (input.mode === "all") {
    const spent = tools.reduce((n, ts) => n + set(ts, "full", "all"), 0);
    return { mode: "all", entries, spent, overrun: 0 };
  }

  // Rules 1-2: pinned and promoted tools ship whatever the budget says.
  const local = input.tier === "local";
  let spent = 0;
  const rest: ToolSchema[] = [];
  for (const ts of tools) {
    if (isHarness(ts)) spent += set(ts, "full", "pinned");
    else if (input.promoted.has(ts.name)) spent += set(ts, "full", "promoted");
    else if (input.pinned.has(ts.name)) spent += set(ts, local ? "compact" : "full", "pinned");
    else if (input.mode === "disclosed") spent += set(ts, local ? "compact" : "full", "disclosed");
    else rest.push(ts);
  }

  // Rule 3: the rest in relevance order (ranked tools first, then the others
  // in configured order), compact, while they fit. The fill stops at the first
  // tool that does not fit, so a large relevant tool is never passed over for
  // smaller, less relevant ones.
  const byName = new Map(rest.map((ts) => [ts.name, ts]));
  const ranked = [...new Set(input.ranked)].flatMap((n) => {
    const ts = byName.get(n);
    return ts === undefined ? [] : [ts];
  });
  const rankedNames = new Set(ranked.map((ts) => ts.name));
  // Rule 3a: essential tools ship compact even past the budget (overrun recorded).
  for (const ts of rest) if (input.essential?.has(ts.name) === true) spent += set(ts, "compact", "ranked");
  for (const ts of [...ranked, ...rest.filter((t) => !rankedNames.has(t.name))]) {
    if (entries.has(ts.name)) continue;
    const size = cost.compact(ts);
    if (spent + size > input.budget) break;
    spent += set(ts, "compact", "ranked");
  }

  // Rule 4: the rest are index lines. Never strand the model on harness tools
  // alone: with no domain tool carrying a schema, the most relevant (else the
  // first) indexed tool ships compact anyway, and the overrun is recorded.
  const shipsDomain = tools.some((ts) => !isHarness(ts) && entries.has(ts.name));
  const leftover = rest.filter((ts) => !entries.has(ts.name));
  const floorPick = !shipsDomain ? (ranked.find((ts) => !entries.has(ts.name)) ?? leftover[0]) : undefined;
  for (const ts of rest) {
    if (entries.has(ts.name)) continue;
    if (ts === floorPick) spent += set(ts, "compact", "floor");
    else set(ts, "index", rankedNames.has(ts.name) ? "budget" : "index");
  }
  // Keep `entries` in `tools` order for a stable trace.
  const ordered = new Map(tools.flatMap((ts) => {
    const entry = entries.get(ts.name);
    return entry === undefined ? [] : [[ts.name, entry] as const];
  }));
  return { mode: input.mode, entries: ordered, spent, budget: input.budget, overrun: Math.max(0, spent - input.budget) };
}

/** The presentation `name` ships with; a tool outside the allocation ships full. */
export function presentationOf(allocation: ToolSchemaAllocation | undefined, name: string): ToolPresentation {
  return allocation?.entries.get(name)?.presentation ?? "full";
}

/** The tools the allocation lists by index line, in `universe` order. */
export function indexedTools(allocation: ToolSchemaAllocation | undefined, universe: readonly ToolSchema[]): readonly ToolSchema[] {
  if (allocation === undefined) return [];
  return universe.filter((ts) => allocation.entries.get(ts.name)?.presentation === "index");
}

/**
 * The serializable record `tool-surface-resolved` carries (core's
 * {@link ToolSurfaceAllocation}): the same entries as an array, in allocation
 * order, with the same totals.
 */
export function toSurfaceAllocation(allocation: ToolSchemaAllocation): ToolSurfaceAllocation {
  return {
    mode: allocation.mode,
    entries: [...allocation.entries].map(([tool, entry]) => ({ tool, ...entry })),
    spent: allocation.spent,
    ...(allocation.budget !== undefined ? { budget: allocation.budget } : {}),
    overrun: allocation.overrun,
  };
}
