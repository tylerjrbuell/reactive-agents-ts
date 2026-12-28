/**
 * Tool Surface Resolver — ONE place computes what the model can see and call
 * each iteration (Adaptive Harness Overhaul Phase 2). Unifies pressure
 * narrowing, lazy disclosure / classification pruning (or the "auto" tool
 * schema allocator), and required-tools gate narrowing, returning a per-tool
 * reason map for `tool-surface-resolved`.
 */

import { filterToolsByRelevance, rankToolsByRelevance, type ToolSchema } from "../attend/tool-formatting.js";
import { DELEGATION_COMPANION, META_TOOLS as META_TOOL_SET, isDelegationTool } from "../../state/kernel-constants.js";
import type { ResolvedHarness } from "../../../harness-config.js";
import { classifyToolProvenance } from "./wire-facts.js";
import {
  allocateToolSchemas,
  toolNeedSignals,
  DEFAULT_TOOL_SCHEMA_BUDGET,
  type AttachedTools,
  type SchemaCost,
  type ToolAllocationEntry,
  type ToolSchemaAllocation,
} from "./tool-schema-allocator.js";
import { schemaCostFor } from "./wire-parameter-schema.js";
import { toolsNamedInTask } from "./named-tools.js";
import { requestedChange } from "@reactive-agents/core";
import { lookupTools, rankForRequestedChange, requestedWriteTools, toolEffectClass } from "../comprehend/requested-write.js";
import { matchesAllowedTool } from "@reactive-agents/tools";

/**
 * Pure prune-set computation for the think-phase tool disclosure.
 *
 * Determines which tools the model actually sees this step. Two load-bearing
 * guarantees (P0 fix 2026-06-04, classifier-prunes-task-tool):
 *  - FLOOR: the caller's explicit `allowedTools` whitelist always survives the
 *    prune in BOTH the lazy and the non-lazy (RA_LAZY_TOOLS=0) arm. The floor
 *    only ADDS to the visible set — it never turns allowedTools into a hard
 *    restriction (that gate lives in act.ts).
 *  - NEVER-PRUNE-TO-META-ONLY: if the pre-prune set had ≥1 non-META domain tool
 *    but the post-prune set has 0, the classifier stranded the model — fall back
 *    to the unpruned set. Does NOT fire for legitimately pure-META tasks.
 *
 * `heuristicRelevant` is the UNPAID fallback for the lazy allow-set. Without it,
 * "no classification" was treated as "nothing is relevant", so lazy disclosure
 * hid every domain tool and the model had to spend an iteration on
 * `discover-tools` to reach a tool the task NAMED BY NAME. Measured 2026-07-28,
 * haiku + qwen3.5, task "Use the sql-query tool …" against a 21-tool surface:
 *
 *   classifier on   iter0 visible = file-write, sql-query, sql-schema, …  6 iters
 *   classifier off  iter0 visible = file-write, recall, discover-tools    9 iters
 *
 * The extra round trip is why the paid classifier appeared to "win" that cell by
 * 8-18% — not superior classification, but being the ONLY thing that populated
 * this set. The never-prune-to-meta-only guard does not catch it either: one
 * floored builtin counts as a domain tool, so the guard sees a non-empty surface
 * while twenty tools stay hidden.
 */
export function computePromptSchemas(opts: {
  effectiveSchemas: readonly ToolSchema[];
  lazyMode: boolean;
  pressureCritical: boolean;
  hasClassification: boolean;
  classifiedRequired: readonly string[];
  classifiedRelevant: readonly string[];
  allowedTools: readonly string[];
  toolsUsed: Iterable<string>;
  discovered: Iterable<string>;
  pruneMinTools: number;
  /**
   * Free keyword-heuristic relevance, consulted ONLY when classification is
   * absent. Empty (the default) reproduces the pre-2026-07-28 surface exactly,
   * so every existing unit pin holds unchanged.
   */
  heuristicRelevant?: readonly string[];
  /**
   * Consumer-intent visibility floor (`withTools({ builtins: [...] })`).
   * ALWAYS in the lazy allow-set — this is the rw-9/rw-7 guarantee, previously
   * obtained by unioning these names into `classifiedRelevant`. Carried
   * separately now so `hasClassification` keeps meaning "a classifier spoke".
   */
  floorTools?: readonly string[];
  /**
   * Explicit `disclosure: "discover"`: `discover-tools` is the floor, so a
   * meta-only surface is the intended turn-1 surface, not a stranded one.
   * Skips the never-prune-to-meta-only fallback.
   */
  strictDiscover?: boolean;
}): readonly ToolSchema[] {
  const {
    effectiveSchemas,
    lazyMode,
    pressureCritical,
    hasClassification,
    classifiedRequired,
    classifiedRelevant,
    allowedTools,
    toolsUsed,
    discovered,
    pruneMinTools,
    heuristicRelevant = [],
    floorTools = [],
  } = opts;

  let promptSchemas: readonly ToolSchema[];
  if (lazyMode) {
    const allowed = new Set<string>([
      ...classifiedRequired,
      ...classifiedRelevant,
      ...floorTools,
      // Only when the classifier said nothing — a live classification is the
      // better signal and must not be widened by keyword noise.
      ...(hasClassification ? [] : heuristicRelevant),
      ...toolsUsed,
      ...discovered,
      ...allowedTools,
    ]);
    promptSchemas = effectiveSchemas.filter(
      (ts) => allowed.has(ts.name) || matchesAllowedTool(ts.name, allowedTools) || META_TOOL_SET.has(ts.name),
    );
  } else {
    promptSchemas =
      hasClassification && !pressureCritical && effectiveSchemas.length > pruneMinTools
        ? effectiveSchemas.filter(
            (ts) =>
              classifiedRequired.includes(ts.name) ||
              classifiedRelevant.includes(ts.name) ||
              matchesAllowedTool(ts.name, allowedTools) ||
              META_TOOL_SET.has(ts.name),
          )
        : effectiveSchemas;
  }

  // Never-prune-to-meta-only guard: when domain tools existed pre-prune but the
  // prune left only META tools, the classifier stranded the model. Restore the
  // unpruned set so the model can still act. Pure-META tasks (0 domain tools
  // pre-prune) are legitimate and do not trip this.
  const preNonMeta = effectiveSchemas.some((ts) => !META_TOOL_SET.has(ts.name));
  const postNonMeta = promptSchemas.some((ts) => !META_TOOL_SET.has(ts.name));
  if (preNonMeta && !postNonMeta && opts.strictDiscover !== true) {
    return effectiveSchemas;
  }
  return promptSchemas;
}

