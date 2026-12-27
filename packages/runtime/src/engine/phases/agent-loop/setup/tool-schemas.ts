/**
 * Reasoning-path tool schema preparation.
 *
 * Composes 4 schema transforms in order:
 *   1. Built-ins opt-in filter — built-in tools are registered in
 *      ToolServiceLive, but a built-in the consumer did not opt in via
 *      `config.builtins` is removed from the run's permitted surface (not
 *      listed, not in the `discover-tools` catalog, not callable on native FC).
 *      allowedTools/requiredTools always pass; so do classifier-relevant ones.
 *   2. Dynamic final-answer description — multi-signal composition over
 *      regex-classified output format + ModelCalibration fields. Only ADDS
 *      guidance to the static base; never strips it.
 *   3. allowedTools prompt filter (IC-6) — when allowedTools is specified,
 *      restrict the prompt schema to that allowlist (full set retained for
 *      the completion guard via allToolSchemas elsewhere).
 *   4. Adaptive tool filter — when classification has produced relevant tools
 *      use those; otherwise heuristic keyword matching. Only applied when
 *      schemas exceed 10 tools and the filter actually reduces the set.
 *      ALWAYS_INCLUDE conductor tools and required tools regardless.
 *
 * Extracted from `execution-engine.ts:960-1071` (W23 step 6a-6) to shrink
 * the engine module without changing behavior.
 */
import { Effect } from "effect";
import { emitErrorSwallowed, errorTag } from "@reactive-agents/core";
import type { Task } from "@reactive-agents/core";
import {
  BUILTIN_TOOL_NAMES,
  resolveBuiltinNames,
  buildFinalAnswerDescription,
  buildFinalAnswerOutputDescription,
  matchesAllowedTool,
  toolEffect,
} from "@reactive-agents/tools";
import type { ShellCommandPolicy, ToolDefinition, ToolEffect, ToolParameter } from "@reactive-agents/tools";
import {
  asksForComputedAggregate,
  extractOutputFormat,
  filterToolsByRelevance,
  resolveHarnessConfig,
} from "@reactive-agents/reasoning";
import type { ModelCalibration } from "@reactive-agents/llm-provider";
import type { ReactiveAgentsConfig } from "../../../../types.js";
import type { ObsLike } from "../../../runtime-context.js";
import { extractIntentText } from "../../../util.js";
import { disclosureFloor } from "../../../run-envelope-config.js";
import { disclosureHarness } from "../../../tool-disclosure.js";

export type ToolSchema = {
  name: string;
  description: string;
  /**
   * The tool's `ToolParameter`s, passed through whole. A hand-picked
   * projection here once dropped `enum`, `items`, `additionalProperties` and
   * `semantic` before they reached the kernel.
   */
  parameters: ToolParameter[];
  returnType?: string;
  /**
   * Risk level from `ToolDefinition.riskLevel`. The kernel's text tool-call
   * parser reads it to decide whether an embedded low-risk call
   * (`const x = fileRead("/abs")`) may be bound (Plan 9).
   */
  riskLevel?: ToolDefinition["riskLevel"];
  /**
   * From `ToolDefinition.mutatesExternalState`: `false` = declared read-only, `true` = can change
   * state outside the run, absent = unknown. Carried so the kernel's iteration-0 satisfiability
   * preflight can tell "only read-only tools are visible" from "an action tool is visible".
   */
  mutatesExternalState?: boolean;
  /**
   * The tool's effect class from `toolEffect(def)`: `read` (declared read-only, no approval),
   * `write`, or `unknown` (undeclared, or read-only but approval-gated). Plan recon runs only
   * `read` tools; the kernel never guesses an effect from a name.
   */
  effect?: ToolEffect;
  /** From `ToolDefinition.commandPolicy`: the executables a command-running tool may run (plan producers render it). */
  commandPolicy?: ShellCommandPolicy;
};

/**
 * Project a registered `ToolDefinition` into the kernel `ToolSchema` shape.
 *
 * The single projection the engine uses when handing tools to the reasoning
 * layer. Optional fields (`returnType`, `riskLevel`) are carried only when
 * defined. Pinned by `tests/seam-tool-schema-risk-level.test.ts`.
 */
export const toKernelToolSchema = (t: ToolDefinition): ToolSchema => ({
  name: t.name,
  description: t.description,
  ...(t.returnType !== undefined ? { returnType: t.returnType } : {}),
  ...(t.riskLevel !== undefined ? { riskLevel: t.riskLevel } : {}),
  ...(t.mutatesExternalState !== undefined ? { mutatesExternalState: t.mutatesExternalState } : {}),
  effect: toolEffect(t),
  ...(t.commandPolicy !== undefined ? { commandPolicy: t.commandPolicy } : {}),
  parameters: [...(t.parameters ?? [])],
});

