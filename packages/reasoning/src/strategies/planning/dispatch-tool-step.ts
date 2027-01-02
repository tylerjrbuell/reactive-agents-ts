// File: src/strategies/planning/dispatch-tool-step.ts
/**
 * Shared direct `tool_call` step dispatcher for `plan-execute` and `blueprint`.
 *
 * Unifies the canonical tool execution boundary so both DAG strategies share:
 *  - Durable HITL detach-approval preflight (`RunEnvelope` -> `shouldGate` ->
 *    `preflightGatedCall`), returning a `KernelPause` instead of executing an
 *    unapproved tool or degrading to `reactive`.
 *  - Dependency reference resolution (`resolveStepReferences`) with explicit
 *    unresolved-reference policy (`"blank"` for plan-execute, `"fail"` for
 *    blueprint's 0-LLM DAG worker).
 *  - Synthetic `KernelStateLike` construction and canonical
 *    `executeToolAndObserve` invocation (healing with `getFileRoot()`,
 *    compression, sanitize/strip hooks, policy gate, ledger sink, call budget).
 *  - Canonical ledger pair (`action` + `observe.obsStep`) always recording
 *    **post-heal** `observe.healedArgs` so replay `argsHash` never diverges
 *    from the trace.
 */
import { Effect, type Ref } from "effect";
import { LLMService } from "@reactive-agents/llm-provider";
import { getFileRoot, type ResultCompressionConfig } from "@reactive-agents/tools";
import type { LogEvent } from "@reactive-agents/observability";
import {
  deliverableToContent,
  type HarnessPipeline,
  type KernelStateLike,
} from "@reactive-agents/core";
import { resolveStepReferences, type PlanStep } from "../../types/plan.js";
import type { ReasoningStep } from "../../types/index.js";
import { anyFromStepRe } from "../../assembly/ref-grammar.js";
import { RunEnvelope } from "../../kernel/envelope/run-envelope.js";
import { executeToolAndObserve } from "../../kernel/capabilities/act/tool-observe.js";
import { FILE_TOOL_NAMES } from "../../kernel/capabilities/act/act.js";
import { preflightGatedCall } from "../../kernel/capabilities/act/approval-gate.js";
import { shouldGate } from "../../kernel/capabilities/decide/tool-gating.js";
import type { ToolCallBudget } from "../../kernel/capabilities/decide/tool-call-budget.js";
import type { ToolSchema } from "../../kernel/capabilities/attend/tool-formatting.js";
import type { RunLedger } from "../../kernel/ledger/run-ledger.js";
import { makeStep, type KernelPause } from "../../kernel/capabilities/sense/step-utils.js";
import type { StrategyServices } from "../../kernel/utils/service-utils.js";
import { stepToEntries } from "../../kernel/ledger/step-projection.js";
import { noOutputStepText, sanitizeToolOutput } from "./plan-text.js";

/** Non-global check for any remaining `{{from_step:…}}` token after substitution. */
const UNRESOLVED_REF_RE = new RegExp(anyFromStepRe().source);

/** How unresolved `{{from_step:…}}` tokens are handled after substitution. */
export type UnresolvedRefPolicy = "blank" | "fail";

/**
 * Whether the call succeeded and returned nothing: the ledger's own `empty`
 * mark, read off the entry this observation projects to.
 */
const returnedNothing = (obsStep: ReasoningStep, iteration: number): boolean => {
  const own = stepToEntries(obsStep, iteration)[0];
  return own?.kind === "tool-result" && own.empty === true;
};

/**
 * A completed step as a `{{from_step:…}}` source. A call that returned nothing
 * substitutes nothing: {@link noOutputStepText} is the harness's text, not tool data.
 */
const asReferenceSource = (step: PlanStep): PlanStep =>
  step.toolName !== undefined && step.result === noOutputStepText(step.toolName)
    ? { ...step, result: "", fullResult: "" }
    : step;

/** Narrowed parameters shared by plan-execute and blueprint direct tool dispatch. */
export interface DispatchToolStepInput {
  readonly step: PlanStep;
  readonly stepIndex: number;
  readonly planId: string;
  readonly completedSteps: readonly PlanStep[];
  readonly strategy: "plan-execute" | "blueprint";
  readonly taskId: string;
  readonly kernelPass: string;
  readonly unresolvedRefPolicy: UnresolvedRefPolicy;
  readonly availableToolSchemas?: readonly ToolSchema[];
  readonly resultCompression?: ResultCompressionConfig;
  readonly harnessPipeline?: HarnessPipeline;
  readonly agentId?: string;
  readonly sessionId?: string;
  readonly allowedTools?: readonly string[];
  readonly forbiddenTools?: readonly string[];
  readonly ledgerSink?: Ref.Ref<RunLedger>;
  readonly callBudget?: ToolCallBudget;
  readonly emitLog: (event: LogEvent) => Effect.Effect<void, never>;
}

/** Normalized outcome of a single direct `tool_call` dispatch. */
export interface DispatchToolStepResult {
  readonly output: string;
  readonly fullResult?: string;
  readonly success: boolean;
  /** Set when the step stopped at a detach approval gate and did not run. */
  readonly pause?: KernelPause;
  /** Canonical `[action, observation]` ledger pair when dispatched. */
  readonly ledgerSteps?: readonly ReasoningStep[];
  /** Error text when pre-failed (e.g. unresolved dependency ref). */
  readonly error?: string;
}

/**
 * Dispatch one `tool_call` plan step through the canonical approval preflight,
 * reference resolver, `executeToolAndObserve` boundary, and post-heal ledger
 * pair builder.
 */