/**
 * Delegation companion rule, the one definition: the `manage-agents` schema(s)
 * from `candidates` (already deny-list filtered) that must join `onSurface`
 * because a delegation tool is on it and the companion is not. Empty when no
 * delegation tool is on the surface, the companion is already there, it is not
 * among the candidates (never invented), or a non-empty allowlist leaves it out.
 * Also used by plan-execute's per-step tool selection.
 */
export function delegationCompanion(
  onSurface: readonly ToolSchema[],
  candidates: readonly ToolSchema[],
  allowedTools: readonly string[],
  requiredTools: readonly string[] = [],
): readonly ToolSchema[] {
  if (!onSurface.some((ts) => isDelegationTool(ts.name)) || onSurface.some((ts) => ts.name === DELEGATION_COMPANION)) return [];
  const permitted = allowedTools.length === 0 || matchesAllowedTool(DELEGATION_COMPANION, allowedTools) || requiredTools.includes(DELEGATION_COMPANION);
  return permitted ? candidates.filter((ts) => ts.name === DELEGATION_COMPANION).slice(0, 1) : [];
}

/** The discovery meta-tool, offered only while a permitted tool is still unloaded. */
const DISCOVER_TOOLS = "discover-tools";

/** Run state a meta-tool offer precondition reads (all already computed by the resolver). */
export interface OfferState {
  /** Permitted domain tools: run catalog ∪ offered set, minus deny-list and META. */
  readonly permittedDomain: readonly ToolSchema[];
  /** Names on the surface after the prune and the never-zero floor. */
  readonly flooredNames: ReadonlySet<string>;
  /** Tools the run has called so far. */
  readonly usedSet: ReadonlySet<string>;
  /** The think turn being resolved. Absent: no rule gates on the iteration. */
  readonly iteration?: number;
  /** True once a `recall(key, content)` write ran this pass. */
  readonly notesSaved?: boolean;
  /** Call time only: a tool result in the thread names a recall key (or calibration says the model uses recall). */
  readonly recallKeySurfaced?: boolean;
  /** True when unloaded lazy MCP servers exist that can still be discovered/loaded. */
  readonly hasUnloadedLazyMcp?: boolean;
}

/**
 * Tools whose result never reaches the stored-result path, so running them
 * leaves nothing for `recall` to fetch: the inline meta-tools (brief / pulse /
 * todo, no ToolService round-trip), the terminal tools, `discover-tools`
 * (compression-exempt in `compressToolResult`) and `recall` itself. Every
 * other tool (domain tools, `find`, `checkpoint`, `activate-skill`) goes
 * through `compressToolResult`, which may store the result and print a
 * `recall("<key>", …)` hint, so `recall` must be offered once one has run.
 */
const RECALL_SILENT_TOOLS: ReadonlySet<string> = new Set([
  "recall",
  DISCOVER_TOOLS,
  "brief",
  "pulse",
  "todo",
  "final-answer",
  "task-complete",
  "context-status",
]);

/** The opt-in abstain meta-tool (`act/meta-tool-handlers.ts` `ABSTAIN_TOOL_NAME`). */
const ABSTAIN = "abstain";

/** One readiness rule: when the tool is useful, and what to tell a model that calls it early. */
interface MetaReadiness {
  /** True when a call can do useful work over run state. */
  readonly offered: (s: OfferState) => boolean;
  /** Reason recorded when the default (non-stable) surface hides the tool. */
  readonly hiddenReason: string;
  /** Model-facing refusal when the stable tool list keeps the tool listed and it is called early. */
  readonly notReady: string;
  /** A call shape that is always ready (e.g. a `recall` write). */
  readonly alwaysReady?: (args: Readonly<Record<string, unknown>>) => boolean;
}

/**
 * Meta-tool readiness: ONE table, read two ways. On the default surface a
 * tool with an entry is offered only while its predicate holds over run
 * state. Under the stable tool list (`harness.stableToolList`) the tool stays
 * listed and a call made before the predicate holds is refused with
 * `notReady` ({@link callNotReadyReason}). Required tools are exempt either
 * way. Why (2026-11-06): models spent early turns on `recall` before any tool
 * had run, when it could only answer "not found"; `discover-tools` with
 * nothing left to load can only answer "nothing new".
 */
const META_OFFER_PRECONDITIONS: Readonly<Record<string, MetaReadiness>> = {
  [DISCOVER_TOOLS]: {
    offered: (s) => s.hasUnloadedLazyMcp === true || s.permittedDomain.some((ts) => !s.flooredNames.has(ts.name)),
    hiddenReason: "hidden: nothing to discover (every permitted tool is visible)",
    notReady: "every tool you may use is already in your tool list. Call the one you need directly.",
  },
  recall: {
    // `recallKeySurfaced` (set at call time) is the sharper test: a stored
    // result named its key in the thread. The resolver falls back to "a
    // non-silent tool has run".
    offered: (s) =>
      s.notesSaved === true ||
      (s.recallKeySurfaced ?? [...s.usedSet].some((name) => !RECALL_SILENT_TOOLS.has(name))),
    hiddenReason: "hidden: nothing to recall yet (no tool has run)",
    notReady:
      "nothing is saved yet. Save a note with recall(key, content), or call a tool first: a stored result names its recall key.",
    alwaysReady: (args) => typeof args.content === "string",
  },
  [ABSTAIN]: {
    offered: (s) => s.iteration === undefined || s.iteration >= 1,
    hiddenReason: "hidden: abstain is offered after the first turn",
    notReady: "attempt the task first. Abstain only when you cannot ground an answer after trying.",
  },
};

/**
 * Call-time readiness check for the stable tool list: the model-facing reason
 * a call to `name` is refused now, or `undefined` when it may run. Reads the
 * same table the default surface hides tools by, so a precondition is declared
 * once. Required tools are never refused here.
 */
export function callNotReadyReason(
  name: string,
  args: Readonly<Record<string, unknown>>,
  state: OfferState,
  requiredTools: readonly string[],
): string | undefined {
  const rule = META_OFFER_PRECONDITIONS[name];
  if (rule === undefined || requiredTools.includes(name)) return undefined;
  if (rule.alwaysReady?.(args) === true || rule.offered(state)) return undefined;
  return rule.notReady;
}

/** Trace `guard` name of the event recording `recall` listed before it is ready (recall from start). */
export const RECALL_FROM_START_GUARD = "recall-from-start";

/** Reason-map prefix for `recall` listed early by recall from start. */
export const RECALL_FROM_START_REASON = "visible: listed from the first turn (recall from start)";

/**
 * Recall from start is active when the harness switch is on and calibration
 * keeps `recall` on the wire once a tool has run (`uses-recall` forces the
 * recall overflow gate on, think.ts). Elsewhere `recall` joins only when a
 * stored result names a key, so listing it early would bring back the blind
 * recall the overflow gate removed: the switch does nothing there.
 */
