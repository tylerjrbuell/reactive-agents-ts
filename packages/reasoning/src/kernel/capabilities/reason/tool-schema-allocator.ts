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
 *   1. pinned, full: required, focused, discovered, the agent's own tools
 *      (and harness tools). Never hidden by the budget; an overrun is
 *      recorded instead. On the `local` tier a pinned tool ships compact (the
 *      needed tools are most of a small model's cost).
 *   1c. succeeded, compact: a tool pinned only by a successful call stays at
 *      the form it succeeded in (`succeeded`). In "auto" an unpinned tool
 *      ships compact or as an index stub, so that form is compact, unless the
 *      tool needed promotion to full first (the caller leaves those out of
 *      `succeeded`, and they stay pinned full). Never hidden by the budget.
 *      (A/B 2026-12-01 G2: `notion-update-page` re-pinned at full cost 3,278
 *      tokens per call and overran the budget on 29-30 of 30 csf runs.)
 *   2. promoted, full: the tool's last call failed argument validation.
 *   3a. essential, compact past the budget: the write tool a change request
 *      names and its server's lookup tools (`essential`; A/B 2026-12-01 F1:
 *      `notion-search`/`notion-fetch` left as index lines collapsed csf-update).
 *   3. ranked, compact while it fits: relevance-ranked tools first, then the
 *      remaining tools in configured order. The fill stops at the first tool
 *      that does not fit, so a large relevant tool is never passed over for a
 *      smaller less relevant one.
 *   3b. (opt-in: harness `fullToolSchemaFill`, off by default; never on the
 *      `local` tier) ranked, compact -> full: after the compact fill, walk the
 *      tools it shipped in the same order and upgrade each to full while
 *      `spent - compact + full <= budget`; stop at the first that does not fit.
 *      Spends budget the compact fill left unused so an MCP tool's description
 *      and parameter prose reach the wire. Pending a lift-bar run.
 *   3c. slice: the tools of MCP servers the run loaded or the user attached
 *      (`attached`) fill to max(B, other pinned spend + share), where share =
 *      min(ATTACHED_TOOL_TOKENS, B); the overrun is recorded. Their own pinned
 *      tools count, so the share is a cap over the run, not per call. Loaded
 *      tools fill first, up to `share` of their own spend; what they leave goes
 *      by rules 3 and 4. (QA round 5: 4,353 tokens of pinned tools hid every
 *      tool of a server the run had just loaded.)
 *   4. everything else: one index line (name and purpose). On native FC it
 *      ships as a callable stub (name, purpose, no parameters), billed in
 *      `spent` against the budget in the same relevance order as rule 3; the
 *      first stub that does not fit and every stub after it are dropped (no
 *      entry: not on the wire, still callable by name). Elsewhere it is a line
 *      of the index text, which costs no wire tokens. A call resolves; a
 *      success pins the tool at compact (rule 1c) and an argument error
 *      promotes it to full from the next turn on. If no
 *      domain tool would carry a schema, the first candidate ships compact
 *      anyway (`floor`), so the model is never left with harness tools only.
 *      (A/B 2026-12-01 G1: 30-32 uncounted stubs cost 1.8-2.2K tokens per
 *      call, outside a 4,000 budget, and none was called in 300 runs.)
 *
 * "all" ships every tool full and ignores the budget. "disclosed" (strict
 * `discover`, and lazy disclosure without the index) only presents a set that
 * disclosure already chose: rules 1-2, no ranking, no index; an `essential`
 * tool it did not pin ships compact (the owed tools, comprehend/owed-tools.ts).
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
  /** Wire tokens of every `full`/`compact` tool plus every native-FC index stub (rule 4 bills stubs against the budget). */
  readonly spent: number;
  /** The budget the fill ran against. Absent in "all" mode (no budget). */
  readonly budget?: number;
  /** Tokens over the budget (pinned/promoted tools never yield to it; rule 3c may pass it). 0 when within. */
  readonly overrun: number;
  /** The tools rule 3c served, shipped or not. Absent when the rule did nothing. */
  readonly sliced?: ReadonlySet<string>;
}

/** Wire tokens of one tool at each schema-carrying presentation. */
export interface SchemaCost {
  readonly full: (ts: ToolSchema) => number;
  readonly compact: (ts: ToolSchema) => number;
  /**
   * An `index` tool's wire stub (native FC only; wire-parameter-schema.ts
   * `INDEX_STUB_WIRE_PROFILE`). Recorded on the entry and billed in `spent`
   * against the budget (rule 4). Absent: index lines cost no wire tokens.
   */
  readonly index?: (ts: ToolSchema) => number;
}

/** Wire tokens the loaded and attached MCP tools may use together when the other pinned tools leave less (rule 3c). */
export const ATTACHED_TOOL_TOKENS = 1500;

