/**
 * from-kernel-state.ts — Adapter: KernelState → AssemblyInput
 *
 * Translates a live (or snapshot) KernelState into the pure AssemblyInput
 * shape consumed by `project()`. This is intentionally a pure function: it
 * reads from state but never mutates it. Phase 3 will route the live path
 * through project() via this adapter.
 */
import type { KernelState } from "../kernel/state/kernel-state.js";
import { resolveEffectiveNumCtx, type ContextProfile } from "../context/context-profile.js";
import { EventLog } from "./event-log.js";
import { ResultStore } from "./result-store.js";
import { DEFAULT_PROJECTION_WINDOW, resolveCapability, type Tier } from "./capability.js";
import type { AssemblyInput } from "./assembly-ctx.js";
import type { ResolvedHarness } from "../harness-config.js";
import { resolveScratchpadValue } from "@reactive-agents/tools";
import { contentText, normalizeContent, type RunPosture } from "@reactive-agents/core";
import { frameGoalForPosture } from "../kernel/policy/plan-task-frame.js";
import { resolveTierProfile } from "../kernel/policy/tier-profiles.js";
import { mediaPartsOf } from "../kernel/capabilities/act/tool-result-content.js";
import { notRunCallIds } from "../kernel/utils/observation-helpers.js";
import { DUPLICATE_REFUSAL_TAG } from "../kernel/capabilities/act/guard.js";
import { applyPlanBudgetClass, type LlmCallIntent } from "../kernel/llm-gateway.js";
import { guardOutputReserve } from "../kernel/capabilities/reason/head-truncation-guard.js";
import { downshiftBudgetBand } from "../kernel/assessment/pace-actions.js";
import { toGatewayBudgetClass } from "../kernel/policy/harness-plan.js";
import { maxIterationsOf } from "../kernel/state/max-iterations.js";

// ── fromKernelState ───────────────────────────────────────────────────────────

/**
 * Build an `AssemblyInput` from a live `KernelState`.
 *
 * Mapping:
 * - `store`  : all scratchpad entries are seeded via `putWithRef` to preserve
 *              `_tool_result_N` identity; value is JSON-parsed (fallback: raw).
 * - `log`    : goal from first user message → tool_called per assistant toolCall
 *              → tool_result per tool_result message.
 * - `capability`: resolved from the supplied ContextProfile.
 *
 * @param state   Immutable KernelState (not mutated).
 * @param profile ContextProfile for the current run (tier, maxTokens, …).
 * @param persona System-prompt persona injected into AssemblyInput.
 * @param tools   Tool schemas for this run.
 */