export function recallFromStartActive(
  harness: Pick<ResolvedHarness, "recallFromStart">,
  observationHandling: string | undefined,
): boolean {
  return harness.recallFromStart === true && observationHandling === "uses-recall";
}

/** The pass's pinned tool list (stable tool list mode), carried on `state.meta`. */
export interface StableToolListPin {
  /** Visible tool names, in order. Only ever grows within a pass. */
  readonly pinned: readonly string[];
  /** Names the head-truncation guard dropped on the pinning turn; never re-added unless used or discovered. */
  readonly shed: readonly string[];
  /** The iteration the list was pinned on (the only turn the guard may drop tools). */
  readonly pinnedAt: number;
}

declare module "../../state/kernel-state.js" {
  interface KernelMeta {
    /** Stable tool list pin (`harness.stableToolList`); absent when the mode is off. */
    readonly stableToolList?: StableToolListPin;
  }
}

/** Keyword top-k for the never-zero floor (spec 2026-11-06 §12.3: k=5). */
const FLOOR_KEYWORD_TOP_K = 5;

/** True when the task text names the tool (exact, spaced, or namespaced slug). */
function taskNamesTool(taskLower: string, name: string): boolean {
  const lower = name.toLowerCase();
  const slug = lower.includes("/") ? (lower.split("/").pop() ?? lower) : lower;
  return [lower, slug, slug.replace(/[-_]/g, " ")].some((v) => v.length > 0 && taskLower.includes(v));
}

/**
 * Never-zero floor (spec 2026-11-06 §12.3, F3). Called only when the pruned
 * surface holds no domain tool while the permitted set does. Draws from the
 * PERMITTED set only, never from un-opted builtins: required and builtin-floor
 * tools, tools the task names, and the free keyword top-5 (no LLM call). Empty
 * when all three are empty; `discover-tools` then stays offered over a
 * non-empty catalog.
 */
export function neverZeroFloor(
  permittedDomain: readonly ToolSchema[],
  inputs: Pick<ToolSurfaceInputs, "requiredTools" | "floorTools" | "taskText">,
): readonly ToolSchema[] {
  const taskText = inputs.taskText ?? "";
  const taskLower = taskText.toLowerCase();
  const pinned = new Set([...inputs.requiredTools, ...(inputs.floorTools ?? [])]);
  const keyword = new Set(
    taskText
      ? filterToolsByRelevance(taskText, permittedDomain).primary.slice(0, FLOOR_KEYWORD_TOP_K).map((ts) => ts.name)
      : [],
  );
  return permittedDomain.filter(
    (ts) => pinned.has(ts.name) || (taskText !== "" && taskNamesTool(taskLower, ts.name)) || keyword.has(ts.name),
  );
}

export interface ToolSurfaceInputs {
  /** Post-augmentation schema list (meta-tools already appended by think.ts). */
  readonly augmented: readonly ToolSchema[];
  /** Schema used for the pressure-critical final-answer-only arm. */
  readonly finalAnswerSchema: ToolSchema;
  readonly lazyMode: boolean;
  readonly pressureCritical: boolean;
  readonly hasClassification: boolean;
  readonly requiredTools: readonly string[];
  /** Tools required by active RunContract goals (`ToolCalled` requirements); visible even under strict discover, bounded by allowedTools/forbiddenTools. */
  readonly goalRequiredTools?: readonly string[];
  readonly relevantTools: readonly string[];
  readonly allowedTools: readonly string[];
  readonly toolsUsed: Iterable<string>;
  readonly discovered: Iterable<string>;
  /** Tools the required-tools gate blocked this iteration (state.meta.gateBlockedTools). */
  readonly gateBlockedTools: readonly string[];
  /** Required tools still unsatisfied (drives the gate narrowing). */
  readonly missingRequiredTools: readonly string[];
  readonly pruneMinTools: number;
  /**
   * Contract-declared deny-list (`RunContract.constraints.forbidden-tool`, via
   * `forbiddenTools(contract)`). A HARD boundary: it is applied last and beats
   * every floor — required, allowed, and META alike. Absent/empty → the surface
   * is byte-identical to a run without a contract.
   */
  readonly forbiddenTools?: readonly string[];
  /**
   * The FULL run-level tool catalog (`KernelInput.allToolSchemas`) — the set
   * discover-tools lists from. `augmented` is the engine's PRE-FILTERED subset;
   * a discovered tool whose schema lives only here must still surface, or
   * discovery is a dead-end for exactly the built-ins the runtime filter
   * withholds (live regression 01KX6KY8ANMXC1BSQ1SNJN3DAP, 2026-07-10: model
   * called discover-tools 4 consecutive iterations, handler said "now
   * callable", surface never changed). Only names in `discovered` are resolved
   * from here — the catalog alone discloses nothing.
   */
  readonly catalog?: readonly ToolSchema[];
  /**
   * The task text, used to seed the lazy allow-set from the FREE keyword
   * heuristic when no classification is available (see `computePromptSchemas`).
   * Omitted → no heuristic seeding, i.e. the pre-2026-07-28 surface.
   */
  readonly taskText?: string;
  /**
   * Consumer-intent visibility floor (`KernelInput.builtinFloorTools`).
   * See `computePromptSchemas`.
   */
  readonly floorTools?: readonly string[];
  /** Resolved harness config for this run — the ONLY source for mechanism
   *  switches at this site. Threaded from `KernelInput.harness` by think.ts. */
  readonly harness: ResolvedHarness;
  /** The think turn being resolved (readiness rules that gate on it). */
  readonly iteration?: number;
  /**
   * Meta tools the caller left out of `augmented` because they are not ready
   * (e.g. `final-answer` before its visibility rule holds), with the reason.
   * Recorded in `reasons` so a tool leaving the surface always says why.
   */
  readonly withheld?: ReadonlyMap<string, string>;
  /**
   * The pass's pinned list when `harness.stableToolList` is on and an earlier
   * turn pinned it. Absent on the pinning turn. Ignored when the mode is off.
   */
  readonly pin?: StableToolListPin;
  /**
   * The tool schema allocator's settings (tool-schema-allocator.ts): the
   * tools-array budget in wire tokens, the tier, the cost function and the
   * need signals the surface inputs do not already carry. Absent: the
   * default budget, the `mid` tier, the default wire cost, and `toolsUsed`
   * standing in for "called successfully".
   */
  readonly allocator?: AllocatorSettings;
  /**
   * The owed tools (comprehend/owed-tools.ts): the write tool a requested
   * change names and its server's lookup tools, the set the exit gate's open
   * work demands. A visibility pin in every disclosure mode, shipped at least
   * compact, so the gate never demands a tool the surface hid (2026-12-02
   * small-model report, D1). Bounded by permission (deny-list, a non-empty
   * allowlist) and dropped by the pressure arm. Absent: none.
   */
  readonly owedTools?: readonly string[];
  /**
   * Recall from start (`harness.recallFromStart`, active only when
   * calibration keeps `recall` on the wire once a tool has run): `recall` is
   * read the stable-list way, listed from the first turn and refused at call
   * time until ready ({@link callNotReadyReason}), instead of joining the
   * list after the first tool. Absent: the default hide.
   */
  readonly recallFromStart?: boolean;
  /** Lazy MCP loader tool names (e.g. `load_mcp_server`) kept visible on iter 0 under strictDiscover when unloaded servers exist. */
  readonly lazyLoadTools?: readonly string[];
}

