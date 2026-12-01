/**
 * Verification-quality-gate THINK retry callback.
 *
 * When the verifier rejects a response, the orchestrator re-runs the THINK
 * phase with verification feedback already appended to `c.messages`. This
 * helper is the body of that retry's `guardedPhase(ctx, "think", ...)`
 * callback: it routes through ReasoningService when wired, or falls back to
 * a single inline LLM call (the byte-for-byte path verification-quality-gate
 * tests pin: llmCallCount === 2 / verifyCallCount === 2).
 *
 * Extracted from `execution-engine.ts:2148-2308` (W23 step 6a-2) to shrink the
 * engine module without changing behavior. Error sites
 * (`runtime/src/execution-engine.ts:NNNN` / `:invalid-shape` / `:reasoning-failed`)
 * are intentionally retained for diagnostic compatibility with the inline-path
 * test files.
 */
import { Effect } from "effect";
import { addCost, emitErrorSwallowed, errorTag } from "@reactive-agents/core";
import type { MessageContent, Task } from "@reactive-agents/core";
import { LLMService } from "@reactive-agents/llm-provider";
import type { ModelCalibration } from "@reactive-agents/llm-provider";
import { absorbedLedgerMetadata } from "../../run-ledger-scope.js";
import { addedRunKernelTurns, passKernelTurns, readRunKernelTurns } from "../../run-kernel-turns.js";
import type { ExecutionContext, ReactiveAgentsConfig } from "../../../types.js";
import type { ObsLike, EbLike } from "../../runtime-context.js";
import { extractTaskText, isEnforcedAbstention, normalizeReasoningResult } from "../../util.js";
import type { ReasoningServiceLike } from "../../types-reasoning.js";
import { readPosture } from "../../../chat/todo-seed.js";
import { buildRunEnvelopeFromConfig } from "../../run-envelope-config.js";
import { registeredApprovalTools } from "../../registered-approval-tools.js";
import { runEnvironmentContext } from "../../workspace-context.js";
import { asExecutionContextEffect } from "./as-execution-context-effect.js";
import { calibrationRequestFields } from "./setup/calibration.js";

type ReasoningExecuteRequest = Parameters<ReasoningServiceLike["execute"]>[0];

export interface VerificationThinkRetryDeps {
  readonly config: ReactiveAgentsConfig;
  readonly task: Task;
  readonly reasoningOpt:
    | { readonly _tag: "Some"; readonly value: ReasoningServiceLike }
    | { readonly _tag: "None" };
  readonly taskCategory: string;
  readonly resolvedCalibration: ModelCalibration | undefined;
  readonly obs: ObsLike | null;
  readonly eb: EbLike | null;
}

/**
 * End the run on a failed retry the same way as any other reasoning failure:
 * the output is empty (the harness never writes its own text into it) and the
 * cause rides the strategy result's `error`, which result assembly reads as
 * the run's failure cause. The first pass's steps and metadata are kept.
 */
const failedRetry = (c: ExecutionContext, cause: string): ExecutionContext => {
  const prior = c.metadata.reasoningResult;
  return {
    ...c,
    metadata: {
      ...c.metadata,
      lastResponse: "",
      isComplete: true,
      reasoningResult: {
        ...(prior ?? { metadata: { cost: 0, tokensUsed: 0, stepsCount: 0 } }),
        output: "",
        status: "failed",
        error: cause,
      },
    },
  };
};

