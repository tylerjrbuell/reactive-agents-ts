/**
 * Stream-scoped structured output extraction for `runStream(task, { outputSchema })`.
 *
 * Runs inside `executeStream`'s producer (under `withPostRunCost`) BEFORE
 * `StreamCompleted` is built and BEFORE the stream's EventBus subscriptions
 * close, so every extraction attempt (native and prompt-mode retries):
 *   1. emits `TokenUsage` onto the public stream,
 *   2. accumulates into `StreamCompleted.metadata` (tokens, cost, llmCalls, duration),
 *   3. is reflected in `RunCostFinalized`.
 */
import { Effect, FiberRef, Layer, Option } from "effect";
import type { TaskResult, StructuredOutputReport } from "@reactive-agents/core";
import { LLMService } from "@reactive-agents/llm-provider";
import {
  CurrentRunBudget,
  buildEvidenceCorpusFromSteps,
  costSumOf,
  groundFields,
  groundedExtract,
  type ReasoningStep,
  type SchemaContract,
} from "@reactive-agents/reasoning";
import type { OutputSchemaOptions } from "../../builder/types.js";
import type { AgentResultMetadata } from "../../builder/agent-result.js";
import { StructuredOutputError } from "../../errors/structured-output-error.js";
import { extractObjectFromAnswer, parseJsonLoose, providedValueViolation } from "./extract-object.js";
import { costCompleteField, resultCost, runCostTotal } from "./run-cost.js";

/** Extra structured-output fields merged onto `StreamCompleted`. */
export interface StreamSchemaExtra {
  readonly object?: unknown;
  readonly objectError?: string;
  readonly objectReport?: StructuredOutputReport;
  readonly provenance?: Record<string, { source: string; evidence: string }>;
  readonly confidence?: Record<string, number>;
  readonly abstained?: Record<string, string>;
}

/** Required top-level keys of a JSON Schema object (empty for non-objects). */
export function requiredKeysOf(jsonSchema: Record<string, unknown> | undefined): ReadonlySet<string> {
  const req = jsonSchema?.["required"];
  if (!Array.isArray(req)) return new Set();
  return new Set(req.filter((k): k is string => typeof k === "string"));
}

/** Omit optional fields whose grounding confidence falls below `abstainBelow`. */
export function applyAbstainBelow(
  obj: Record<string, unknown>,
  confidence: Readonly<Record<string, number>>,
  requiredKeys: ReadonlySet<string>,
  abstainBelow: number,
): { readonly object: Record<string, unknown>; readonly abstained?: Record<string, string> } {
  const kept: Record<string, unknown> = {};
  const abstained: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const score = confidence[k];
    if (!requiredKeys.has(k) && score !== undefined && score < abstainBelow) {
      abstained[k] = `Confidence ${score.toFixed(2)} below abstainBelow threshold ${abstainBelow}`;
    } else {
      kept[k] = v;
    }
  }
  return Object.keys(abstained).length > 0 ? { object: kept, abstained } : { object: kept };
}

/** Merge post-run extraction meter spend into the task result's metadata. */
const mergeExtractionSpend = (
  taskResult: TaskResult,
  meter: {
    readonly tokens: number;
    readonly cost: number;
    readonly costComplete?: boolean;
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly llmCalls?: number;
  } | null,
  startMs: number,
): TaskResult => {
  const extraCalls = meter?.llmCalls ?? 0;
  if (meter === null || (meter.tokens === 0 && extraCalls === 0 && meter.cost === 0)) {
    return taskResult;
  }
  const baseMeta = ((taskResult as { metadata?: AgentResultMetadata }).metadata ?? {
    duration: Date.now() - startMs,
    cost: 0,
    tokensUsed: 0,
    stepsCount: 0,
  }) as AgentResultMetadata;
  const totalCost = runCostTotal(resultCost(baseMeta), costSumOf(meter));
  const merged: AgentResultMetadata = {
    ...baseMeta,
    duration: Math.max(baseMeta.duration, Date.now() - startMs),
    tokensUsed: (baseMeta.tokensUsed ?? 0) + meter.tokens,
    cost: totalCost.usd,
    ...costCompleteField(totalCost.complete),
    ...(baseMeta.inputTokens !== undefined && meter.inputTokens !== undefined
      ? { inputTokens: baseMeta.inputTokens + meter.inputTokens }
      : {}),
    ...(baseMeta.outputTokens !== undefined && meter.outputTokens !== undefined
      ? { outputTokens: baseMeta.outputTokens + meter.outputTokens }
      : {}),
    ...(baseMeta.llmCalls !== undefined || extraCalls > 0
      ? { llmCalls: (baseMeta.llmCalls ?? 0) + extraCalls }
      : {}),
  };
  return { ...taskResult, metadata: merged };
};

/**
 * Run structured-output extraction for a completed stream task result inside
 * the stream's active `EventBus` and `withPostRunCost` meter scope.
 */