/** See {@link ToolSurfaceInputs.allocator}. */
export interface AllocatorSettings {
  readonly budget: number;
  readonly tier: string;
  readonly maxContextTokens?: number;
  readonly cost: SchemaCost;
  /** `withTools({ focusedTools })`: always pinned. */
  readonly focused?: readonly string[];
  /** Tools with a successful call this run. Absent: `toolsUsed`. */
  readonly calledOk?: Iterable<string>;
  /** Tools whose last call failed argument validation (promoted to full). */
  readonly argumentErrors?: ReadonlySet<string>;
  /**
   * Under "auto": the successfully called tools that stay compact (rule 1c,
   * `compactSuccessTools`). A called tool outside it is pinned full. Absent:
   * every successfully called tool is pinned full.
   */
  readonly compactSuccess?: ReadonlySet<string>;
  /** Under "auto": the loaded and attached MCP tools (allocator rule 3c). Absent: no slice. */
  readonly attached?: AttachedTools;
}

export interface ResolvedToolSurface {
  /**
   * The stage-1 (pressure-armed) schema universe the resolver pruned FROM —
   * augmented set, or final-answer-only under critical pressure (non-lazy).
   * The tool-call resolver heals model-named calls against this, not against
   * `visible`: a hallucinated-but-real tool name should still resolve.
   */
  readonly universe: readonly ToolSchema[];
  /** What the system prompt's tool reference shows this iteration. */
  readonly visible: readonly ToolSchema[];
  /**
   * What the FC `tools` parameter offers — `visible` further narrowed to
   * missing-required + META while the required-tools gate is blocking.
   * Always a subset of `visible`.
   */
  readonly callable: readonly ToolSchema[];
  /**
   * Why each tool in `augmented` is visible or hidden — first matching rule
   * wins. The rw-9 diagnosis that took a debug tap, as data.
   */
  readonly reasons: ReadonlyMap<string, string>;
  /**
   * Each tool's presentation (`full` | `compact` | `index`), why, and the
   * wire tokens spent (tool-schema-allocator.ts). The wire array renders by
   * it, the tool index lists its `index` tools, compaction reads `spent`.
   */
  readonly allocation?: ToolSchemaAllocation;
  /**
   * Owed tools (`inputs.owedTools`) the owed pin put on this turn's surface:
   * appended past the disclosure rule, or (under "auto") made essential
   * beyond the change ranking's own set. Absent when none.
   */
  readonly owedPinned?: readonly string[];
}

/**
 * Harness-scope tool: the `scope` field when set, else `META_TOOLS` membership.
 * One predicate for the native-FC wire strip (think.ts) and the
 * `tool-surface-resolved` label, so the trace cannot disagree with the wire.
 */
export function isHarnessScopedTool(ts: ToolSchema): boolean {
  return ts.scope === "harness" || (ts.scope !== "domain" && META_TOOL_SET.has(ts.name));
}

/** Reason a harness-scope tool is not on the native-FC tool list. */
export const OFF_NATIVE_WIRE_REASON =
  "hidden: harness-scope tool is off the native tool list (control rides the response shape)";

/** First-match visibility reason for a tool that survived resolution. */
function visibleReason(
  name: string,
  inputs: ToolSurfaceInputs,
  usedSet: ReadonlySet<string>,
  discoveredSet: ReadonlySet<string>,
  heuristicSet: ReadonlySet<string>,
  strictDiscover: boolean,
  withinBudget: boolean,
  autoMode: boolean,
  entry?: ToolAllocationEntry,
  namedSet: ReadonlySet<string> = new Set(),
  sliced = false,
): string {
  if (inputs.requiredTools.includes(name) || (inputs.goalRequiredTools ?? []).includes(name)) return "required";
  if (META_TOOL_SET.has(name)) return "meta-floor";
  // Under strict discover these lists bound permission, not visibility, so
  // they are never the reason a tool shows (a discovered tool said
  // "allowed-floor" before 2026-11-10). Under the allocator ("auto") the
  // allowlist bounds permission too.
  if (!strictDiscover && !autoMode && matchesAllowedTool(name, inputs.allowedTools)) return "allowed-floor";
  if (!strictDiscover && inputs.relevantTools.includes(name)) return "relevant";
  if (!strictDiscover && (inputs.floorTools ?? []).includes(name)) return "builtins-floor";
  // Ranked below `relevant` so a classified run never reports this reason.
  if (heuristicSet.has(name)) return "heuristic-relevant (unclassified run)";
  if (usedSet.has(name)) return "already-used";
  if (discoveredSet.has(name)) return "discovered";
  if ((inputs.owedTools ?? []).includes(name)) return "owed (the requested change names it or looks up its target; the exit gate demands it)";
  if ((inputs.allocator?.focused ?? []).includes(name)) return "focused";
  if (autoMode && entry?.reason === "pinned") return "agent-tool floor (defined by the agent or a builtin; only MCP tools are budgeted)";
  if (autoMode && entry?.reason === "ranked") {
    return sliced ? "loaded or attached MCP server, within its own share of the tools array" : "admitted in relevance rank within the tool-schema budget";
  }
  if (autoMode && entry?.reason === "floor") return "never-strand floor (no domain tool fit the tool-schema budget)";
  if (namedSet.has(name)) return "named in the task (pinned; permission still bounds it)";
  if (withinBudget) return `within-budget (at most ${inputs.pruneMinTools} domain tools: all disclosed)`;
  return inputs.lazyMode ? "lazy-fallback (never-prune-to-meta-only)" : "unpruned";
}

/**
 * Resolve the entire per-iteration tool surface in one pass.
 *
 * Behavior-identical composition of the three legacy stages, in their
 * original order: pressure narrow → computePromptSchemas → gate narrow.
 *
 * Stable tool list (`harness.stableToolList`, opt-in): nothing narrows the
 * list after the pinning turn. The pressure arm, the offer preconditions and
 * the gate narrowing do not remove tools; readiness is refused at call time
 * ({@link callNotReadyReason}) and steering rides `Guidance:`. With a `pin`,
 * the visible list is the pinned list plus any newly visible tool appended at
 * the end (discovered, used), so the tool block keeps its prefix.
 */