/** The MCP tools rule 3c serves. A tool that is only in the run's catalog is in neither set. */
export interface AttachedTools {
  /** Tools of a server this run loaded (`load_mcp_server`): served first. */
  readonly loaded: ReadonlySet<string>;
  /** MCP tools the run was offered from the start. */
  readonly attached: ReadonlySet<string>;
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
  /**
   * Tools pinned only by a successful call that ran at compact or as an index
   * stub (rule 1c, see {@link compactSuccessTools}): they ship compact. A name
   * also in `pinned` or `promoted` ships by that rule. Absent: none.
   */
  readonly succeeded?: ReadonlySet<string>;
  /** Relevance order, most relevant first. Names outside `tools` are ignored. */
  readonly ranked: readonly string[];
  /**
   * Tools that ship at least compact whatever the budget says (rule 3a): the
   * write tool a change request names and its server's lookup tools
   * (comprehend/requested-write.ts). An overrun is recorded instead. Absent: none.
   */
  readonly essential?: ReadonlySet<string>;
  /** Tools of MCP servers this run loaded or the user attached (rule 3c). Absent: no slice. */
  readonly attached?: AttachedTools;
  /** Token budget for the tools array. Ignored by "all". */
  readonly budget: number;
  /** Model tier: `local` and `mid` (and `maxContextTokens <= 32_768`) pin compact (rule 1). */
  readonly tier: string;
  /** Effective context window tokens; when `<= 32_768`, pinned domain tools ship compact. */
  readonly maxContextTokens?: number;
  readonly cost: SchemaCost;
  /**
   * Rule 3b (harness switch `fullToolSchemaFill`, off by default): upgrade the
   * compact-filled tools to full while the budget allows. Absent: off.
   */
  readonly fullFill?: boolean;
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

/**
 * Rule 1c's input: tools with a successful call this run and no
 * argument-validation failure anywhere in it. Under "auto" such a tool
 * succeeded at compact or as an index stub, so it stays compact. A tool with
 * an argument error earlier in the run was promoted to full (rule 2) before it
 * succeeded, so it is left out and its success pins it full.
 */
export function compactSuccessTools(steps: readonly ReasoningStep[]): ReadonlySet<string> {
  const argumentError = new Set<string>();
  for (const s of steps) {
    const r = s.metadata?.observationResult;
    if (s.type === "observation" && r?.success === false && !isToolGateRefusal(s) && ARGUMENT_ERROR.test(s.content)) {
      argumentError.add(r.toolName);
    }
  }
  return new Set([...calledOkTools(steps)].filter((name) => !argumentError.has(name)));
}

/** True for a harness affordance (always pinned, never budgeted). */
const isHarness = (ts: ToolSchema): boolean => ts.scope === "harness" || (ts.scope !== "domain" && META_TOOL_SET.has(ts.name));

/** Context window ceiling (tokens) at or below which pinned domain tools ship compact. */
export const COMPACT_PINNED_MAX_CONTEXT_TOKENS = 32_768;

/** True when rule 1 ships pinned domain tools compact (`local`, `mid`, or `<= 32,768` ctx). */
export const compactsPinnedSchemas = (tier: string, maxContextTokens?: number): boolean =>
  tier === "local" || tier === "mid" || (maxContextTokens !== undefined && maxContextTokens <= COMPACT_PINNED_MAX_CONTEXT_TOKENS);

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
    return tokens;
  };

  if (input.mode === "all") {
    const spent = tools.reduce((n, ts) => n + set(ts, "full", "all"), 0);
    return { mode: "all", entries, spent, overrun: 0 };
  }

  // Rules 1-2: pinned and promoted tools ship whatever the budget says.
  const local = input.tier === "local";
  const compactPinned = compactsPinnedSchemas(input.tier, input.maxContextTokens);
  let spent = 0;
  const rest: ToolSchema[] = [];
  for (const ts of tools) {
    if (isHarness(ts)) spent += set(ts, "full", "pinned");
    else if (input.promoted.has(ts.name)) spent += set(ts, "full", "promoted");
    else if (input.pinned.has(ts.name)) spent += set(ts, compactPinned ? "compact" : "full", "pinned");
    else if (input.succeeded?.has(ts.name) === true) spent += set(ts, "compact", "pinned");
    else if (input.mode === "disclosed") spent += set(ts, local || input.essential?.has(ts.name) === true ? "compact" : "full", "disclosed");
    else rest.push(ts);
  }

  // Rule 3c: one limit for the loaded and attached tools, over the spend of every
  // other pinned tool, so a call that pins one of them never raises it.
  const isLoaded = (ts: ToolSchema): boolean => input.attached?.loaded.has(ts.name) === true;
  const isShared = (ts: ToolSchema): boolean => isLoaded(ts) || input.attached?.attached.has(ts.name) === true;
  const spentOn = (match: (ts: ToolSchema) => boolean): number =>
    tools.reduce((n, ts) => (match(ts) ? n + (entries.get(ts.name)?.tokens ?? 0) : n), 0);
  const share = Math.min(ATTACHED_TOOL_TOKENS, input.budget);
  const sharedLimit = Math.max(input.budget, spentOn((ts) => !isShared(ts)) + share);
  const limitOf = (ts: ToolSchema): number => (isShared(ts) ? sharedLimit : input.budget);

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
  const byRelevance = [...ranked, ...rest.filter((t) => !rankedNames.has(t.name))];
  const filled: ToolSchema[] = [];
  const fill = (ts: ToolSchema): void => {
    spent += set(ts, "compact", "ranked");
    filled.push(ts);
  };
  // Rule 3a: essential tools ship compact even past the budget (overrun recorded).
  for (const ts of rest) if (input.essential?.has(ts.name) === true) spent += set(ts, "compact", "ranked");
  // Rule 3c: loaded tools first, up to `share` of their own spend.
  let loadedSpent = spentOn(isLoaded);
  for (const ts of byRelevance) {
    if (!isLoaded(ts) || entries.has(ts.name)) continue;
    const size = cost.compact(ts);
    if (loadedSpent + size > share || spent + size > sharedLimit) break;
    loadedSpent += size;
    fill(ts);
  }
  // A limit stops at the first tool that does not fit it.
  const reached = new Set<number>();
  for (const ts of byRelevance) {
    const limit = limitOf(ts);
    if (entries.has(ts.name) || reached.has(limit)) continue;
    if (spent + cost.compact(ts) > limit) reached.add(limit);
    else fill(ts);
  }

  // Rule 3b (opt-in, `fullFill`): spend the budget the compact fill left over by
  // upgrading those tools to full, in the same relevance order, while the upgrade
  // fits. Stops at the first that does not fit. Never on the local tier, and
  // `spent` never passes the budget here (essential/floor tools are not upgraded).
  if (input.fullFill === true && !local) {
    for (const ts of filled) {
      const upgraded = spent - (entries.get(ts.name)?.tokens ?? 0) + cost.full(ts);
      if (upgraded > input.budget) break;
      spent = upgraded;
      set(ts, "full", "ranked");
    }
  }

  // Rule 4: the rest are index lines. Never strand the model on harness tools
  // alone: with no domain tool carrying a schema, the most relevant (else the
  // first) indexed tool ships compact anyway, and the overrun is recorded.
  const shipsDomain = tools.some((ts) => !isHarness(ts) && entries.has(ts.name));
  const leftover = rest.filter((ts) => !entries.has(ts.name));
  const floorPick = !shipsDomain ? (ranked.find((ts) => !entries.has(ts.name)) ?? leftover[0]) : undefined;
  if (floorPick !== undefined) spent += set(floorPick, "compact", "floor");
  // Index lines in relevance order. A native-FC stub costs wire tokens and is
  // billed against the tool's limit; the first that does not fit it and every one
  // after it are dropped (no entry), so stubs never push `spent` past the limit.
  const stubsReached = new Set<number>();
  for (const ts of byRelevance) {
    if (entries.has(ts.name)) continue;
    const stub = cost.index?.(ts) ?? 0;
    const limit = limitOf(ts);
    if (stub > 0 && (stubsReached.has(limit) || spent + stub > limit)) {
      stubsReached.add(limit);
      continue;
    }
    spent += set(ts, "index", rankedNames.has(ts.name) ? "budget" : "index");
  }
  // Budget-overrun compaction: degrade non-essential disclosed schemas from
  // "full" to "compact" when spent exceeds budget before recording overrun.
  // Rule 1 pinned/harness/promoted tools remain untouched.
  if (spent > input.budget) {
    for (const ts of tools) {
      if (spent <= input.budget) break;
      const entry = entries.get(ts.name);
      if (
        entry === undefined ||
        entry.presentation !== "full" ||
        entry.reason !== "disclosed" ||
        isHarness(ts) ||
        input.essential?.has(ts.name) === true
      ) {
        continue;
      }
      const compactTokens = cost.compact(ts);
      if (compactTokens < entry.tokens) {
        spent = spent - entry.tokens + compactTokens;
        entries.set(ts.name, { presentation: "compact", reason: entry.reason, tokens: compactTokens });
      }
    }
  }
  // Keep `entries` in `tools` order for a stable trace.
  const ordered = new Map(tools.flatMap((ts) => {
    const entry = entries.get(ts.name);
    return entry === undefined ? [] : [[ts.name, entry] as const];
  }));
  const sliced = new Set(sharedLimit > input.budget ? rest.filter(isShared).map((ts) => ts.name) : []);
  return {
    mode: input.mode, entries: ordered, spent, budget: input.budget, overrun: Math.max(0, spent - input.budget),
    ...(sliced.size > 0 ? { sliced } : {}),
  };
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
