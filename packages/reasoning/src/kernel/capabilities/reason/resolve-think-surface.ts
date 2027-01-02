/**
 * Think phase — tool-surface & guidance resolution stage.
 *
 * `handleThinking`'s first stage, moved verbatim from `think.ts` (#219 /
 * HS-249 decomposition). Covers the harness-config binding, dynamic
 * meta-tool injection (final-answer / abstain / request_user_input), the
 * context-pressure hard gate, tool-surface resolution (classification
 * pruning, lazy disclosure, required-tools gate narrowing, the W-Q
 * intervention inputs), and harness skill injection into the effective
 * system prompt. The canonical provider-request assembly itself stays in
 * `think.ts` (grandfathered projector consumer — see
 * `scripts/check-projection.sh`); this stage supplies its inputs.
 */
import { Effect, Option, Ref } from "effect";
import { ToolService, currentDiscoveredToolsStore, matchesAllowedTool, BUILTIN_TOOL_NAMES } from "@reactive-agents/tools";
import { resolveToolSurface, recallFromStartActive, RECALL_FROM_START_GUARD, RECALL_FROM_START_REASON } from "./tool-surface.js";
import "./attached-mcp-ranking.js";
import { filterHydratedMcpBySessionLru, MCP_IDLE_LRU_HIDDEN_REASON } from "./mcp-session-lru.js";
import { SHORT_HORIZON_DEFERRED_BUILTINS } from "./short-horizon-deferral.js";
import { forbiddenTools } from "../../contract/run-contract.js";
import { isPlanPosture, planPostureSurface } from "../../policy/run-posture.js";
import { finalAnswerTool, shouldShowFinalAnswer, requestUserInputTool } from "@reactive-agents/tools";
import { missingRequired } from "../verify/requirement-state.js";
import { transitionState, asKernelStateLike, hasActivatableSkills, type KernelState, type KernelContext } from "../../../kernel/state/kernel-state.js";
import { shouldNarrowToFinalAnswerOnly } from "./context-pressure.js";
import { ABSTAIN_TOOL_NAME } from "../act/meta-tool-handlers.js";
import {
  connectedMcpServerPatterns,
  expandAllowedWithConnectedMcp,
  liveToolCatalog,
} from "../act/live-tool-catalog.js";
import { shouldOfferAbstain } from "./abstain-gate.js";
import { resolveHarnessConfig, resolveToolSchemaBudget } from "../../../harness-config.js";
import { resolveEffectiveNumCtx } from "../../../context/context-profile.js";
import { asksForComputedAggregate, withComputeToolSchema, COMPUTE_TOOL } from "../comprehend/compute-offload.js";
import { classifyTaskHorizon } from "../comprehend/task-horizon.js";
import type { ToolSchema } from "../attend/tool-formatting.js";
import { isFailedToolObservation } from "../../utils/observation-helpers.js";
import { resolveCapability as resolveModelCapability, estimateTokenCount } from "@reactive-agents/llm-provider";
import { classifyToolProvenance } from "./wire-facts.js";
import { schemaCostFor } from "./wire-parameter-schema.js";
import { argumentErrorTools, calledOkTools, compactSuccessTools } from "./tool-schema-allocator.js";
import { RunEnvelope } from "../../envelope/run-envelope.js";
import { emitGuardFired } from "../../utils/diagnostics.js";
import { maxIterationsOf } from "../../state/max-iterations.js";
import { META_TOOLS } from "../../state/kernel-constants.js";

/** Explicit param surface for {@link resolveThinkToolSurface}. */
export interface ResolveThinkSurfaceParams {
  readonly state: KernelState
  readonly context: KernelContext
}

/**
 * Resolve the per-iteration tool surface + harness skill prompt supply.
 * Returns the (guidance-uncleared) state plus every derived local the
 * canonical request core in `think.ts` and the downstream stages consume.
 */