export function resolveToolSurface(inputs: ToolSurfaceInputs): ResolvedToolSurface {
  const stable = inputs.harness.stableToolList === true;
  // Stable mode: the pressure arm would cut the list mid-run, so it is off.
  const pressureCritical = inputs.pressureCritical && !stable;
  const usedSet = new Set(inputs.toolsUsed);
  const discoveredSet = new Set(inputs.discovered);

  // Stage 0 — contract deny-list. Applied to the schema universe BEFORE any
  // floor can re-admit a tool, because `universe` is what the tool-call
  // resolver heals model-named calls against: a hallucinated forbidden name
  // must not resolve back into an executable call. Deny therefore beats
  // required / allowed / META by construction, not by ordering luck.
  const denied = new Set(inputs.forbiddenTools ?? []);
  const permitted = (xs: readonly ToolSchema[]): readonly ToolSchema[] =>
    denied.size === 0 ? xs : xs.filter((ts) => !denied.has(ts.name));

  // Discovered-from-catalog union (01KX6KY8 fix): a name the model discovered
  // whose schema exists ONLY in the full catalog joins the pre-prune set —
  // otherwise "Tools you discover become callable in your next response" is a
  // lie for every tool the runtime pre-filter withheld. Dedupe by name: the
  // `augmented` schema wins when both carry it. Runs BEFORE `permitted`, so
  // the contract deny-list beats discovery by construction; the pressure arm
  // below still replaces the whole set, so discovery never re-widens it.
  const augmentedNames = new Set(inputs.augmented.map((ts) => ts.name));
  const allowedByWhitelist = (n: string): boolean =>
    inputs.allowedTools.length === 0 || META_TOOL_SET.has(n) || inputs.requiredTools.includes(n) || matchesAllowedTool(n, inputs.allowedTools);
  const discoveredFromCatalog: readonly ToolSchema[] = (inputs.catalog ?? []).filter(
    (ts) => discoveredSet.has(ts.name) && !augmentedNames.has(ts.name) && allowedByWhitelist(ts.name),
  );

  const augmented = permitted([...inputs.augmented, ...discoveredFromCatalog]);

  // Stage 1 — context-pressure hard gate (non-lazy arm only; under lazy mode
  // the disclosure filter owns visibility and premature narrowing induces
  // panic dumps on local models).
  const effectiveSchemas: readonly ToolSchema[] =
    pressureCritical && !inputs.lazyMode
      ? permitted([inputs.finalAnswerSchema])
      : augmented;

  // Explicit `.withTools({ disclosure: "discover" })` (harness.disclosureMode,
  // set from the config layer only, never a tier default): load on demand.
  // Visible = meta + required + used + discovered. allowedTools and the
  // builtin floor bound PERMISSION here (the catalog discover-tools lists
  // from), never visibility; no relevance, keyword or never-zero picks —
  // discover-tools is the floor.
  const strictDiscover = inputs.lazyMode && inputs.harness.disclosureMode === "discover";

  // Within-budget rule (2026-11-12): visibility comes from the configured tool
  // SET, not from prose similarity. Lazy disclosure saves tokens only on a
  // large set; with at most `pruneMinTools` domain tools every one is shown, so
  // "what is bitcoin worth" can never hide `crypto-price`. Explicit
  // `disclosure: "discover"` stays strict at any size. Deterministic, no LLM.
  const domainCount = effectiveSchemas.filter((ts) => !META_TOOL_SET.has(ts.name)).length;
  // A live classification or declared required tools are explicit narrowing
  // intent and keep the prune (their pins are unchanged); the default,
  // unclassified surface is what this rule governs. An enabled tool index
  // (`harness.toolIndex`, opt-in) is itself the disclosure mechanism: it lists
  // every hidden tool by name, so it keeps the prune.
  const withinBudget =
    inputs.lazyMode &&
    !strictDiscover &&
    inputs.harness.toolIndex !== true &&
    !inputs.hasClassification &&
    domainCount <= inputs.pruneMinTools;

  // Free keyword relevance over the SAME schema set the prune runs on. Computed
  // only when it can be used (no classification, lazy mode, task text present)
  // so the classified path pays nothing for it.
  // The tool schema allocator ("auto": lazy disclosure with the tool index,
  // not strict discover) owns visibility instead of the prune: every
  // permitted tool ships full, compact, or as an index line, within the
  // tools-array budget (tool-schema-allocator.ts).
  const autoMode = inputs.lazyMode && !strictDiscover && inputs.harness.toolIndex === true;
  const settings = inputs.allocator ?? defaultAllocatorSettings();
  const heuristicRelevant: readonly string[] =
    !autoMode && !strictDiscover && !withinBudget && !inputs.hasClassification && inputs.lazyMode && inputs.taskText
      ? filterToolsByRelevance(inputs.taskText, effectiveSchemas).primary.map((ts) => ts.name)
      : [];
  const heuristicSet = new Set(heuristicRelevant);
  const calledOk = [...(settings.calledOk ?? usedSet)];
  const goalRequiredSet = new Set(
    (inputs.goalRequiredTools ?? []).filter(
      (n) => !denied.has(n) && (inputs.allowedTools.length === 0 || matchesAllowedTool(n, inputs.allowedTools)),
    ),
  );
  const need = (tools: readonly ToolSchema[], called: readonly string[] = calledOk): ReadonlySet<string> => toolNeedSignals(tools, {
    required: [...inputs.requiredTools, ...goalRequiredSet],
    focused: settings.focused ?? [],
    calledOk: called,
    discovered: discoveredSet,
    floor: [...(strictDiscover ? (inputs.lazyLoadTools ?? []) : [...(inputs.floorTools ?? []), ...(inputs.lazyLoadTools ?? [])]), ...(stable ? (inputs.pin?.pinned ?? []) : [])],
  });
  const change = autoMode ? changeRanking(inputs, effectiveSchemas) : undefined;
  // Owed tools (comprehend/owed-tools.ts) are a visibility pin in every mode:
  // the allocator's essential set under "auto", appended below otherwise.
  // Permission still bounds them: the deny-list (`permitted`) and a non-empty allowlist.
  // The tools the task names outright (named-tools.ts) ride the same pin;
  // strict discover too: naming a tool is the task's own disclosure, and only
  // tools already in the permitted catalog can be named into view.
  const permittedDomain = dedupeByName(permitted([...inputs.augmented, ...(inputs.catalog ?? [])]))
    .filter((ts) => !META_TOOL_SET.has(ts.name));
  const namedSet = new Set(toolsNamedInTask(inputs.taskText, permittedDomain));
  const owedSet = new Set(
    [...(inputs.owedTools ?? []), ...namedSet].filter((n) => inputs.allowedTools.length === 0 || matchesAllowedTool(n, inputs.allowedTools) || inputs.requiredTools.includes(n)),
  );
  const focusedSet = new Set(
    (settings.focused ?? []).filter((n) => inputs.allowedTools.length === 0 || matchesAllowedTool(n, inputs.allowedTools) || inputs.requiredTools.includes(n)),
  );
  const essential = new Set([...(change?.essential ?? []), ...owedSet]);
  // Rule 1c: a successful call pins the tool at the form it succeeded in
  // (compact), unless it needed promotion to full first.
  const compactSuccess = settings.compactSuccess ?? new Set<string>();
  const autoAllocation = autoMode ? allocateToolSchemas({
    mode: "auto",
    tools: effectiveSchemas,
    pinned: need(effectiveSchemas, calledOk.filter((n) => !compactSuccess.has(n))),
    succeeded: compactSuccess,
    promoted: settings.argumentErrors ?? new Set(),
    ranked: change?.ranked ?? [],
    ...(change !== undefined || essential.size > 0 ? { essential } : {}),
    ...(settings.attached !== undefined ? { attached: settings.attached } : {}),
    budget: settings.budget,
    tier: settings.tier,
    ...(settings.maxContextTokens !== undefined ? { maxContextTokens: settings.maxContextTokens } : {}),
    cost: settings.cost,
    ...(inputs.harness.fullToolSchemaFill === "adaptive" ? { fullFill: true } : {}),
  }) : undefined;

  // Stage 2 — lazy disclosure / classification pruning (+ floors + guard).
  // Skipped when the domain set is within budget (see above) and under the
  // allocator, which decides the same thing by need, rank and budget.
  // A tool ships when it carries a schema; an index line or a dropped stub (no entry) does not.
  const pruned = autoAllocation !== undefined
    ? effectiveSchemas.filter((ts) => {
        const p = autoAllocation.entries.get(ts.name)?.presentation;
        return p === "full" || p === "compact";
      })
    : withinBudget ? effectiveSchemas : computePromptSchemas({
    effectiveSchemas,
    lazyMode: inputs.lazyMode,
    pressureCritical,
    hasClassification: inputs.hasClassification,
    classifiedRequired: [...inputs.requiredTools, ...goalRequiredSet],
    classifiedRelevant: strictDiscover ? [] : inputs.relevantTools,
    allowedTools: strictDiscover ? [] : inputs.allowedTools,
    toolsUsed: usedSet,
    discovered: discoveredSet,
    pruneMinTools: inputs.pruneMinTools,
    heuristicRelevant,
    floorTools: strictDiscover ? (inputs.lazyLoadTools ?? []) : [...(inputs.floorTools ?? []), ...(inputs.lazyLoadTools ?? [])],
    strictDiscover,
  });

  // Stage 2b — the permitted set's disclosure rules (spec 2026-11-06 §12.3, F3).
  // Permitted domain = run catalog ∪ offered set, minus the deny-list and META.
  const pressureArm = pressureCritical && !inputs.lazyMode;
  // Owed and task-named tools the disclosure rule left out ship anyway (strict discover, the
  // lazy prune, a catalog-only owed tool under "auto"); the pressure arm's
  // final-answer-only narrowing is deliberate and stays.
  const prunedNames = new Set(pruned.map((ts) => ts.name));
  const owedAdded: readonly ToolSchema[] = pressureArm
    ? []
    : permittedDomain.filter((ts) => owedSet.has(ts.name) && !prunedNames.has(ts.name));
  const goalAdded: readonly ToolSchema[] = pressureArm
    ? []
    : permittedDomain.filter((ts) => goalRequiredSet.has(ts.name) && !prunedNames.has(ts.name) && !owedSet.has(ts.name));
  const focusedAdded: readonly ToolSchema[] = pressureArm
    ? []
    : permittedDomain.filter((ts) => focusedSet.has(ts.name) && !prunedNames.has(ts.name) && !owedSet.has(ts.name) && !goalRequiredSet.has(ts.name));
  const budgeted = owedAdded.length > 0 || goalAdded.length > 0 || focusedAdded.length > 0 ? [...pruned, ...owedAdded, ...goalAdded, ...focusedAdded] : pruned;
  // Never-zero floor: a surface with no domain tool while some tool is
  // permitted gets the floor's picks (the pressure arm's final-answer-only
  // narrowing is deliberate and stays). A task-named pin alone does not count
  // as a surviving domain tool: the floor still adds the required tools.
  const budgetedNames = new Set(budgeted.map((ts) => ts.name));
  const namedOnly = (ts: ToolSchema): boolean => namedSet.has(ts.name) && !(inputs.owedTools ?? []).includes(ts.name);
  const floor: readonly ToolSchema[] =
    !pressureArm && !strictDiscover && !pruned.some((ts) => !META_TOOL_SET.has(ts.name)) && !owedAdded.some((ts) => !namedOnly(ts)) && permittedDomain.length > 0
      ? neverZeroFloor(permittedDomain, inputs).filter((ts) => !budgetedNames.has(ts.name))
      : [];
  // Delegation companion: `manage-agents` rides with any spawn or agent-* tool
  // on the surface (their descriptions tell the model to call it to await a
  // background child). Permission bounds it: deny-list (`permittedDomain`) and
  // a non-empty allowlist; never invented when it is not registered.
  const preCompanion = [...budgeted, ...floor];
  const companion: readonly ToolSchema[] = pressureArm
    ? []
    : delegationCompanion(preCompanion, permittedDomain, inputs.allowedTools, inputs.requiredTools);
  const companionNames = new Set(companion.map((ts) => ts.name));
  const floored = [...preCompanion, ...companion];
  // Offer gating (META_OFFER_PRECONDITIONS): a meta-tool whose precondition
  // fails over run state is withheld; required tools are exempt. Stable mode
  // keeps it listed (`notReady`) and refuses the call instead; recall from
  // start does the same for `recall` alone.
  const flooredNames = new Set(floored.map((ts) => ts.name));
  const offerState: OfferState = {
    permittedDomain,
    flooredNames,
    usedSet,
    ...(inputs.iteration !== undefined ? { iteration: inputs.iteration } : {}),
    ...((inputs.lazyLoadTools?.length ?? 0) > 0 ? { hasUnloadedLazyMcp: true } : {}),
  };
  const offerHidden = new Map<string, string>();
  const notReady = new Map<string, string>();
  for (const [name, rule] of Object.entries(META_OFFER_PRECONDITIONS)) {
    if (flooredNames.has(name) && !inputs.requiredTools.includes(name) && !rule.offered(offerState)) {
      const listed = stable || name === "recall";
      (listed ? notReady : offerHidden).set(name, rule.hiddenReason);
    }
  }
  const fresh = agentToolsFirst(offerHidden.size > 0 ? floored.filter((ts) => !offerHidden.has(ts.name)) : floored);
  const floorNames = new Set(floor.map((ts) => ts.name));

  // Stable mode with a pin: the pinned list in pinned order, then any newly
  // visible tool appended (a shed tool returns only once used or discovered).
  const pin = stable ? inputs.pin : undefined;
  const pinnedSet = new Set(pin?.pinned ?? []);
  const shed = new Set(pin?.shed ?? []);
  const known = new Map(dedupeByName([...augmented, ...floor, ...companion, ...permittedDomain]).map((ts) => [ts.name, ts]));
  const pinnedSchemas: readonly ToolSchema[] = (pin?.pinned ?? []).flatMap((n) => {
    const ts = known.get(n);
    return ts !== undefined && !denied.has(n) ? [ts] : [];
  });
  const visible: readonly ToolSchema[] = pin === undefined
    ? fresh
    : [
        ...pinnedSchemas,
        ...fresh.filter(
          (ts) => !pinnedSet.has(ts.name) && (!shed.has(ts.name) || usedSet.has(ts.name) || discoveredSet.has(ts.name)),
        ),
      ];

  // Stage 3 — required-tools gate narrowing (previously buildToolSchemas):
  // while the gate is actively blocking AND required tools are unsatisfied,
  // the FC offer narrows to missing-required + META so models without
  // tool_choice support stop re-selecting a previously successful tool.
  // Stable mode: off. The act-time gate refuses those calls ("required-first")
  // and `requiredToolsPending` guidance steers instead.
  const gateNarrowActive =
    !stable && inputs.gateBlockedTools.length > 0 && inputs.missingRequiredTools.length > 0;
  const callable = gateNarrowActive
    ? visible.filter(
        (ts) => inputs.missingRequiredTools.includes(ts.name) || META_TOOL_SET.has(ts.name),
      )
    : visible;

  // Presentation per tool: the auto fill above, else the visible set as
  // disclosure chose it ("disclosed": pinned rules only) or all full ("all").
  const allocation = shippedAllocation(
    autoAllocation ?? allocateToolSchemas({
      mode: inputs.lazyMode ? "disclosed" : "all",
      tools: visible,
      pinned: need(visible),
      promoted: settings.argumentErrors ?? new Set(),
      ranked: [],
      ...(owedSet.size > 0 ? { essential: owedSet } : {}),
      budget: settings.budget,
      tier: settings.tier,
      ...(settings.maxContextTokens !== undefined ? { maxContextTokens: settings.maxContextTokens } : {}),
      cost: settings.cost,
    }),
    visible,
    settings.cost,
  );

  // Reason map over the full augmented set (plus the synthetic final-answer
  // schema if the pressure arm injected it).
  const reasons = new Map<string, string>();
  const visibleNames = new Set(visible.map((ts) => ts.name));
  const callableNames = new Set(callable.map((ts) => ts.name));
  const freshNames = new Set(fresh.map((ts) => ts.name));
  const allNames = new Set([
    ...inputs.augmented.map((ts) => ts.name),
    ...discoveredFromCatalog.map((ts) => ts.name),
    ...floorNames,
    ...companionNames,
    ...(pressureCritical && !inputs.lazyMode ? [inputs.finalAnswerSchema.name] : []),
    ...pinnedSet,
  ]);
  for (const name of allNames) {
    if (denied.has(name)) {
      reasons.set(name, "hidden: forbidden-by-contract (declared deny-list)");
    } else if (offerHidden.has(name)) {
      reasons.set(name, offerHidden.get(name) ?? "hidden: offer precondition");
    } else if (pinnedSet.has(name) && !visibleNames.has(name)) {
      reasons.set(name, "hidden: pinned tool no longer registered");
    } else if (!visibleNames.has(name) && shed.has(name)) {
      reasons.set(name, "hidden: shed on the pinning turn by the head-truncation guard (window too small)");
    } else if (notReady.has(name) && visibleNames.has(name)) {
      const why = (notReady.get(name) ?? "").replace(/^hidden: /, "");
      const mode = stable ? "visible: stable list" : RECALL_FROM_START_REASON;
      reasons.set(name, `${mode}, not ready (${why}); a call is refused until ready`);
    } else if (pinnedSet.has(name) && !freshNames.has(name)) {
      reasons.set(name, "visible: pinned at run start (stable tool list)");
    } else if (companionNames.has(name) && callableNames.has(name)) {
      reasons.set(name, "visible: delegation companion (a spawn tool is on the surface; manage-agents lists, steers, or stops background children while they report back automatically)");
    } else if (floorNames.has(name) && callableNames.has(name)) {
      reasons.set(name, "visible: never-zero floor (no domain tool survived the prune)");
    } else if (!visibleNames.has(name)) {
      const entry = autoAllocation?.entries.get(name);
      if (entry?.presentation === "index") {
        const why = entry.reason === "budget" ? "relevant, but past the tool-schema budget" : "not ranked relevant to the task";
        reasons.set(name, `hidden: listed in the tool index (${why}; a call by name ships its full schema next turn)`);
      } else if (autoAllocation !== undefined && entry === undefined && effectiveSchemas.some((ts) => ts.name === name)) {
        const limit = autoAllocation.sliced?.has(name) === true ? "loaded/attached MCP tools' share of the tools array" : "tool-schema budget";
        reasons.set(name, `hidden: past the ${limit} (no room for its index stub; a call by name still resolves)`);
      } else if (pressureCritical && !inputs.lazyMode) {
        reasons.set(name, "hidden: pressure-critical (final-answer only)");
      } else if (inputs.lazyMode) {
        reasons.set(name, "hidden: lazy-undisclosed (not required/relevant/used/discovered/allowed/meta)");
      } else {
        reasons.set(name, "hidden: classification-pruned (not required/relevant/allowed/meta)");
      }
    } else if (!callableNames.has(name)) {
      reasons.set(
        name,
        `visible, gate-narrowed from FC: required tool(s) pending [${inputs.missingRequiredTools.join(", ")}]`,
      );
    } else {
      // Presentation, rule and tokens ride the structured `allocation`
      // record on the event, not this string.
      const entry = autoMode ? allocation.entries.get(name) : undefined;
      reasons.set(
        name,
        `visible: ${visibleReason(name, inputs, usedSet, discoveredSet, heuristicSet, strictDiscover, withinBudget, autoMode, entry, namedSet, allocation.sliced?.has(name) === true)}`,
      );
    }
  }
  // Tools the caller withheld before resolution still say why (a tool leaving
  // the surface always carries a reason; census 2026-11-10: 179 did not).
  for (const [name, why] of inputs.withheld ?? []) {
    if (!reasons.has(name)) reasons.set(name, why);
  }

  // A floor tool may live only in the catalog; it must resolve like any offered tool.
  // A pinned tool resolves even on a turn its fresh rule would not show it.
  const universe = pinnedSchemas.length > 0
    ? dedupeByName([...effectiveSchemas, ...floor, ...companion, ...pinnedSchemas])
    : floor.length + companion.length > 0 ? dedupeByName([...effectiveSchemas, ...floor, ...companion]) : effectiveSchemas;
  // Owed tools visible only because they are owed: appended above, or essential
  // under "auto" without being part of the change ranking's own essential set.
  const owedPinned = [
    ...owedAdded.map((ts) => ts.name),
    ...[...owedSet].filter((n) => autoMode && !(change?.essential.has(n) ?? false) && prunedNames.has(n)),
  ].filter((n) => visibleNames.has(n));
  return { universe, visible, callable, reasons, allocation, ...(owedPinned.length > 0 ? { owedPinned } : {}) };
}