export const applyStreamOutputSchema = (params: {
  readonly taskId: string;
  readonly taskResult: TaskResult;
  readonly contract: SchemaContract<unknown>;
  readonly schemaOptions?: OutputSchemaOptions;
  readonly startMs: number;
}): Effect.Effect<{ readonly taskResult: TaskResult; readonly extra: StreamSchemaExtra }, StructuredOutputError> =>
  Effect.gen(function* () {
    const { taskId, taskResult, contract, schemaOptions, startMs } = params;
    const raw = taskResult as {
      readonly awaitingApprovalFor?: unknown;
      readonly awaitingInteractionFor?: unknown;
      readonly success?: unknown;
      readonly output?: unknown;
      readonly metadata?: { readonly reasoningSteps?: readonly ReasoningStep[] };
    };
    if (
      raw.awaitingApprovalFor !== undefined ||
      raw.awaitingInteractionFor !== undefined ||
      raw.success === false
    ) {
      return { taskResult, extra: {} };
    }

    const output = String(raw.output ?? "");
    const mode = schemaOptions?.mode ?? "auto";
    const onParseFail = schemaOptions?.onParseFail ?? "degrade";
    const abstainBelow = schemaOptions?.abstainBelow;
    const needsGrounding = mode === "grounded" || abstainBelow !== undefined;
    const steps = raw.metadata?.reasoningSteps ?? [];
    const evidenceCorpus = needsGrounding ? buildEvidenceCorpusFromSteps(steps) : "";

    const parsedLoose = parseJsonLoose(output);
    const direct = parsedLoose !== null ? contract.validate(parsedLoose) : null;
    if (direct?.ok === true) {
      if (needsGrounding) {
        const js = contract.toJsonSchema();
        const isTopLevelObject = !js || js["type"] === "object";
        if (
          isTopLevelObject &&
          typeof direct.value === "object" &&
          direct.value !== null &&
          !Array.isArray(direct.value)
        ) {
          const grounded = groundFields(direct.value as Record<string, unknown>, evidenceCorpus);
          const filtered =
            abstainBelow !== undefined
              ? applyAbstainBelow(
                  direct.value as Record<string, unknown>,
                  grounded.confidence,
                  requiredKeysOf(js),
                  abstainBelow,
                )
              : { object: direct.value, abstained: undefined };
          return {
            taskResult,
            extra: {
              object: filtered.object,
              provenance: grounded.provenance,
              confidence: grounded.confidence,
              ...(filtered.abstained !== undefined ? { abstained: filtered.abstained } : {}),
            },
          };
        }
      } else {
        return { taskResult, extra: { object: direct.value } };
      }
    }

    // The answer is JSON whose provided values break the contract (e.g. an
    // out-of-enum member): report that, never let extraction rewrite it.
    const violation = providedValueViolation(parsedLoose, direct);
    if (violation !== undefined) {
      if (onParseFail === "throw") {
        return yield* Effect.fail(new StructuredOutputError({ rawText: output, issues: [violation] }));
      }
      return { taskResult, extra: { objectError: violation } };
    }

    const llmOpt = yield* Effect.serviceOption(LLMService);
    if (Option.isNone(llmOpt)) {
      const msg = "LLMService is not available for structured output extraction";
      if (onParseFail === "throw") {
        return yield* Effect.fail(new StructuredOutputError({ rawText: output, issues: [msg] }));
      }
      return { taskResult, extra: { objectError: msg } };
    }
    const llmLayer = Layer.succeed(LLMService, llmOpt.value);

    if (needsGrounding) {
      const derived = yield* groundedExtract({
        contract,
        finalAnswer: output,
        evidenceCorpus,
        onParseFail,
        ...(abstainBelow !== undefined ? { abstainBelow } : {}),
        traceContext: { taskId },
      }).pipe(Effect.provide(llmLayer));
      const meter = yield* FiberRef.get(CurrentRunBudget);
      const mergedResult = mergeExtractionSpend(taskResult, meter, startMs);
      if (derived.objectError !== undefined && onParseFail === "throw") {
        return yield* Effect.fail(
          new StructuredOutputError({ rawText: output, issues: [derived.objectError] }),
        );
      }
      return {
        taskResult: mergedResult,
        extra: {
          ...(derived.object !== undefined ? { object: derived.object } : {}),
          ...(derived.objectError !== undefined ? { objectError: derived.objectError } : {}),
          ...(derived.provenance !== undefined ? { provenance: derived.provenance } : {}),
          ...(derived.confidence !== undefined ? { confidence: derived.confidence } : {}),
          ...(derived.abstained !== undefined ? { abstained: derived.abstained } : {}),
        },
      };
    }

    const extracted = yield* extractObjectFromAnswer({
      contract,
      finalAnswer: output,
      onParseFail: "degrade",
      traceContext: { taskId },
    }).pipe(Effect.provide(llmLayer));
    const meter = yield* FiberRef.get(CurrentRunBudget);
    const mergedResult = mergeExtractionSpend(taskResult, meter, startMs);
    if (extracted.objectError !== undefined && onParseFail === "throw") {
      return yield* Effect.fail(
        new StructuredOutputError({
          rawText: output,
          issues: [extracted.objectError],
          ...(extracted.objectReport !== undefined ? { report: extracted.objectReport } : {}),
        }),
      );
    }
    return {
      taskResult: mergedResult,
      extra: {
        ...(extracted.object !== undefined ? { object: extracted.object } : {}),
        ...(extracted.objectError !== undefined ? { objectError: extracted.objectError } : {}),
        ...(extracted.objectReport !== undefined ? { objectReport: extracted.objectReport } : {}),
      },
    };
  });