export function resolveThinkToolSurface(params: ResolveThinkSurfaceParams) {
  return Effect.gen(function* () {
    let { state } = params;
    const { context } = params;
    const { input, profile } = context;
    // Prologue local (orig think.ts:339) — consumed by the harnessPipeline
    // transforms below and re-derived by the request core in think.ts.
    const strategy = state.strategy;
    // Carried harness config (Task 3) — the ONLY source for the mechanism
    // switches below. Falls back to env/default resolution when this pass
    // was constructed without an envelope (see harness-control-surface plan).
    const h = input.harness ?? resolveHarnessConfig();

    const maxIter = maxIterationsOf(state.meta);

    // ── Dynamic meta-tool injection (final-answer) ───────────────────────────
    // When all required tools have been called and the agent is ready to complete,
    // inject the final-answer tool into the available tool schemas so the LLM
    // can discover and use it as the preferred termination mechanism.
    const hasNonMetaToolCalledForThink = [...state.toolsUsed].some(
      (t) => t !== "final-answer" && t !== "task-complete" && t !== "context-status" && t !== "brief" && t !== "pulse" && t !== "find" && t !== "recall",
    );
    // When no required tools are specified, scratchpad usage alone satisfies the
    // "has done real work" condition — matches the hard gate logic at line ~680.
    const hasAnyToolWork = hasNonMetaToolCalledForThink
      || ((input.requiredTools ?? []).length === 0 && state.toolsUsed.size > 0);
    const hasErrorsForThink = state.steps.some(isFailedToolObservation);
    // Stable tool list (opt-in): final-answer and abstain stay listed from the
    // first turn; act.ts's final-answer hard gate and the call-time readiness
    // table (tool-surface.ts) refuse an early call instead of hiding the tool.
    const stableList = h.stableToolList === true;
    const finalAnswerReady = shouldShowFinalAnswer({
      requiredToolsCalled: state.toolsUsed,
      requiredTools: [...(input.requiredTools ?? [])],
      iteration: state.iteration,
      hasErrors: hasErrorsForThink,
      hasNonMetaToolCalled: hasAnyToolWork,
    });
    const finalAnswerVisible = stableList || finalAnswerReady;
    // Recall from start: active only where `recall` would join the wire list
    // after the first tool anyway (calibration forces the recall overflow gate
    // on, think.ts), so listing it from the first turn changes no later turn.
    const recallFromStart = recallFromStartActive(h, input.calibration?.observationHandling);
    const abstainEnabled = input.metaTools?.abstain === true;
    const abstainOffered = shouldOfferAbstain({
      enabled: abstainEnabled,
      iteration: state.iteration,
      requiredToolUnavailable: false,
      toolsAttempted: state.toolsUsed.size,
    });
    // A tool left out of the surface still records why (census 2026-11-10:
    // final-answer flipping out of the list carried no reason, 179 times).
    const withheld = new Map<string, string>([
      ...(!finalAnswerVisible
        ? [[finalAnswerTool.name, "hidden: final-answer not offered yet (required tools pending, first turn, no tool work, or a recent error)"] as const]
        : []),
      ...(abstainEnabled && !abstainOffered && !stableList
        ? [[ABSTAIN_TOOL_NAME, "hidden: abstain is offered after the first turn"] as const]
        : []),
    ]);

    // O3: abstain tool schema — offered only when metaTools.abstain === true.
    // Do NOT offer at iteration 0; the model should attempt the task first.
    const abstainToolSchema: ToolSchema = {
      name: ABSTAIN_TOOL_NAME,
      description:
        "Decline to answer when you cannot ground a response in available evidence or a " +
        "required tool/input is unavailable. State the reason and what was missing. " +
        "Do NOT use this to skip work you can still attempt.",
      parameters: [
        { name: "reason", type: "string", description: "Why you cannot answer", required: true },
        {
          name: "missing",
          type: "array",
          description: "Tool names or inputs that were needed but unavailable (e.g. 'tool:web-search')",
          required: false,
          items: { type: "string" },
        },
      ],
    };

    const augmentedToolSchemas: readonly ToolSchema[] = [
      ...(input.availableToolSchemas ?? []),
      ...(finalAnswerVisible ? [{ name: finalAnswerTool.name, description: finalAnswerTool.description, parameters: finalAnswerTool.parameters }] : []),
      ...(abstainOffered || (stableList && abstainEnabled) ? [abstainToolSchema] : []),
      // Agentic-UI (Task 9): offer request_user_input whenever
      // metaTools.userInteraction === true. Unlike abstain there is NO
      // iteration gate — the model may ask for human input on iteration 0.
      ...(input.metaTools?.userInteraction === true
        ? [{ name: requestUserInputTool.name, description: requestUserInputTool.description, parameters: requestUserInputTool.parameters }]
        : []),
    ] as readonly ToolSchema[];

    // ── Context pressure hard gate ───────────────────────────────────────────
    // Size pressure against current-turn projected context occupancy (system
    // prompt + task + current thread messages), NEVER cumulative `state.tokens`
    // (which sums every LLM call in the run and caused false pressure-critical
    // after approval resume, hiding approved tools — traces 01MAD9R2E2JS3XQ4GJP5MRR0VK
    // and 01MADDG4FH499QW6VZR3KBY4S6).
    //
    // Important: never narrow while required tools are still pending — doing so
    // hides the very tools the harness is demanding, creating an unsatisfiable
    // state (model sees only `final-answer` but is told it must call `web-search`).
    const missingRequiredForPressure = missingRequired(
      state.evidence, // run-wide: a continuing pass counts the seed's calls (state/pass-seed.ts)
      input.requiredTools ?? [],
      input.requiredToolQuantities,
    );
    const turnMessages: { role: "system" | "user" | "assistant"; content: string }[] = [
      ...(input.systemPrompt ? [{ role: "system" as const, content: input.systemPrompt }] : []),
      ...(input.task ? [{ role: "user" as const, content: input.task }] : []),
      ...state.messages.map((m) => ({
        role: (m.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
        content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
      })),
    ];
    const estimatedTurnTokens = turnMessages.length > 0
      ? yield* estimateTokenCount(turnMessages)
      : 0;
    const pressureCritical =
      missingRequiredForPressure.length === 0 &&
      shouldNarrowToFinalAnswerOnly({
        estimatedTokens: estimatedTurnTokens,
        maxTokens: profile.maxTokens ?? Number.MAX_SAFE_INTEGER,
        tier: profile.tier,
      });

    // When lazy mode is active (default) the disclosure filter owns visibility
    // (the visible set already includes state.toolsUsed so the model can
    // re-invoke tools it's already used). Pressure-narrowing-to-final-answer-
    // only induces panic dumps on local models when fired prematurely, so the
    // resolver applies it only on the non-lazy arm.
    const lazyMode = h.lazyDisclosure;

    // ── Tool surface resolution (Overhaul Phase 2) ───────────────────────────
    // One resolver computes the entire per-iteration surface — classification
    // pruning (attention-load reduction: e.g. 38 GitHub MCP tools → 3, only
    // when the set is > 15 since small-set classifier output is incomplete),
    // RA_LAZY_TOOLS per-iteration disclosure (default-on since 2026-04-26,
    // visible = required + relevant + used + discovered + meta; the rest is
    // reachable via discover-tools), and the required-tools gate FC narrowing
    // — plus a per-tool reason map surfaced as the `tool-surface-resolved`
    // trace event. See tool-surface.ts for the invariants.
    const PRUNE_MIN_TOOLS = 15;
    const classifiedRequired = input.requiredTools ?? [];
    const goalRequiredTools = (state.meta.runContract?.requirements ?? []).flatMap((r) =>
      r.spec.condition?.kind === "ToolCalled" ? [r.spec.condition.tool] : [],
    );
    const classifiedRelevant = input.relevantTools ?? [];
    const hasClassification = classifiedRequired.length > 0 || classifiedRelevant.length > 0;
    const discovered = yield* Ref.get(yield* currentDiscoveredToolsStore);
    const gateBlockedTools =
      state.meta.gateBlockedTools ?? [];
    // The contract's declared deny-list — the read path for
    // `constraints.forbidden-tool`. Empty without a contract, so the default
    // surface is unchanged. Captured once so the W-Q tool-surface intervention
    // (below) can report which tools the deny-list actually removed.
    const deniedToolNames = forbiddenTools(state.meta.runContract);
    // Compute offload (opt-in): an aggregate-over-data task keeps code-execute visible.
    const offload = h.computeOffload === true && asksForComputedAggregate(input.task);
    const toolServiceOpt = yield* Effect.serviceOption(ToolService);
    const liveCatalog = yield* liveToolCatalog(input.allToolSchemas ?? [], Option.getOrUndefined(toolServiceOpt));
    // Tools of a connected MCP server join the pre-prune set, so the allocator
    // budgets them (full / compact / index) instead of leaving them to a name in
    // the task. Never `discovered`: that pins full schemas outside the allocator.
    const loaded = yield* connectedMcpServerPatterns(Option.getOrUndefined(toolServiceOpt));
    const loadedPatterns = [...loaded];
    const allowedNow = expandAllowedWithConnectedMcp(input.allowedTools, loaded);
    const have = new Set(augmentedToolSchemas.map((t) => t.name));
    const midRunMcp = state.toolsUsed.has("load_mcp_server");
    const envelope = Option.getOrUndefined(yield* Effect.serviceOption(RunEnvelope));
    const rawHydrated = liveCatalog.filter(
      (t) => !have.has(t.name) && matchesAllowedTool(t.name, loadedPatterns) && (allowedNow === undefined || matchesAllowedTool(t.name, allowedNow)),
    );
    const { kept: hydrated, evicted: evictedHydrated } = filterHydratedMcpBySessionLru({
      hydrated: rawHydrated,
      task: input.task,
      messages: state.messages,
      steps: state.steps,
      iteration: state.iteration,
      midRunMcp,
      toolsUsed: state.toolsUsed,
      requiredTools: [...classifiedRequired, ...goalRequiredTools],
      relevantTools: classifiedRelevant,
      focusedTools: envelope?.rails.focusedTools,
    });
    for (const ts of evictedHydrated) {
      withheld.set(ts.name, MCP_IDLE_LRU_HIDDEN_REASON);
    }
    const isLoaded = (t: ToolSchema): boolean =>
      midRunMcp && matchesAllowedTool(t.name, loadedPatterns);
    const mcpOffered = augmentedToolSchemas.filter((t) => classifyToolProvenance(t.name, t.scope) === "mcp");
    const lazyServers = envelope?.rails.availableLazyServers?.() ?? [];
    const unloadedLazyLoadTools = [
      ...new Set(
        lazyServers
          .filter((s) => (s.status ?? "unloaded") === "unloaded")
          .map((s) => s.loadToolName ?? "load_mcp_server"),
      ),
    ];
    const allowFilteredAugmented =
      allowedNow !== undefined && allowedNow.length === 0
        ? augmentedToolSchemas.filter(
            (t) => META_TOOLS.has(t.name) || t.name === requestUserInputTool.name || t.name === ABSTAIN_TOOL_NAME,
          )
        : [...augmentedToolSchemas, ...hydrated];
    const taskHorizon: "short" | "long" =
      input.horizonProfile === "long" ||
      state.meta.runContract?.horizon === "long" ||
      classifyTaskHorizon(input.task).horizon === "long"
        ? "long"
        : "short";
    const checklistActive =
      isPlanPosture(input) ||
      input.checklistGuidance?.reminder === true ||
      input.checklistGuidance?.systemLine === true ||
      (input.initialAdvisory?.length ?? 0) > 0 ||
      (state.ledger?.some((e) => e.kind === "checklist-item") ?? false);
    const resolvedSurface = resolveToolSurface({
      augmented: withComputeToolSchema(allowFilteredAugmented, input.allToolSchemas, offload && (allowedNow === undefined || matchesAllowedTool("code-execute", allowedNow))),
      finalAnswerSchema: {
        name: finalAnswerTool.name,
        description: finalAnswerTool.description,
        parameters: finalAnswerTool.parameters,
      } as ToolSchema,
      lazyMode,
      pressureCritical,
      hasClassification,
      requiredTools: classifiedRequired,
      ...(goalRequiredTools.length > 0 ? { goalRequiredTools } : {}),
      relevantTools: classifiedRelevant,
      allowedTools: allowedNow ?? [],
      forbiddenTools: deniedToolNames,
      toolsUsed: state.toolsUsed,
      discovered,
      // The FULL catalog discover-tools lists from (tool-capabilities.ts
      // registers the handler with `catalog = input.allToolSchemas` plus live
      // `source: "mcp"` tools from ToolService). Discovered names resolve their
      // schema here when the engine's pre-filtered availableToolSchemas
      // withheld it — without this, mid-run hydrated MCP tools stayed hidden.
      catalog: liveCatalog,
      gateBlockedTools,
      // Same missing-required computation the pressure gate used above — the
      // gate narrowing keys off the identical unsatisfied set.
      missingRequiredTools: missingRequiredForPressure,
      pruneMinTools: PRUNE_MIN_TOOLS,
      // Seeds the FREE keyword heuristic for UNCLASSIFIED runs only. Without
      // it, lazy disclosure read "no classification" as "nothing is relevant"
      // and hid every domain tool — costing an extra `discover-tools` round
      // trip to reach a tool the task named outright (tool-surface.ts).
      taskText: input.task,
      // Consumer-intent floor, carried separately from classifier relevance so
      // `hasClassification` above stays honest.
      floorTools: offload ? [...(input.builtinFloorTools ?? []), COMPUTE_TOOL] : (input.builtinFloorTools ?? []),
      ...(unloadedLazyLoadTools.length > 0 ? { lazyLoadTools: unloadedLazyLoadTools } : {}),
      harness: h,
      iteration: state.iteration,
      withheld,
      taskHorizon,
      ...(checklistActive ? { checklistActive: true } : {}),
      hasActivatableSkills: hasActivatableSkills(input.skillsContext),
      hasLazyMcpServers: lazyServers.length > 0,
      planPosture: isPlanPosture(input),
      documentsActive: (input.metaTools?.staticBriefInfo?.indexedDocuments?.length ?? 0) > 0,
      ...(recallFromStart ? { recallFromStart: true } : {}),
      ...(stableList && state.meta.stableToolList !== undefined ? { pin: state.meta.stableToolList } : {}),
      // Tool schema allocator (tool-schema-allocator.ts): an absolute budget
      // for the tools array (`withTools({ schemaBudget })` via the harness,
      // else the profile, else 4,000 tokens), billed in wire tokens of what
      // ships through the shared estimator with the model's tokenizer family
      // (the head-truncation guard's arithmetic).
      allocator: {
        budget: resolveToolSchemaBudget(h, profile),
        tier: profile.tier,
        ...(resolveEffectiveNumCtx(profile) !== undefined ? { maxContextTokens: resolveEffectiveNumCtx(profile) } : {}),
        cost: schemaCostFor({
          tokenizerFamily: resolveModelCapability(input.providerName ?? "", input.modelId ?? "").tokenizerFamily,
          nativeFC: context.toolCallingDriver.mode === "native-fc",
        }),
        focused: envelope?.rails.focusedTools ?? [],
        calledOk: calledOkTools(state.steps),
        argumentErrors: argumentErrorTools(state.steps),
        compactSuccess: compactSuccessTools(state.steps),
        // Not under the stable list: it re-pins every visible tool at full, which passes the share.
        ...(stableList ? {} : {
          attached: {
            loaded: new Set([...(midRunMcp ? hydrated : []), ...mcpOffered.filter(isLoaded)].map((t) => t.name)),
            attached: new Set([...(midRunMcp ? [] : hydrated), ...mcpOffered.filter((t) => !isLoaded(t))].map((t) => t.name)),
          },
          ...(state.meta.attachedMcpSlice !== undefined ? { priorAttachedSlice: state.meta.attachedMcpSlice } : {}),
        }),
      },
    });
    // Run posture (plan): the model is OFFERED only the posture-allowed surface.
    // `universe` stays whole on purpose — a call to a withheld tool must still
    // RESOLVE so it reaches the act-time tool-policy gate and is blocked +
    // recorded there, instead of vanishing as an unresolved thought.
    // The plan surface may add the ask tool when user interaction is wired.
    const toolSurface = isPlanPosture(input)
      ? planPostureSurface(resolvedSurface, input, {
          name: requestUserInputTool.name, description: requestUserInputTool.description, parameters: requestUserInputTool.parameters,
        } as ToolSchema)
      : resolvedSurface;
    // Activity key `guard:recall-from-start:redirect`: recall listed before it is ready.
    const recallReason = toolSurface.reasons.get("recall");
    if (recallFromStart && recallReason?.startsWith(RECALL_FROM_START_REASON) === true) {
      yield* emitGuardFired({
        taskId: state.taskId,
        iteration: state.iteration,
        guard: RECALL_FROM_START_GUARD,
        outcome: "redirect",
        reason: "recall listed before anything is stored, so the tool list prefix stays stable",
        metadata: { tool: "recall" },
      });
    }
    const promptSchemas = toolSurface.visible;
    // Pin Turn-0's admitted attached MCP slice so Turn 1/2 do not flap unrelated tail schemas.
    if (!stableList && state.meta.attachedMcpSlice === undefined && state.iteration === 0) {
      const attachedNames = new Set([...(midRunMcp ? [] : hydrated), ...mcpOffered.filter((t) => !isLoaded(t))].map((t) => t.name));
      const admittedAttached = toolSurface.visible.map((ts) => ts.name).filter((n) => attachedNames.has(n));
      if (admittedAttached.length > 0) {
        state = transitionState(state, {
          meta: { ...state.meta, attachedMcpSlice: admittedAttached },
        });
      }
    }
    // Stable tool list: pin this turn's list (the first turn pins; later turns
    // only append, so re-pinning records the grown list).
    if (stableList) {
      const prior = state.meta.stableToolList;
      state = transitionState(state, {
        meta: {
          ...state.meta,
          stableToolList: {
            pinned: toolSurface.visible.map((ts) => ts.name),
            shed: prior?.shed ?? [],
            pinnedAt: prior?.pinnedAt ?? state.iteration,
          },
        },
      });
    }

    // ── Tool-surface narrowing intervention (Spec §5b — W-Q / task #54) ──────
    // The c4e964e8 postmortem cost: NO site could say WHY a tool was hidden.
    // resolveToolSurface is a per-iteration PURE resolver (no dedicated step),
    // so the two HARD, deterministic narrowings that change what the model can
    // CALL are stamped on this iteration's thought step (dedup: once per run per
    // actor). The soft lazy/classification disclosure is deliberately NOT
    // stamped — it prunes every iteration and tools stay reachable via
    // discover-tools, so it is steady-state operation, not a control action.
    const surfaceDeniedTool =
      deniedToolNames.length > 0 &&
      augmentedToolSchemas.some((t) => deniedToolNames.includes(t.name));
    // Stage-3 gate narrowing: the required-tools gate cut the FC-callable set
    // below what is visible while required tools are still pending.
    const surfaceGateNarrowed = toolSurface.callable.length < toolSurface.visible.length;

    // ── Harness skill injection ──────────────────────────────────────────────
    const harnessContent = input.metaTools?.harnessContent;
    const isNonTrivial =
      input.task.length >= 80 ||
      (input.requiredTools?.length ?? 0) > 0 ||
      (input.metaTools?.staticBriefInfo?.indexedDocuments.length ?? 0) > 0;
    const rawSystemPrompt =
      harnessContent && isNonTrivial && (input.metaTools?.brief || input.metaTools?.pulse)
        ? `${harnessContent}\n\n${input.systemPrompt ?? ""}`
        : input.systemPrompt;
    const pipeline = input.harnessPipeline;
    const effectiveSystemPrompt = pipeline
      ? (yield* Effect.promise(() =>
          pipeline.transform('prompt.system', rawSystemPrompt ?? "", {
            iteration: state.iteration,
            phase: 'think',
            state: asKernelStateLike(state),
            strategy,
          })
        )) ?? rawSystemPrompt
      : rawSystemPrompt;


    const visibleNameSet = new Set(promptSchemas.map((t) => t.name));
    const deniedNameSet = new Set(deniedToolNames);
    const deferredBuiltins: string[] = [];
    const seenDeferred = new Set<string>();
    for (const ts of [...toolSurface.universe, ...liveCatalog]) {
      if (
        seenDeferred.has(ts.name) ||
        visibleNameSet.has(ts.name) ||
        deniedNameSet.has(ts.name) ||
        META_TOOLS.has(ts.name) ||
        ts.name === ABSTAIN_TOOL_NAME ||
        ts.name === "load_mcp_server"
      ) {
        continue;
      }
      const isDeferredBuiltin =
        BUILTIN_TOOL_NAMES.has(ts.name) || SHORT_HORIZON_DEFERRED_BUILTINS.has(ts.name);
      if (!isDeferredBuiltin) continue;
      if (allowedNow !== undefined && allowedNow.length > 0 && !matchesAllowedTool(ts.name, allowedNow)) {
        continue;
      }
      seenDeferred.add(ts.name);
      deferredBuiltins.push(ts.name);
    }

    const skillsActivatable = hasActivatableSkills(input.skillsContext);
    const activeCatalogCount = liveCatalog.filter(
      (t) => !((!skillsActivatable && t.name === "activate-skill") || (lazyServers.length === 0 && t.name === "load_mcp_server")),
    ).length;
    const hasDeferredTools =
      deferredBuiltins.length > 0 ||
      activeCatalogCount > promptSchemas.length ||
      toolSurface.allocation?.entries !== undefined &&
      [...toolSurface.allocation.entries.values()].some((e) => e.presentation === "index");

    // Payload seam — inputs the request core and downstream stages need.
    return {
      state,
      toolSurface,
      promptSchemas,
      deferredBuiltins,
      pipeline,
      effectiveSystemPrompt,
      missingRequiredForPressure,
      pressureCritical,
      surfaceDeniedTool,
      surfaceGateNarrowed,
      deniedToolNames,
      h,
      lazyServers,
      hasDeferredTools,
    };
  });
}