/**
 * The allocator's relevance order and essential set. A live classification is
 * the better signal (keyword rank does not widen it); otherwise keyword rank
 * over the task text. When the task asks for a change (core `requestedChange`
 * over the surface's non-read tools), the write tool it names and its server's
 * lookup tools rank first and ship at least compact, and write tools it did
 * not ask for rank after the read tools (comprehend/requested-write.ts; A/B
 * 2026-12-01 F1).
 */
function changeRanking(
  inputs: ToolSurfaceInputs,
  schemas: readonly ToolSchema[],
): { readonly ranked: readonly string[]; readonly essential: ReadonlySet<string> } {
  const domain = schemas.filter((ts) => !META_TOOL_SET.has(ts.name));
  const byName = new Map(domain.map((ts) => [ts.name, ts]));
  const base: readonly ToolSchema[] = inputs.hasClassification
    ? inputs.relevantTools.flatMap((n) => byName.get(n) ?? [])
    : inputs.taskText ? rankToolsByRelevance(inputs.taskText, domain) : [];
  const request = inputs.taskText
    ? requestedChange(inputs.taskText, domain.filter((ts) => toolEffectClass(ts) !== "read").map((ts) => ts.name))
    : undefined;
  const requested = request !== undefined ? requestedWriteTools(request, domain) : [];
  if (requested.length === 0) return { ranked: base.map((ts) => ts.name), essential: new Set() };
  const lookups = lookupTools(requested, domain);
  return {
    ranked: rankForRequestedChange(base, requested, lookups).map((ts) => ts.name),
    essential: new Set([...requested, ...lookups].map((ts) => ts.name)),
  };
}