export function fromKernelState(
  state: KernelState,
  profile: ContextProfile,
  persona: { system: string },
  tools: { schemas: readonly unknown[]; schemaTokens?: number },
  /**
   * Canonical task text (KernelInput.task). Used as the goal fallback when the
   * conversation thread has not been seeded with a user turn — `state.messages`
   * is seeded ONLY from `initialMessages` (runner.ts:204), so a strategy invoked
   * without seeding (e.g. `executeReactive({...})` with no `initialMessages`)
   * leaves `state.messages` empty. Legacy `curate()` always sourced the prompt
   * from `input.task` regardless of seeding; project() must do the same or the
   * task is silently dropped (no goal in the system prompt, empty messages[] →
   * provider rejects a zero-user-turn request). `input.task` is required + always
   * present, unlike the conditional `state.meta.taskDescription`.
   */
  task?: string,
  /**
   * H1: carried prior context (KernelInput.priorContext) — switch handoffs,
   * ToT approach summaries, reflexion hints, memory bootstrap. Threaded to
   * AssemblyInput so systemPromptStage can render it (audit 03-F1).
   */
  priorContext?: string,
  /**
   * The model's REAL tool-calling dialect (`context.toolCallingDriver.mode`).
   * Was hardcoded `"native-fc"` — a dialect-blindness bug: the assembly rendered
   * the full in-prompt tool reference for EVERY model, duplicating the native-FC
   * `tools` array on capable models (dialect-blindness class, 2026-08-05). Now
   * threaded so `systemPromptStage` can skip the redundant in-prompt copy on
   * native-FC. Defaults to `"text-parse"` = render (the pre-fix behaviour) for
   * callers that don't specify.
   */
  dialect: "native-fc" | "text-parse" | "none" = "text-parse",
  /**
   * Resolved harness config for this pass (`KernelInput.harness`, Task 3).
   * Threaded into `capability` and onto `AssemblyInput.harness` so the
   * assembly-stage call sites (`systemPromptStage`, `projectResultsStage`)
   * read the CARRIED config instead of re-resolving from the environment.
   * Absent → those sites fall back to `resolveHarnessConfig()` (env/default),
   * byte-identical to pre-Task-3 behavior.
   */
  harness?: ResolvedHarness,
  /**
   * D-2026-07-28-C: KernelInput.remainingGoals — named sub-goals not yet
   * complete, e.g. plan-execute's pending/in_progress `Plan.steps` titles.
   * Seeds the `goal_state` event `volatileTailStage` renders as
   * "Remaining steps: …". Absent/empty ⇒ no event appended, byte-identical
   * to pre-wiring behavior.
   */
  remainingGoals?: readonly string[],
  /** `KernelInput.posture`: under `"plan"` the rendered goal is framed as plan-only (policy/plan-task-frame.ts). */
  posture?: RunPosture,
  /**
   * `KernelInput.currentTurnText`: the producer-typed current chat turn. When
   * non-blank and contained in `task` (same guard as strategy-contract.ts), the
   * system prompt's Goal line carries only this turn; the inlined history stays
   * once in the first user message.
   */
  currentTurnText?: string,
): AssemblyInput {
  // ── 1. Seed ResultStore from scratchpad ──────────────────────────────────
  //
  // Build a storedKey→toolName lookup from tool_result messages first so the
  // store entries carry a useful tool name instead of the generic "tool" fallback.
  const storedKeyToTool = new Map<string, string>();
  for (const msg of state.messages) {
    if (msg.role === "tool_result" && msg.storedKey) {
      storedKeyToTool.set(msg.storedKey, msg.toolName);
    }
  }

  const store = new ResultStore();
  for (const [storedKey, rawValue] of state.scratchpad) {
    const value = resolveScratchpadValue(rawValue);
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = value;
    }
    const toolName = storedKeyToTool.get(storedKey) ?? "tool";
    store.putWithRef(storedKey, toolName, parsed);
  }

  // ── 1b. Read `preserveOnCompaction` off observation steps (C4, audit 03-F4) ──
  //
  // The flag is SET by makeObservationResult (preserve when !success ||
  // category==="error") but was READ BY NOTHING. Build a toolCallId→preserve map
  // from the observation steps so it can ride the EventLog `tool_result` event
  // into the compaction path (which now honors it). Observation steps link back
  // to their originating tool call via `metadata.toolCallId`.
  const preserveByCallId = new Map<string, boolean>();
  // Every call this run observed: act time sized its result, so the projection
  // shows the message's own text and never cuts it again.
  const sizedCallIds = new Set<string>();
  for (const step of state.steps) {
    if (step.type !== "observation") continue;
    const callId = step.metadata?.toolCallId;
    if (typeof callId !== "string") continue;
    sizedCallIds.add(callId);
    if (step.metadata?.observationResult?.preserveOnCompaction === true) preserveByCallId.set(callId, true);
  }
  // Calls an act-phase guard refused (its tagged observation); the tool gate's
  // refusals are also marked on the message (`refused`). A duplicate replay is
  // guard-tagged too but returns the earlier result's data, so it is not one.
  const replayIds = new Set(
    state.steps.flatMap((s) =>
      s.type === "observation" && s.content.includes(DUPLICATE_REFUSAL_TAG) && typeof s.metadata?.toolCallId === "string"
        ? [s.metadata.toolCallId]
        : [],
    ),
  );
  const notRun = new Set([...notRunCallIds(state.steps)].filter((id) => !replayIds.has(id)));

  // ── 2. Build EventLog ────────────────────────────────────────────────────
  //
  // Single-turn threads (no `sessionTurn: true` messages) keep the exact
  // historical projection; multi-turn session threads preserve exact
  // chronological ordering across carried turns, tool exchanges, and the live
  // current-turn goal.
  let log = new EventLog();

  const appendToolResultMessage = (
    msg: Extract<KernelState["messages"][number], { readonly role: "tool_result" }>,
  ): void => {
    let ref: string;
    let recovered = false;
    if (msg.storedKey) {
      ref = msg.storedKey;
      if (!store.has(ref)) {
        store.putWithRef(ref, msg.toolName, contentText(msg.content), false);
        recovered = true;
      }
    } else {
      ref = store.put(msg.toolName, contentText(msg.content));
    }
    const media = mediaPartsOf(msg.content);
    log = log.append({
      kind: "tool_result",
      callId: msg.toolCallId,
      ref,
      shape: "result",
      // A stored result's message is its notice, which names where the rest is.
      ...(msg.storedKey !== undefined || sizedCallIds.has(msg.toolCallId) ? { text: contentText(msg.content) } : {}),
      ...(preserveByCallId.get(msg.toolCallId) === true ? { preserve: true } : {}),
      ...(media.length > 0 ? { parts: media } : {}),
      ...(recovered ? { recovered: true as const } : {}),
      ...(msg.refused === true || notRun.has(msg.toolCallId) ? { notRun: true as const } : {}),
    });
  };

  const appendAssistantThoughtAndCalls = (
    msg: Extract<KernelState["messages"][number], { readonly role: "assistant" }>,
  ): void => {
    const thought = normalizeContent(msg.content);
    const thoughtText = contentText(thought);
    if (typeof thought !== "string") {
      log = log.append({ kind: "thought", text: thoughtText, parts: thought });
    } else if (thoughtText.trim().length > 0) {
      log = log.append({ kind: "thought", text: thoughtText });
    }
    for (const tc of msg.toolCalls ?? []) {
      const args: Record<string, unknown> =
        tc.arguments !== null &&
        typeof tc.arguments === "object" &&
        !Array.isArray(tc.arguments)
          ? (tc.arguments as Record<string, unknown>)
          : {};
      log = log.append({
        kind: "tool_called",
        tool: tc.name,
        callId: tc.id,
        args,
      });
    }
  };

  const hasSessionTurns = state.messages.some((m) => m.sessionTurn === true);

  if (!hasSessionTurns) {
    // A steering or durable report message is never the goal, even when it is the first user turn.
    const firstUser = state.messages.find(
      (m) => m.role === "user" && m.steeringId === undefined && m.durableReport !== true,
    );
    // Typed parts (Plan 9 Phase 4): the goal keeps its text for the system prompt
    // and carries the parts only when a non-text part is present.
    // Plan posture frames the goal the model SEES (system-prompt goal + user turn); state.messages and input.task stay raw.
    const goalContent = frameGoalForPosture(
      firstUser && firstUser.role === "user" ? normalizeContent(firstUser.content) : (task ?? ""),
      posture,
    );
    const goalText = contentText(goalContent);
    if (typeof goalContent !== "string") {
      log = log.append({ kind: "goal", text: goalText, parts: goalContent });
    } else if (goalText) {
      log = log.append({ kind: "goal", text: goalText });
    }
    if (remainingGoals && remainingGoals.length > 0) {
      log = log.append({ kind: "goal_state", remaining: remainingGoals });
    }

    for (const msg of state.messages) {
      if (msg.role === "assistant") {
        appendAssistantThoughtAndCalls(msg);
      } else if (msg.role === "user") {
        if (msg.steeringId !== undefined) {
          log = log.append({ kind: "user_steering", id: msg.steeringId, text: contentText(msg.content) });
        } else if (msg.durableReport === true) {
          log = log.append({ kind: "durable_report", text: contentText(msg.content) });
        }
      } else if (msg.role === "tool_result") {
        appendToolResultMessage(msg);
      }
    }
  } else {
    let currentGoalMsgIdx = -1;
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const m = state.messages[i]!;
      if (m.role === "user" && m.steeringId === undefined && m.durableReport !== true && m.sessionTurn !== true) {
        currentGoalMsgIdx = i;
        break;
      }
    }
    const rawGoal =
      currentGoalMsgIdx >= 0
        ? normalizeContent(state.messages[currentGoalMsgIdx]!.content)
        : (task ?? "");
    const goalContent = frameGoalForPosture(rawGoal, posture);
    const goalText = contentText(goalContent);
    const goalEvent =
      typeof goalContent !== "string"
        ? ({ kind: "goal", text: goalText, parts: goalContent } as const)
        : goalText
          ? ({ kind: "goal", text: goalText } as const)
          : undefined;

    for (let i = 0; i < state.messages.length; i++) {
      const msg = state.messages[i]!;
      if (i === currentGoalMsgIdx) {
        if (goalEvent !== undefined) log = log.append(goalEvent);
        if (remainingGoals && remainingGoals.length > 0) {
          log = log.append({ kind: "goal_state", remaining: remainingGoals });
        }
      } else if (msg.role === "user") {
        if (msg.steeringId !== undefined) {
          log = log.append({ kind: "user_steering", id: msg.steeringId, text: contentText(msg.content) });
        } else if (msg.durableReport === true) {
          log = log.append({ kind: "durable_report", text: contentText(msg.content) });
        } else if (msg.sessionTurn === true) {
          const norm = normalizeContent(msg.content);
          const text = contentText(norm);
          if (typeof norm !== "string") {
            log = log.append({ kind: "session_user", text, parts: norm });
          } else {
            log = log.append({ kind: "session_user", text });
          }
        }
      } else if (msg.role === "assistant") {
        const hasCalls = (msg.toolCalls?.length ?? 0) > 0;
        if (msg.sessionTurn === true && !hasCalls) {
          const norm = normalizeContent(msg.content);
          const text = contentText(norm);
          if (typeof norm !== "string") {
            log = log.append({ kind: "session_assistant", text, parts: norm });
          } else if (text.length > 0) {
            log = log.append({ kind: "session_assistant", text });
          }
        } else {
          appendAssistantThoughtAndCalls(msg);
        }
      } else if (msg.role === "tool_result") {
        appendToolResultMessage(msg);
      }
    }

    if (currentGoalMsgIdx === -1) {
      if (goalEvent !== undefined) log = log.append(goalEvent);
      if (remainingGoals && remainingGoals.length > 0) {
        log = log.append({ kind: "goal_state", remaining: remainingGoals });
      }
    }
  }

  // ── 3. Resolve capability ────────────────────────────────────────────────
  // Match both the effective num_ctx and the active wire output reserve
  // (prepare-think-gateway-call.ts) so compaction never runs with a blind spot
  // between PROJECTION_OUTPUT_BUDGET and the real gateway budget.
  const tier: Tier = (profile.tier as Tier) ?? "mid";
  const economizeBand = downshiftBudgetBand(
    state.meta.horizonProfile === "long",
    state.meta.assessment,
  );
  const baseThinkIntent: LlmCallIntent = {
    purpose: "think",
    tier,
    thinkingModel: profile.thinkingModel === true,
    ...(economizeBand ? { paceBand: economizeBand } : {}),
    ...(state.maxOutputTokensOverride !== undefined
      ? { budgetTokens: state.maxOutputTokensOverride }
      : {}),
  };
  const thinkIntent: LlmCallIntent =
    state.meta.harnessPlan !== undefined
      ? applyPlanBudgetClass(baseThinkIntent, toGatewayBudgetClass(state.meta.harnessPlan.budget.budgetClass))
      : baseThinkIntent;
  const capability = resolveCapability({
    window: resolveEffectiveNumCtx(profile) ?? DEFAULT_PROJECTION_WINDOW,
    outputBudget: guardOutputReserve(thinkIntent),
    dialect,
    tier,
    ...(harness ? { harness } : {}),
  });

  // Augment tools with the dispatcher's requiredTools + the profile's schema-detail
  // so the in-prompt tool reference (systemPromptStage) can render the tier-adaptive
  // "Required tools (call these)" grouping for weak-FC local models. Both are read
  // from state/profile here — no caller (think.ts) change needed.
  const toolsWithPolicy = {
    ...tools,
    ...(state.meta.requiredTools ? { requiredTools: state.meta.requiredTools } : {}),
    ...((profile as { toolSchemaDetail?: "names-only" | "names-and-types" | "full" }).toolSchemaDetail
      ? { detail: (profile as { toolSchemaDetail?: "names-only" | "names-and-types" | "full" }).toolSchemaDetail }
      : {}),
  };
  // Thread the run's custom environmentContext (date overrides + caller fields) onto
  // the persona so systemPromptStage's Environment block reproduces them — state-read,
  // no think.ts change. (state.environmentContext is set from input by react-kernel.)
  const personaWithEnv = state.environmentContext
    ? { ...persona, environmentContext: state.environmentContext }
    : persona;
  // ── D1 (Projector): thread the upstream DAG nodes off state ────────────────
  // The projector RENDERS from (contract, ledger, assessment) — read here (never
  // mutated). `longHorizon` is the opt-in profile gate. All optional → absent
  // (no contract/ledger/assessment/profile) reproduces pre-D1 output byte-for-byte.
  const dagInputs = {
    ...(state.meta.runContract ? { contract: state.meta.runContract } : {}),
    ...(state.ledger && state.ledger.length > 0 ? { ledger: state.ledger } : {}),
    ...(state.meta.assessment ? { assessment: state.meta.assessment } : {}),
    ...(state.meta.horizonProfile === "long" ? { longHorizon: true } : {}),
  };

  const systemGoal =
    currentTurnText !== undefined && currentTurnText.trim().length > 0 && (task ?? "").includes(currentTurnText)
      ? contentText(frameGoalForPosture(currentTurnText, posture))
      : undefined;

  const compactionTriggerRatio =
    state.meta.harnessPlan !== undefined
      ? resolveTierProfile(capability.tier).contextEconomy.compactionTriggerRatio
      : undefined;

  // No model reply yet, but the harness already ran a tool (input prefetch):
  // the thread ends on a tool result, and the tail must not stand alone there.
  const actions = state.steps.filter((s) => s.type === "action");
  const harnessActedFirst = actions.length > 0 && actions.every((s) => s.metadata?.initiator === "harness");

  const remainingIterations =
    state.meta.maxIterations !== undefined || state.meta.runIterationsLeft !== undefined
      ? Math.max(
          0,
          (state.meta.runIterationsLeft ?? maxIterationsOf(state.meta)) -
            Math.max(state.iteration, state.llmCalls ?? 0),
        )
      : undefined;

  return {
    log,
    capability,
    store,
    persona: personaWithEnv,
    iteration: state.iteration,
    ...(remainingIterations !== undefined ? { remainingIterations } : {}),
    ...(harnessActedFirst ? { restateTask: true } : {}),
    ...(state.skillsContext ? { skillsContext: state.skillsContext } : {}),
    tools: toolsWithPolicy,
    ...(priorContext?.trim() ? { priorContext } : {}),
    ...(systemGoal !== undefined ? { systemGoal } : {}),
    ...(harness ? { harness } : {}),
    ...(state.meta.awaitingApprovalFor !== undefined ? { pendingApproval: true } : {}),
    ...(compactionTriggerRatio !== undefined && compactionTriggerRatio < 1.0
      ? { compactionTriggerRatio }
      : {}),
    ...dagInputs,
  };
}