export function dispatchToolCallStep(
  params: DispatchToolStepInput,
  services: StrategyServices,
): Effect.Effect<DispatchToolStepResult, never, LLMService | RunEnvelope> {
  const { toolService, eventBus } = services;
  const { step, stepIndex, planId, completedSteps, strategy, taskId, kernelPass } = params;
  const toolName = step.toolName!;

  if (toolService._tag === "None") {
    const error = `Tool "${toolName}" requested but ToolService is not available`;
    return Effect.succeed({ output: error, success: false, error });
  }

  return Effect.gen(function* () {
    const rawArgs = step.toolArgs ?? {};
    const resolvedArgs = resolveStepReferences(rawArgs, completedSteps.map(asReferenceSource));

    // Unresolved dependency reference policy:
    //  - "fail" (blueprint): hard-fail without blanking; no mid-course LLM can recover.
    //  - "blank" (plan-execute): strip dangling tokens so the tool handles defaults.
    if (params.unresolvedRefPolicy === "fail") {
      const unresolved = Object.entries(resolvedArgs)
        .filter(([, v]) => typeof v === "string" && UNRESOLVED_REF_RE.test(v))
        .map(([k]) => k);
      if (unresolved.length > 0) {
        const error = `unresolved dependency reference(s) in arg(s) [${unresolved.join(", ")}] — a referenced step is missing or failed`;
        return { output: error, success: false, error };
      }
    }

    // Durable HITL gate (Phase D) — shared across both plan-execute and blueprint.
    // Runs on the resolved args before any blanking so preflight sees real values.
    const gatePolicy = (yield* RunEnvelope).rails.approvalPolicy;
    if (
      gatePolicy?.mode === "detach" &&
      shouldGate(toolName, gatePolicy, { iteration: stepIndex, args: resolvedArgs }) &&
      (yield* preflightGatedCall(toolService, toolName, resolvedArgs, gatePolicy, stepIndex)) === undefined
    ) {
      const pauseSentinel = deliverableToContent({
        source: "sentinel",
        reason: "awaiting_approval",
      });
      return {
        output: pauseSentinel,
        success: true,
        pause: {
          reason: "awaiting-approval" as const,
          output: pauseSentinel,
          awaitingApprovalFor: {
            gateId: crypto.randomUUID(),
            toolName,
            args: resolvedArgs,
          },
        },
      };
    }

    if (params.unresolvedRefPolicy === "blank") {
      for (const [key, value] of Object.entries(resolvedArgs)) {
        if (typeof value === "string") {
          resolvedArgs[key] = value.replace(anyFromStepRe(), "");
        }
      }
    }

    const syntheticState: KernelStateLike = {
      taskId,
      strategy,
      kernelType: "react",
      steps: completedSteps.map(() => ({ type: "observation" })),
      toolsUsed: new Set(
        completedSteps.map((s) => s.toolName).filter((n): n is string => !!n),
      ),
      iteration: stepIndex,
      tokens: 0,
      status: "acting",
      output: null,
      error: null,
      meta: {},
    };

    const callId = `${planId}_${step.id}`;
    const observe = yield* executeToolAndObserve(
      toolService,
      {
        toolName,
        args: resolvedArgs,
        ...(step.rationale && step.rationale.why
          ? {
              rationale: {
                why: step.rationale.why,
                ...(typeof step.rationale.confidence === "number"
                  ? { confidence: step.rationale.confidence }
                  : {}),
              },
            }
          : {}),
      },
      {
        iteration: stepIndex,
        phase: "act",
        strategy,
        state: syntheticState,
        callId,
      },
      {
        // A step's short form, for prompts that join many steps and have no tools.
        // No scratchpad, so a longer result is cut in the middle; `fullResult` keeps it whole.
        compression: params.resultCompression ?? { budget: 2000 },
        preprocess: (raw) => sanitizeToolOutput(toolName, raw, resolvedArgs),
        heal: {
          schemas: params.availableToolSchemas ?? [],
          fileToolNames: FILE_TOOL_NAMES,
          cwd: getFileRoot(),
        },
        ...(params.harnessPipeline ? { pipeline: params.harnessPipeline } : {}),
        eventBus,
        emitToolCallEvents: true,
        taskId,
        kernelPass,
        ...(params.agentId ? { agentId: params.agentId } : {}),
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        emitLog: params.emitLog,
        ...(params.allowedTools !== undefined ? { allowedTools: params.allowedTools } : {}),
        ...(params.forbiddenTools !== undefined ? { forbiddenTools: params.forbiddenTools } : {}),
        ...(params.ledgerSink ? { ledgerSink: params.ledgerSink } : {}),
        ...(params.callBudget ? { callBudget: params.callBudget } : {}),
      },
    );

    // Always record post-heal arguments (`observe.healedArgs`) so the ledger's
    // toolCall matches what executeToolAndObserve actually dispatched and traced.
    const ledgerSteps: readonly ReasoningStep[] = [
      makeStep("action", `[DISPATCH ${step.id}] ${toolName}`, {
        toolCall: {
          id: callId,
          name: toolName,
          arguments: observe.healedArgs,
        },
      }),
      observe.obsStep,
    ];

    // A blank result would read as "no result" to every later stage (blueprint
    // then re-ran the task). The ledger pair above keeps the blank observation.
    const noOutput = returnedNothing(observe.obsStep, stepIndex) ? noOutputStepText(toolName) : undefined;

    return {
      output: noOutput ?? observe.content,
      fullResult: noOutput ?? observe.fullResult ?? observe.content,
      success: observe.success,
      ...(observe.success ? {} : { error: observe.content }),
      ledgerSteps,
    };
  });
}