/** Allocator settings for a caller that passes none (unit callers): default budget and cost, `mid` tier. */
function defaultAllocatorSettings(): AllocatorSettings {
  return { budget: DEFAULT_TOOL_SCHEMA_BUDGET, tier: "mid", cost: schemaCostFor({ nativeFC: true }) };
}

/**
 * The allocation the turn ships by: entries and `spent` and `overrun` cover
 * only the visible tools and the index lines (an offer-hidden meta tool
 * leaves the record; a stable-list addition outside the allocation ships full
 * and is billed at full).
 */
function shippedAllocation(allocation: ToolSchemaAllocation, visible: readonly ToolSchema[], cost: SchemaCost): ToolSchemaAllocation {
  // A tool that carries a schema in the allocation but is not visible (an
  // offer-hidden `recall` on turn 1) did not ship: it leaves the record, so
  // the entries match `spent` (A/B 2026-12-01 F5: `recall` listed full/pinned
  // at 417 tokens, neither on the wire nor in `spent`). Index lines stay.
  const visibleNames = new Set(visible.map((ts) => ts.name));
  const entries = new Map([...allocation.entries].filter(([name, e]) => e.presentation === "index" || visibleNames.has(name)));
  for (const ts of visible) {
    const entry = entries.get(ts.name);
    if (entry === undefined) entries.set(ts.name, { presentation: "full", reason: allocation.mode === "all" ? "all" : "pinned", tokens: cost.full(ts) });
    // A visible tool always carries a schema (defensive: the allocator never indexes a visible tool).
    else if (entry.presentation === "index") entries.set(ts.name, { presentation: "compact", reason: "pinned", tokens: cost.compact(ts) });
  }
  // `spent` = the visible tools' schemas plus the index stubs (rule 4 bills
  // native-FC stubs against the budget; an index text line costs 0).
  const stubs = [...entries.values()].reduce((n, e) => n + (e.presentation === "index" ? e.tokens : 0), 0);
  const spent = visible.reduce((n, ts) => n + (entries.get(ts.name)?.tokens ?? 0), stubs);
  return {
    ...allocation,
    entries,
    spent,
    overrun: allocation.budget === undefined ? 0 : Math.max(0, spent - allocation.budget),
  };
}