export interface PrepareToolSchemasArgs {
  readonly config: ReactiveAgentsConfig;
  readonly task: Task;
  readonly availableToolSchemas: readonly ToolSchema[];
  readonly availableToolNames: readonly string[];
  readonly effectiveAllowedTools: readonly string[];
  readonly effectiveFocusedTools: readonly string[];
  readonly effectiveRequiredTools: readonly string[] | undefined;
  readonly classifiedRelevantTools: readonly string[] | undefined;
  readonly resolvedCalibration: ModelCalibration | undefined;
  readonly obs: ObsLike | null;
  readonly isNormal: boolean;
}

export interface PreparedToolSchemas {
  readonly availableToolSchemas: ToolSchema[];
  readonly availableToolNames: string[];
  /**
   * Everything this agent is PERMITTED to use — the run-level surface after the
   * builtins opt-in, the `allowedTools` hard restriction and the contract's
   * forbidden list, but BEFORE the prompt-narrowing passes (`focusedTools`,
   * adaptive filtering, lazy disclosure).
   *
   * This is the correct catalog for `discover-tools`. F9 (2026-07-28): the
   * kernel wired discovery to `allToolSchemas`, which the engine built as a
   * snapshot of the RAW registry taken before any filtering — so a run
   * configured `builtins: ["file-write"]` was told "10 tools available (now
   * callable)" listing file-read, code-execute and the since-removed git-cli and
   * gh-cli tools, and could
   * then call them. Least-privilege break, not a cost issue.
   *
   * Distinct from `availableToolSchemas` on purpose: discovery must still
   * surface tools that are permitted but merely PRUNED from this iteration's
   * view — that is the entire point of the lazy-disclosure escape hatch. A
   * catalog narrowed to the visible set would make the tool useless.
   */
  readonly exposedToolSchemas: ToolSchema[];
}