export const runVerificationThinkRetry = (
  c: ExecutionContext,
  deps: VerificationThinkRetryDeps,
): Effect.Effect<ExecutionContext, never> => {
  const { config, task, reasoningOpt, taskCategory, resolvedCalibration, obs, eb } = deps;
  return asExecutionContextEffect(Effect.gen(function* () {
    // Review C1 mirror: the retry pass is fenced from enforcement (it cannot
    // call a tool), so re-running it against an ENFORCED honest abstention
    // would replace the sentinel with ungrounded prose. A run that honestly
    // declined is not a run to "revise".
    if (isEnforcedAbstention(c.metadata.reasoningResult)) return c;
    if (reasoningOpt._tag === "Some") {
      // ── Kernel-routed retry ──
      // availableTools: [] + maxIterations: 1 makes this
      // single-shot (no tool execution, no loop re-entry).
      // The verifier feedback message is already in
      // c.messages (appended above) and flows in via
      // initialMessages.
      const retryEffect = reasoningOpt.value.execute({
        taskDescription: extractTaskText(task.input),
        taskType: task.type,
        memoryContext: "",
        availableTools: [],
        availableToolSchemas: [],
        allToolSchemas: [],
        strategy:
          (c.selectedStrategy ?? "reactive") as ReasoningExecuteRequest["strategy"],
        contextProfile: {
          ...config.contextProfile,
          maxIterations: 1,
        },
        providerName: String(config.provider ?? ""),
        systemPrompt: config.systemPrompt,
        taskId: c.taskId,
        agentId: config.agentId,
        sessionId: c.taskId,
        modelId: String(config.defaultModel ?? ""),
        taskCategory,
        // GH temp-threading (Wave-4, review round-1): THIRD seam of the same
        // defect shape. This retry re-runs the REAL task and its output
        // becomes the user-visible answer, so the commanded
        // `.withModel({temperature})` must survive here exactly as on the
        // primary pass: command-first, mirroring the reasoning-think.ts
        // merge (`config.temperature ?? config.contextProfile?.temperature`).
        // Unset command keeps the profile value (no behavior change).
        temperature: (config.temperature ??
          config.contextProfile?.temperature) as number | undefined,
        // Same `Environment:` block as the primary pass (workspace context when opted in).
        environmentContext: yield* runEnvironmentContext(
          config.environmentContext as Record<string, string> | undefined,
        ),
        initialMessages: c.messages as readonly { readonly role: "user" | "assistant"; readonly content: MessageContent }[],
        ...calibrationRequestFields(config, resolvedCalibration),
        // Cross-cutting cascade (2026-07-22) — this retry re-runs the REAL task
        // (`taskDescription` is the task, the verifier feedback rides
        // `initialMessages`) and its output becomes the user-visible answer, so
        // it must be judged under the same harness as the first pass. Built
        // through the ONE config→envelope mapper (review I3).
        //
        // The two resume rails (`approvalDecision` / `interactionResponse`) are
        // deliberately absent — see `RunEnvelopeExtras`. `availableTools: []`
        // also makes the approval gate moot here; the policy is carried anyway
        // so it never depends on the tool list happening to be empty.
        //
        // `auxiliaryPass: true` (review C1) — this pass is a FRAGMENT: with
        // `availableTools: []` and `maxIterations: 1` it cannot call a tool at
        // all, so its `steps` can never contain the required-tool evidence.
        // Judged as a terminal it looked like a fabrication, and
        // `.withFabricationGuard("block")` replaced a correct, tool-grounded
        // answer with the abstention sentinel. The evidence is in the FIRST
        // pass, which was judged as the terminal it is.
        envelope: buildRunEnvelopeFromConfig(config, {
          auxiliaryPass: true,
          posture: readPosture(task),
          runTask: extractTaskText(task.input),
          gatedTools: yield* registeredApprovalTools(config),
        }),
      });
      const retryOutcome = yield* Effect.exit(retryEffect);
      if (retryOutcome._tag === "Success") {
        const norm = normalizeReasoningResult(retryOutcome.value);
        if (norm) {
          const retryOutput = String(norm.output ?? "");
          return {
            ...c,
            messages: [
              ...c.messages,
              { role: "assistant", content: retryOutput },
            ],
            tokensUsed:
              c.tokensUsed + (norm.metadata.tokensUsed ?? 0),
            cost: c.cost + (norm.metadata.cost ?? 0),
            // The retry's kernel turns add to the run's (run-kernel-turns.ts).
            iteration: (readRunKernelTurns(c.metadata) ?? c.iteration) + passKernelTurns(norm),
            metadata: {
              ...c.metadata,
              ...addedRunKernelTurns(c.metadata, norm),
              lastResponse: retryOutput,
              isComplete: norm.status === "completed",
              reasoningResult: norm,
              stepsCount: norm.metadata.stepsCount,
              reasoningSteps: norm.steps ?? [],
              // Wave C.2 — this retry is a separate kernel execution whose
              // ledger starts at seq 0, and it overwrites `reasoningResult`
              // above. Absorbing it re-bases the seqs onto the run's ledger and
              // stamps the provenance, so the first pass's facts survive and
              // this pass's are attributable rather than anonymous.
              ...absorbedLedgerMetadata(c.metadata, norm, "verification-retry"),
            },
          };
        }
        // Reasoning returned an unrecognized shape — surface a
        // soft error and let the loop terminate (mirrors the
        // strategyFallback pattern at lines ~1707-1712).
        if (obs) {
          yield* obs.info(
            "[engine] WARN: verification retry — reasoning returned invalid shape; terminating with error",
          ).pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/phases/agent-loop/verification-think-retry.ts:invalid-shape", tag: errorTag(err) })));
        }
        return failedRetry(c, "Verification retry failed: reasoning returned an invalid result shape.");
      }
      // Reasoning effect failed — log + terminate.
      if (obs) {
        yield* obs.info(
          `[engine] WARN: verification retry — reasoning failed: ${String(retryOutcome.cause)}`,
        ).pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/phases/agent-loop/verification-think-retry.ts:reasoning-failed", tag: errorTag(err) })));
      }
      return failedRetry(c, `Verification retry failed: ${String(retryOutcome.cause)}`);
    }

    // ── Fallback: inline LLM call (preserves the no-reasoning
    // contract asserted by verification-quality-gate.test.ts) ──
    const llm = yield* LLMService;

    const defaultPrompt =
      config.systemPrompt ?? "You are a helpful AI assistant.";
    const messagesToSend = [
      { role: "system", content: defaultPrompt },
      ...c.messages,
    ];

    const llmRequest = {
      messages: messagesToSend,
      model: c.selectedModel,
      taskId: c.taskId,
    } as Parameters<typeof llm.complete>[0] & { taskId: string };

    const response = yield* llm.complete(llmRequest);

    const fallbackTransitions = (response as { fallbackTransitions?: Array<{
      fromProvider: string;
      toProvider: string;
      reason: string;
      attemptNumber: number;
    }> }).fallbackTransitions;
    if (eb && fallbackTransitions && fallbackTransitions.length > 0) {
      for (const transition of fallbackTransitions) {
        yield* eb.publish({
          _tag: "ProviderFallbackActivated",
          taskId: c.taskId,
          fromProvider: transition.fromProvider,
          toProvider: transition.toProvider,
          reason: transition.reason,
          attemptNumber: transition.attemptNumber,
        }).pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/phases/agent-loop/verification-think-retry.ts:emit-provider-fallback", tag: errorTag(err) })));
      }
    }

    const retryDone =
      response.stopReason === "end_turn" &&
      !response.toolCalls?.length;

    return {
      ...c,
      messages: [
        ...c.messages,
        { role: "assistant", content: response.content },
      ],
      tokensUsed:
        c.tokensUsed + (response.usage?.totalTokens ?? 0),
      // Known cost only: an unpriced call adds nothing here. Completeness is
      // the run meter's (this call fed it through the observable wrapper);
      // settleRunSpend replaces ctx.cost with the meter total before any
      // reader sees it.
      cost: addCost({ usd: c.cost, complete: true }, response.usage?.estimatedCost).usd,
      iteration: c.iteration + 1,
      metadata: {
        ...c.metadata,
        lastResponse: response.content,
        isComplete: retryDone,
      },
    };
  }));
};