/**
 * The surface with MCP tools after every other tool, each group in its own
 * order. The head-truncation guard (`head-truncation-guard.ts`) sheds an
 * over-window request's tools from the tail, by the convention that callers
 * list primary tools first. The runtime lists MCP catalogs ahead of the
 * agent's own tools, so before 2026-12-01 a 42-tool surface at 32K shed
 * `coin-price` and `market-search` (the agent's data tools) and kept 38 Notion
 * tools; qwen3:4b then wrote invented prices (context-starvation ablation,
 * off arm). Stable across turns: it depends on provenance only, not on use.
 */
function agentToolsFirst(xs: readonly ToolSchema[]): readonly ToolSchema[] {
  const mcp = xs.filter((ts) => classifyToolProvenance(ts.name, ts.scope) === "mcp");
  const base = mcp.length === 0 || mcp.length === xs.length ? xs : [...xs.filter((ts) => !mcp.some((m) => m.name === ts.name)), ...mcp];
  const webIdx = base.findIndex((ts) => ts.name === "web-search");
  if (webIdx < 0 || !base.some((ts) => ts.name !== "web-search" && !META_TOOL_SET.has(ts.name))) return base;
  const withoutWeb = base.filter((_, i) => i !== webIdx);
  let lastDomainIdx = -1;
  for (let i = 0; i < withoutWeb.length; i++) if (!META_TOOL_SET.has(withoutWeb[i]!.name)) lastDomainIdx = i;
  return [...withoutWeb.slice(0, lastDomainIdx + 1), base[webIdx]!, ...withoutWeb.slice(lastDomainIdx + 1)];
}

/** First schema per name wins (the offered `augmented` schema over its catalog copy). */
function dedupeByName(xs: readonly ToolSchema[]): readonly ToolSchema[] {
  const seen = new Set<string>();
  return xs.filter((ts) => (seen.has(ts.name) ? false : (seen.add(ts.name), true)));
}