export const prepareReasoningToolSchemas = (
  args: PrepareToolSchemasArgs,
): Effect.Effect<PreparedToolSchemas, never> => {
  const {
    config,
    task,
    availableToolSchemas: initialSchemas,
    availableToolNames: initialNames,
    effectiveAllowedTools,
    effectiveFocusedTools,
    effectiveRequiredTools,
    classifiedRelevantTools,
    resolvedCalibration,
    obs,
    isNormal,
  } = args;
  return Effect.gen(function* () {
    let availableToolSchemas: ToolSchema[] = [...initialSchemas];
    let availableToolNames: string[] = [...initialNames];

    // ── Built-ins opt-in (2026-05-06) ──
    // Built-in tools (file-write, web-search, code-execute, etc.) are
    // registered unconditionally in ToolServiceLive so `discover-tools`
    // can surface them at runtime, but should NOT appear in the base
    // LLM schema unless the consumer explicitly opts in. Without this
    // filter, the relevance classifier promotes built-ins like
    // file-write on tasks like "write a markdown report" — leading to
    // gratuitous filesystem writes and the model returning file paths
    // as final answers. Required + relevant + meta-tools are unaffected.
    const builtinsOpt = config.builtins;
    const optedInBuiltins = new Set<string>();
    if (builtinsOpt === true) {
      for (const name of BUILTIN_TOOL_NAMES) optedInBuiltins.add(name);
    } else if (Array.isArray(builtinsOpt)) {
      for (const name of resolveBuiltinNames(builtinsOpt)) optedInBuiltins.add(name);
    }
    // Always honor explicit allowedTools / requiredTools — those are
    // the consumer's intent regardless of the builtins opt-in default.
    for (const name of effectiveAllowedTools) optedInBuiltins.add(name);
    for (const name of effectiveRequiredTools ?? []) optedInBuiltins.add(name);
    // Compute offload (harness `computeOffload`, default OFF): an aggregation
    // task over data the run reads gets `code-execute` even when the consumer
    // did not opt in, because weak models compute figures in their head and are
    // wrong (spike 2026-11-15: tool absent in 86% of wrong runs). DECISION: an
    // explicit `allowedTools` list that omits `code-execute` is a hard
    // restriction and is NOT widened here; forbidden tools still win (applied
    // last). Only the builtins opt-in default is bypassed.
    const allowListRestricted = config.allowedTools !== undefined || effectiveAllowedTools.length > 0;
    if (
      (!allowListRestricted || effectiveAllowedTools.includes("code-execute")) &&
      resolveHarnessConfig(disclosureHarness(config), disclosureFloor(config)).computeOffload === true &&
      asksForComputedAggregate(extractIntentText(task.input, task.metadata))
    ) {
      optedInBuiltins.add("code-execute");
    }
    // Classifier-relevant built-ins stay VISIBLE (not enforced) — this is
    // the documented contract above ("Required + relevant + meta-tools are
    // unaffected"). Regression (2026-07-10, trace 01KX6KY8ANMXC1BSQ1SNJN3DAP):
    // web-search was classified relevant for a research task but stripped
    // here, leaving the LLM schema without any search tool and the run
    // dying on an unmet required-tool quota. Relevance is classifier-gated
    // per task, so the 2026-05-06 rationale (no gratuitous built-in writes
    // on unrelated tasks) is preserved.
    //
    // PERMISSION NOTE (spec 2026-11-06 §12.7 change 1): this line runs before
    // the `exposedAfterBuiltins` snapshot below, so a classifier-relevant
    // built-in is not just visible but PERMITTED (discoverable and callable)
    // without a `builtins` opt-in. The classifier runs only on opt-in
    // (`adaptive` / `required: { adaptive: true }`), so `adaptive` widens
    // permission today. Documented on `ToolsOptions.adaptive`; behavior kept.
    for (const name of classifiedRelevantTools ?? []) optedInBuiltins.add(name);
    if (builtinsOpt !== true) {
      availableToolSchemas = availableToolSchemas.filter((ts) =>
        !BUILTIN_TOOL_NAMES.has(ts.name) || optedInBuiltins.has(ts.name),
      );
      availableToolNames = availableToolSchemas.map((t) => t.name);
    }

    // Snapshot the PERMITTED surface here — after the builtins opt-in, before
    // the prompt-narrowing passes below. `allowedTools` (a hard restriction)
    // and the contract's forbidden list are applied to it at the end; the
    // prompt-only narrowing (`focusedTools`, adaptive) deliberately is not, so
    // discovery can still surface a permitted-but-pruned tool. See
    // `PreparedToolSchemas.exposedToolSchemas`.
    const exposedAfterBuiltins: readonly ToolSchema[] = [...availableToolSchemas];

    // ── Dynamic final-answer description (Path C(d), 2026-05-07) ──
    // Multi-signal composition: regex-classified output format
    // (task signal) + ModelCalibration fields (model signal).
    // The builder only ADDS guidance; it never strips the
    // empirically-validated static base. See spec
    // wiki/Architecture/Design-Specs/2026-05-06-intelligent-default-builders.md
    // for the full pattern.
    const taskTextForIntent = extractIntentText(task.input, task.metadata);
    const finalAnswerCtx = {
      outputFormat: extractOutputFormat(taskTextForIntent).format,
      hasRequiredTools: (effectiveRequiredTools?.length ?? 0) > 0,
      systemPromptAttention: resolvedCalibration?.systemPromptAttention,
      observationHandling: resolvedCalibration?.observationHandling,
      toolCallDialect: resolvedCalibration?.toolCallDialect,
    };
    const dynamicFinalAnswerDescription = buildFinalAnswerDescription(finalAnswerCtx);
    const dynamicFinalAnswerOutputDesc = buildFinalAnswerOutputDescription(finalAnswerCtx);
    availableToolSchemas = availableToolSchemas.map((ts) => {
      if (ts.name !== "final-answer") return ts;
      return {
        ...ts,
        description: dynamicFinalAnswerDescription,
        parameters: ts.parameters.map((p: typeof ts.parameters[number]) =>
          p.name === "output"
            ? { ...p, description: dynamicFinalAnswerOutputDesc }
            : p,
        ),
      };
    });

    // ── Prompt visibility filter ──
    // Priority: allowedTools (hard restriction) → focusedTools (soft guidance) → all tools.
    // allowedTools: show only these in prompt AND block execution of non-listed tools
    // (an explicit empty allowlist, e.g. from a disjoint intersection, fails closed).
    // focusedTools: narrow prompt visibility further without widening past allowedTools.
    if (allowListRestricted) {
      availableToolSchemas = availableToolSchemas.filter(ts =>
        matchesAllowedTool(ts.name, effectiveAllowedTools)
      );
      availableToolNames = availableToolSchemas.map(ts => ts.name);
    }
    if (effectiveFocusedTools.length > 0) {
      availableToolSchemas = availableToolSchemas.filter(ts =>
        effectiveFocusedTools.includes(ts.name)
      );
      availableToolNames = availableToolSchemas.map(ts => ts.name);
    }

    // ── Adaptive tool filtering ──
    // When LLM classification produced relevant tools, use those.
    // Otherwise fall back to heuristic filtering.
    // A tool filtered out here stays PERMITTED (in `exposedToolSchemas`, so
    // `discover-tools` can surface it) but is not offered on native FC, where
    // only offered tools are callable.
    if (config.adaptiveToolFiltering && availableToolSchemas.length > 10) {
      const ALWAYS_INCLUDE = new Set([
        "recall", "find", "brief", "pulse", "todo",
        "spawn-agent",
      ]);

      const requiredSet = new Set(effectiveRequiredTools ?? []);
      let filteredSet: Set<string>;

      if (classifiedRelevantTools && classifiedRelevantTools.length > 0) {
        filteredSet = new Set([...classifiedRelevantTools, ...requiredSet]);
      } else {
        // Fallback: heuristic keyword matching
        const taskTextForFilter = extractIntentText(task.input, task.metadata);
        const { primary } = filterToolsByRelevance(taskTextForFilter, availableToolSchemas);
        filteredSet = new Set(primary.map((t: { name: string }) => t.name));
      }
      for (const name of ALWAYS_INCLUDE) filteredSet.add(name);
      for (const name of requiredSet) filteredSet.add(name);
      // Explicitly opted-in builtins are consumer intent — a prune FLOOR, not
      // classifier input. Regression (2026-07-07 rw-9/rw-7): the bench passed
      // builtins:["file-read","file-write"] with a minimal requiredTools
      // grounding set of ["file-read"]; the classifier missed file-write and
      // this filter hid it, leaving the model unable to write prices.md /
      // test files at all (3/3 cells, was 100% when the wider requiredTools
      // floor incidentally protected it). `builtins: true` (legacy opt-in to
      // everything) deliberately does NOT floor — that would disable
      // filtering wholesale.
      // Resolved names, so a preset floors its tools (`git` -> shell-execute).
      if (Array.isArray(builtinsOpt)) {
        for (const name of resolveBuiltinNames(builtinsOpt)) filteredSet.add(name);
      }

      const filtered = availableToolSchemas.filter(t => filteredSet.has(t.name));

      // Only apply filtering if it actually reduces the set meaningfully
      if (filtered.length < availableToolSchemas.length && filtered.length >= 2) {
        const hiddenCount = availableToolSchemas.length - filtered.length;
        availableToolSchemas = filtered;
        availableToolNames = filtered.map(t => t.name);
        if (obs && isNormal) {
          yield* obs.info(`◉ [adaptive-tools] showing ${filtered.length} of ${filtered.length + hiddenCount} tools (${hiddenCount} hidden)`)
            .pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/phases/agent-loop/setup/tool-schemas.ts:log-adaptive-filter", tag: errorTag(err) })));
        }
      }
    }

    // ── Forbidden-tool exclusion (TaskContract, realization-plan P2b) ──
    // A `.withContract({ tools: [{ kind: "forbidden", name }] })` declares
    // names that "MUST NOT be visible to the LLM" (task-contract.ts:33-34).
    // Applied LAST so it wins over the adaptive block's required/ALWAYS_INCLUDE
    // re-additions above, and runs AFTER MCP/discover-tools discovery (the
    // input schemas are the post-discovery registry snapshot) — so discovered
    // forbidden tools are excluded too. Filters BOTH the prompt-visible schemas
    // and the surfaced name set. This is the live consumer of the contract's
    // forbidden list (§4.4 — no dead field).
    const forbidden = config.forbiddenTools;
    const forbiddenSet = new Set(forbidden ?? []);
    if (forbidden && forbidden.length > 0) {
      availableToolSchemas = availableToolSchemas.filter((ts) => !forbiddenSet.has(ts.name));
      availableToolNames = availableToolNames.filter((n) => !forbiddenSet.has(n));
    }

    // The permitted surface: builtins opt-in (already applied) ∧ allowedTools
    // (hard restriction) ∧ ¬forbidden. `focusedTools` is soft prompt guidance
    // and must NOT restrict it — narrowing discovery by a prompt hint would
    // hide tools the caller explicitly permitted.
    const exposedToolSchemas = exposedAfterBuiltins.filter(
      (ts) =>
        !forbiddenSet.has(ts.name) &&
        (!allowListRestricted || matchesAllowedTool(ts.name, effectiveAllowedTools)),
    );

    return { availableToolSchemas, availableToolNames, exposedToolSchemas };
  });
};
