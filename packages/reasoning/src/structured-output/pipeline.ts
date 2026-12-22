/**
 * Structured Output Pipeline — reliable JSON extraction from any LLM.
 *
 * 5-layer fallback:
 *   Layer 0: Provider-native structured output (completeStructured()) — fastest, most reliable
 *   Layer 1: High-signal prompting (schema as example, few-shot, "JSON only")
 *   Layer 2: JSON extraction & repair (pure functions, no LLM)
 *   Layer 3: Schema validation with Effect-TS coercion
 *   Layer 4: Retry with error feedback
 *
 * When the provider supports native JSON mode (OpenAI, Gemini, Ollama), the pipeline
 * delegates to completeStructured() first for schema-enforced output. If that fails,
 * it falls back to prompt engineering + repair.
 *
 * Observability: When EventBus is available, emits ReasoningStepCompleted events
 * with prompt/response data for logModelIO integration.
 */
import { Effect, Either, FiberRef, JSONSchema, Option, Schema } from "effect";
import { LLMService, StructuredUsageRef } from "@reactive-agents/llm-provider";
import { EMPTY_COST_SUM, EventBus, addCost } from "@reactive-agents/core";
import type { CostSum } from "@reactive-agents/core";
import { extractJsonBlock, repairJsonSteps } from "./json-repair.js";
import {
  fieldErrorsFromParseError,
  fieldErrorsFromPath,
  promptLayer,
  StructuredOutputExtractionError,
  valueChanged,
  type JsonRepairStep,
  type NativeOutcome,
  type StructuredFieldError,
  type StructuredOutputFailureKind,
  type StructuredOutputReport,
} from "./provenance.js";
import { gatewayComplete } from "../kernel/llm-gateway.js";
import { stripThinking } from "../kernel/utils/stream-parser.js";
import { emitErrorSwallowed, errorTag } from "@reactive-agents/core";
import type { SchemaContract } from "./schema-contract.js";
import { toStructuredCallReport, type StructuredCallReport } from "../kernel/utils/structured-call-report.js";
import { addKnown, contributedHalf } from "../kernel/utils/known-count.js";

/** The one structured-call spend rule; strategies pass `{ prompt, raw }` as the estimate fallback. */
export { structuredCallSpend } from "../kernel/utils/structured-call-report.js";

interface StructuredOutputBase<T> {
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly examples?: readonly T[];
  readonly maxRetries?: number;
  readonly temperature?: number;
  readonly maxTokens?: number;
  /** Skip completeStructured() and use prompt engineering only (default: false) */
  readonly forcePromptMode?: boolean;
  /**
   * Run correlation snapshot forwarded to the provider so the observable-LLM
   * chokepoint can key its LLMExchange + ContextPressure events to the real
   * run instead of the `"llm-direct"` placeholder. Native `completeStructured()`
   * reports usage on a fiber ref but no resolved context window, so its
   * ContextPressure cannot be reported (known gap).
   */
  readonly traceContext?: { readonly taskId?: string; readonly iteration?: number };
  /**
   * The strategy this extraction runs inside (e.g. a planner call inside
   * `plan-execute-reflect`). Published as `strategy` on the pipeline's
   * `ReasoningStepCompleted` events. The pipeline is a sub-call, not a
   * strategy: without this, consumers that read the run's strategy off those
   * events reported "structured-output-native" for a plan-execute run
   * (run 01M75SJ5SXXHSA63BKXM2R2P77). Unset keeps the pipeline's own labels.
   */
  readonly strategy?: string;
}

/**
 * Provide exactly one of `schema` or `contract` — passing neither or both is
 * a compile-time error via the discriminated union below.
 */
export type StructuredOutputConfig<T> =
  | (StructuredOutputBase<T> & { readonly schema: Schema.Schema<T>; readonly contract?: never })
  | (StructuredOutputBase<T> & { readonly contract: SchemaContract<T>; readonly schema?: never });

/**
 * Real provider usage summed across every attempt the pipeline made. A half is
 * `undefined` (unknown) once any attempt that spent tokens left it unreported.
 */
export interface StructuredOutputUsage {
  readonly inputTokens: number | undefined;
  readonly outputTokens: number | undefined;
  readonly totalTokens: number;
  /**
   * Known USD cost summed over the attempts. ABSENT when any attempt's price
   * was unknown (provider usage without `estimatedCost`): unknown, not $0.
   */
  readonly estimatedCost?: number;
}

/** `estimatedCost` field of a {@link StructuredOutputUsage} from a core cost total. */
const costField = (cost: CostSum): { readonly estimatedCost?: number } =>
  cost.complete ? { estimatedCost: cost.usd } : {};

const ZERO_USAGE: StructuredOutputUsage = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  estimatedCost: 0,
};

export interface StructuredOutputResult<T> {
  readonly data: T;
  readonly raw: string;
  readonly attempts: number;
  readonly repaired: boolean;
  /** Whether the result came from native provider structured output */
  readonly nativeMode: boolean;
  /** How the value was obtained: winning layer, attempts, repairs, coercion (see `provenance.ts`). */
  readonly report: StructuredOutputReport;
  /**
   * Real provider usage summed over ALL attempts (including failed ones —
   * they consumed tokens too), native and prompt-mode alike. The native
   * `completeStructured()` path reads it from the provider's
   * `StructuredUsageRef`; it stays zero only when the provider reported none
   * (treat totalTokens===0 as "unknown" — see `structuredCallSpend` in
   * kernel/utils/structured-call-report.ts, the one spend rule).
   * Before 2026-07-11 the pipeline DISCARDED response.usage on every attempt,
   * so blueprint reported 6,370 tokens for an 18,448-token run (trace
   * 01KX998PS2X3NW7JTAKBJMWPGN).
   */
  readonly usage: StructuredOutputUsage;
}

/** Provider usage in the pipeline's shape (`ZERO_USAGE` when none was reported). */
const toPipelineUsage = (usage: StructuredCallReport["usage"]): StructuredOutputUsage =>
  usage === null
    ? ZERO_USAGE
    : {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
        ...(usage.estimatedCost !== undefined ? { estimatedCost: usage.estimatedCost } : {}),
      };

/**
 * Try provider-native structured output first (Layer 0).
 * Returns the parsed data if the provider supports it and succeeds, plus the
 * usage the provider reported for the call either way (a failed native call
 * still billed its attempts; the prompt-mode fallback adds on top of it).
 */
const tryNativeStructuredOutput = <T>(
  llm: LLMService["Type"],
  config: StructuredOutputConfig<T>,
  effectSchema: Schema.Schema<T>,
  maxTokens: number,
  temp: number,
): Effect.Effect<
  {
    readonly result: StructuredOutputResult<T> | null;
    readonly usage: StructuredOutputUsage;
    /** `"succeeded"` here means the provider returned a value; the caller may still reject it. */
    readonly outcome: Exclude<NativeOutcome, "contract-rejected">;
    /** Native requests made (the provider's attempt count when reported, else 1 per call). */
    readonly attempts: number;
  },
  never
> =>
  Effect.gen(function* () {
    const caps = yield* llm.getStructuredOutputCapabilities();
    if (!caps.nativeJsonMode || config.forcePromptMode) {
      return { result: null, usage: ZERO_USAGE, outcome: "not-attempted" as const, attempts: 0 };
    }

    // The pipeline may not bind the ref (scripts/check-run-scope.sh), so it
    // snapshots it: an unchanged value after the call was not written by this
    // call (no provider report, no observable wrapper resetting it) and is
    // ignored rather than counted twice. Providers write a fresh object per call.
    const before = yield* FiberRef.get(StructuredUsageRef);
    const data = yield* llm.completeStructured({
      messages: [{ role: "user", content: config.prompt }],
      systemPrompt: config.systemPrompt,
      outputSchema: effectSchema,
      maxTokens,
      temperature: temp,
      maxParseRetries: 1,
      ...(config.traceContext ? { traceContext: config.traceContext } : {}),
    }).pipe(
      Effect.map((value) => ({ value })),
      // Catch both typed errors (Fail) and defects (Die/sync throws)
      Effect.sandbox,
      Effect.catchAll(() => Effect.succeed(null)),
    );

    const after = yield* FiberRef.get(StructuredUsageRef);
    const report = toStructuredCallReport(after === before ? null : after);
    const usage = toPipelineUsage(report.usage);
    const attempts = report.attempts !== null && report.attempts.length > 0 ? report.attempts.length : 1;
    if (data === null) return { result: null, usage, outcome: "failed" as const, attempts };
    return {
      result: {
        data: data.value,
        raw: JSON.stringify(data.value),
        attempts,
        repaired: false,
        nativeMode: true,
        report: {
          outcome: "success",
          layer: "native",
          native: "succeeded",
          attempts,
          promptAttempts: 0,
          repairs: [],
          coerced: false,
          budgetEscalated: false,
          fieldErrors: [],
        },
        usage,
      },
      usage,
      outcome: "succeeded" as const,
      attempts,
    };
  });

/**
 * Extract typed structured output from an LLM response.
 *
 * Strategy:
 * 1. If the provider supports native JSON mode, try completeStructured() first
 * 2. Fall back to prompt engineering + JSON repair + schema validation + retry
 */
export const extractStructuredOutput = <T>(
  config: StructuredOutputConfig<T>,
): Effect.Effect<StructuredOutputResult<T>, StructuredOutputExtractionError | Error, LLMService> =>
  runExtraction(config).pipe(
    Effect.tap((result) => publishReport(config, result.report)),
    Effect.tapError((err) =>
      "_tag" in err && err._tag === "StructuredOutputExtractionError" ? publishReport(config, err.report) : Effect.void,
    ),
  );

/**
 * Publish one `StructuredOutputReported` event for a finished extraction,
 * success or tagged failure. The one publish point, so every return path of
 * the pipeline reports exactly once. No EventBus in scope ⇒ no-op.
 */
const publishReport = <T>(
  config: StructuredOutputConfig<T>,
  report: StructuredOutputReport,
): Effect.Effect<void, never> =>
  Effect.serviceOption(EventBus).pipe(
    Effect.flatMap((eb) =>
      Option.isSome(eb)
        ? eb.value.publish({
            _tag: "StructuredOutputReported",
            taskId: config.traceContext?.taskId ?? "structured-output",
            ...(config.strategy !== undefined ? { strategy: config.strategy } : {}),
            report,
            timestamp: Date.now(),
          })
        : Effect.void,
    ),
    Effect.catchAll((err) => emitErrorSwallowed({ site: "reasoning/src/structured-output/pipeline.ts:report", tag: errorTag(err) })),
  );

const runExtraction = <T>(
  config: StructuredOutputConfig<T>,
): Effect.Effect<StructuredOutputResult<T>, StructuredOutputExtractionError | Error, LLMService> =>
  Effect.gen(function* () {
    const llm = yield* LLMService;
    const maxRetries = config.maxRetries ?? 2;
    const temp = config.temperature ?? 0.3;
    const maxTokens = config.maxTokens ?? 4096;

    // Resolve effective Effect Schema (from contract or direct schema field)
    const effectSchema = config.contract ? config.contract.effectSchema : config.schema;
    if (!effectSchema) {
      return yield* Effect.fail(new Error("extractStructuredOutput: provide `schema` or `contract`"));
    }

    // Final-layer validation: contract path uses contract.validate(); schema path uses Effect decode.
    // `message` is the text the retry prompt has always carried (model-visible, unchanged:
    // the contract's joined issues, or the first-error ParseError text); `fieldErrors` is
    // the provenance detail (the contract's issues, or EVERY Effect Schema error).
    const validateFinal = (
      parsed: unknown,
    ):
      | { readonly ok: true; readonly value: T }
      | { readonly ok: false; readonly message: string; readonly fieldErrors: readonly StructuredFieldError[] } => {
      if (config.contract) {
        const r = config.contract.validate(parsed);
        return r.ok
          ? { ok: true, value: r.value }
          : { ok: false, message: r.issues.map((i) => `${objectPathLabel(i.path)}: ${i.message}`).join("; "), fieldErrors: fieldErrorsFromPath(r.issues) };
      }
      const r = Schema.decodeUnknownEither(effectSchema)(parsed);
      if (Either.isRight(r)) return { ok: true, value: r.right };
      const all = Schema.decodeUnknownEither(effectSchema, { errors: "all" })(parsed);
      return {
        ok: false,
        message: r.left.message,
        fieldErrors: Either.isLeft(all) ? fieldErrorsFromParseError(all.left) : [],
      };
    };

    // Optional EventBus for logModelIO observability
    const ebOpt = yield* Effect.serviceOption(EventBus).pipe(
      Effect.catchAll(() => Effect.succeed(Option.none<EventBus["Type"]>())),
    );
    const eb = ebOpt._tag === "Some" ? ebOpt.value : null;

    // Layer 0: Try provider-native structured output first
    const native = yield* tryNativeStructuredOutput(llm, config, effectSchema, maxTokens, temp);
    const nativeResult = native.result;
    let nativeOutcome: NativeOutcome = native.outcome;
    if (nativeResult !== null) {
      // Fix 1: when a contract is set, re-validate the native result against it.
      // completeStructured() uses an Effect-Schema structural predicate that is
      // weaker than the full contract.validate() path (Standard-Schema / Zod /
      // Valibot contracts carry richer coercion and refinement rules).
      // If contract validation fails, discard the native result and fall through
      // to the prompt+repair loop so the user gets full repair semantics.
      if (config.contract) {
        const r = config.contract.validate(nativeResult.data);
        if (!r.ok) {
          // Native result failed contract validation — fall through to prompt path
          nativeOutcome = "contract-rejected";
        } else {
          const validated: StructuredOutputResult<T> = {
            ...nativeResult,
            data: r.value,
            report: { ...nativeResult.report, coerced: valueChanged(nativeResult.data, r.value) },
          };
          if (eb) {
            yield* eb.publish({
              _tag: "ReasoningStepCompleted",
              taskId: config.traceContext?.taskId ?? "structured-output",
              strategy: config.strategy ?? "structured-output-native",
              step: 1,
              totalSteps: 1,
              prompt: { system: config.systemPrompt ?? "", user: config.prompt },
              thought: validated.raw,
            }).pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "reasoning/src/structured-output/pipeline.ts:native-contract", tag: errorTag(err) })));
          }
          return validated;
        }
      } else {
        if (eb) {
          yield* eb.publish({
            _tag: "ReasoningStepCompleted",
            taskId: config.traceContext?.taskId ?? "structured-output",
            strategy: config.strategy ?? "structured-output-native",
            step: 1,
            totalSteps: 1,
            prompt: { system: config.systemPrompt ?? "", user: config.prompt },
            thought: nativeResult.raw,
          }).pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "reasoning/src/structured-output/pipeline.ts:116", tag: errorTag(err) })));
        }
        return nativeResult;
      }
    }

    // Fallback: prompt engineering + repair pipeline
    // Compute JSON Schema string ONCE for use in all prompt builder calls.
    const jsonSchemaString = computeJsonSchemaString(config, effectSchema);

    let lastError: string | null = null;
    // H4 (2026-07-08 sweep, audit 05-E10 / A2 remedy #1): retrying an
    // exhausted budget re-buys the same dead exchange (observed 3×115s of
    // empty responses when thinking consumed the whole output budget). On an
    // empty post-thinking payload: escalate the budget ONCE, and if the next
    // attempt is empty again, fail fast with the real cause instead of
    // burning the remaining retries.
    let effectiveMaxTokens = maxTokens;
    let budgetEscalated = false;

    // Real usage summed over every attempt — failed attempts consumed tokens
    // too, and hiding them is how the 6,370-vs-18,448 lie happened. Seeded
    // with the native call's usage when it ran and was discarded (failed, or
    // rejected by the contract): those attempts were billed as well.
    const usageAcc = {
      inputTokens: native.usage.inputTokens,
      outputTokens: native.usage.outputTokens,
      totalTokens: native.usage.totalTokens,
    };
    // Cost via core addCost: an attempt with no known price leaves the total
    // incomplete (estimatedCost absent on the result), never adds a $0.
    let costAcc: CostSum = addCost(EMPTY_COST_SUM, native.usage.estimatedCost);

    // Provenance of the deciding prompt-mode attempt; read by `failWith`.
    let lastRepairs: readonly JsonRepairStep[] = [];
    let lastFieldErrors: readonly StructuredFieldError[] = [];
    const failWith = (
      promptAttempts: number,
      kind: StructuredOutputFailureKind,
      message: string,
    ): StructuredOutputExtractionError =>
      new StructuredOutputExtractionError({
        message,
        report: {
          outcome: "failure",
          layer: null,
          native: nativeOutcome,
          attempts: native.attempts + promptAttempts,
          promptAttempts,
          repairs: lastRepairs,
          coerced: false,
          budgetEscalated,
          fieldErrors: lastFieldErrors,
          failure: { kind, message },
        },
      });

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      lastRepairs = [];
      lastFieldErrors = [];
      // Build prompt
      // Explicit annotation: lastError now derives from response.stopReason
      // (H4), which would otherwise create a prompt→response→lastError→prompt
      // inference cycle (TS7022).
      const prompt: string = attempt === 0
        ? buildStructuredPrompt(config, jsonSchemaString)
        : buildRetryPrompt(config, lastError ?? "Unknown error", jsonSchemaString);

      const systemPrompt = config.systemPrompt
        ? `${config.systemPrompt}\n\nRespond with ONLY valid JSON. No markdown, no explanation, no thinking tags.`
        : "Respond with ONLY valid JSON. No markdown, no explanation, no thinking tags.";

      // Layer 1: LLM call — budgetTokens carries the caller-resolved budget
      // (config.maxTokens ?? 4096, shared with the native path above).
      const response = yield* gatewayComplete(llm, { purpose: "extract", budgetTokens: effectiveMaxTokens }, {
        messages: [{ role: "user", content: prompt }],
        systemPrompt,
        // Repair retries run cool (0.1) for determinism, but never HOTTER than
        // the commanded temperature: a commanded 0 stays 0 (#250).
        temperature: attempt === 0 ? temp : Math.min(temp, 0.1),
        ...(config.traceContext ? { traceContext: config.traceContext } : {}),
      }).pipe(
        Effect.mapError((e) =>
          failWith(attempt + 1, "llm-error", `LLM call failed: ${e instanceof Error ? e.message : String(e)}`),
        ),
      );

      // Defensive: the LLMResponse type declares usage required, but
      // hand-rolled test doubles (and defensive provider paths) omit it —
      // accounting must never crash the extraction it accounts for.
      const attemptUsage: Partial<typeof response.usage> | undefined = response.usage;
      usageAcc.inputTokens = addKnown(usageAcc.inputTokens, contributedHalf(attemptUsage?.inputTokens, attemptUsage?.totalTokens));
      usageAcc.outputTokens = addKnown(usageAcc.outputTokens, contributedHalf(attemptUsage?.outputTokens, attemptUsage?.totalTokens));
      usageAcc.totalTokens += attemptUsage?.totalTokens ?? 0;
      costAcc = addCost(costAcc, attemptUsage?.estimatedCost);

      // Emit model IO event for logModelIO observability
      if (eb) {
        yield* eb.publish({
          _tag: "ReasoningStepCompleted",
          taskId: config.traceContext?.taskId ?? "structured-output",
          strategy: config.strategy ?? "structured-output",
          step: attempt + 1,
          totalSteps: maxRetries + 1,
          prompt: { system: systemPrompt, user: prompt },
          thought: response.content,
        }).pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "reasoning/src/structured-output/pipeline.ts:154", tag: errorTag(err) })));
      }

      // Strip <think>...</think> blocks before JSON extraction (thinking models)
      const raw = stripThinking(response.content);

      // H4 fail-fast: empty post-thinking payload = the budget died before any
      // JSON could be emitted (typically stopReason "max_tokens" with thinking
      // eating the window). A same-budget retry cannot succeed.
      if (raw.trim().length === 0) {
        if (!budgetEscalated) {
          budgetEscalated = true;
          effectiveMaxTokens = effectiveMaxTokens * 2;
          lastError = `empty content (stopReason=${response.stopReason}) — escalating output budget to ${effectiveMaxTokens}`;
          continue;
        }
        return yield* Effect.fail(
          failWith(
            attempt + 1,
            "empty-output",
            `Structured output failed: empty content twice (stopReason=${response.stopReason}); ` +
              `output budget ${effectiveMaxTokens} exhausted before any JSON — likely thinking consumed the window. Not retrying.`,
          ),
        );
      }

      let repaired = false;
      const repairs: JsonRepairStep[] = [];

      // Layer 2: Extract and repair JSON
      let jsonText = raw.trim();
      try {
        JSON.parse(jsonText);
      } catch {
        const extracted = extractJsonBlock(jsonText);
        if (extracted) {
          jsonText = extracted;
          repaired = true;
          repairs.push("extract-json-block");
        }
        try {
          JSON.parse(jsonText);
        } catch {
          const fixed = repairJsonSteps(jsonText);
          jsonText = fixed.text;
          repaired = true;
          repairs.push(...fixed.steps);
        }
      }
      lastRepairs = repairs;

      // Layer 3: Schema validation (via contract or direct Effect Schema)
      let failureKind: StructuredOutputFailureKind;
      try {
        const parsed: unknown = JSON.parse(jsonText);
        const checked = validateFinal(parsed);
        if (checked.ok) {
          const coerced = valueChanged(parsed, checked.value);
          const report: StructuredOutputReport = {
            outcome: "success",
            layer: promptLayer(attempt + 1, repaired, coerced),
            native: nativeOutcome,
            attempts: native.attempts + attempt + 1,
            promptAttempts: attempt + 1,
            repairs,
            coerced,
            budgetEscalated,
            fieldErrors: [],
          };
          return { data: checked.value, raw, attempts: attempt + 1, repaired, nativeMode: false, report, usage: { ...usageAcc, ...costField(costAcc) } };
        }
        lastError = checked.message;
        lastFieldErrors = checked.fieldErrors;
        failureKind = "schema-mismatch";
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
        lastFieldErrors = [];
        failureKind = "invalid-json";
      }
      if (attempt === maxRetries) {
        return yield* Effect.fail(
          failWith(attempt + 1, failureKind, `Structured output failed after ${attempt + 1} attempts. Last error: ${lastError}`),
        );
      }
      // Layer 4: Continue to retry loop
    }

    // Unreachable but TypeScript needs it
    return yield* Effect.fail(new Error("Structured output exhausted all retries"));
  });

/** Human-readable field path for a contract issue: `object`, `object.a`, `object.items[0].id`. */
function objectPathLabel(path: ReadonlyArray<PropertyKey>): string {
  return path.reduce<string>(
    (acc, seg) => (typeof seg === "number" ? `${acc}[${seg}]` : `${acc}.${String(seg)}`),
    "object",
  );
}

// ── Prompt builders ──

/**
 * Compute a JSON Schema string for the given config and Effect schema.
 *
 * Preference order:
 * 1. `config.contract.toJsonSchema()` — returns a pre-built Record (may be
 *    richer for Standard Schema vendors that implement the extension).
 * 2. `JSONSchema.make(effectSchema)` from the `effect` package — works for
 *    all Effect Schema shapes (Struct, Union, etc.).
 * 3. `undefined` — both sources failed; callers degrade gracefully (no crash).
 */
function computeJsonSchemaString<T>(
  config: StructuredOutputConfig<T>,
  effectSchema: Schema.Schema<T>,
): string | undefined {
  // Prefer contract path first
  if (config.contract) {
    const js = config.contract.toJsonSchema();
    if (js !== undefined) {
      try {
        return JSON.stringify(js, null, 2);
      } catch {
        // fall through to Effect JSONSchema
      }
    }
  }
  // Fall back to Effect JSONSchema.make
  try {
    const js = JSONSchema.make(effectSchema);
    return JSON.stringify(js, null, 2);
  } catch {
    return undefined;
  }
}

/**
 * Build the initial structured-output prompt.
 *
 * When `jsonSchemaString` is provided the schema is embedded verbatim so the
 * model can see the exact field names and types it must produce.
 */
export function buildStructuredPrompt<T>(
  config: StructuredOutputConfig<T>,
  jsonSchemaString: string | undefined,
): string {
  const parts: string[] = [config.prompt];

  if (config.examples && config.examples.length > 0) {
    parts.push("\nExample output:");
    for (const ex of config.examples) {
      parts.push(JSON.stringify(ex, null, 2));
    }
  }

  if (jsonSchemaString !== undefined) {
    parts.push(
      isArraySchemaString(jsonSchemaString)
        ? "\nRespond with ONLY a JSON array that exactly matches this JSON Schema." +
          " Do NOT wrap it in an object or add extra keys:\n"
        : "\nRespond with ONLY a JSON object that exactly matches this JSON Schema." +
          " Use these exact top-level keys; do NOT nest, wrap, or add extra keys:\n",
    );
    parts.push(jsonSchemaString);
    parts.push("\nNo markdown fences, no explanation, no <think> tags.");
  } else {
    parts.push("\nRespond with ONLY a JSON value (object or array) matching the request. No markdown fences, no explanation.");
  }

  return parts.join("\n");
}

/** True when the rendered JSON Schema describes a top-level array. */
function isArraySchemaString(jsonSchemaString: string): boolean {
  try {
    return (JSON.parse(jsonSchemaString) as { type?: unknown }).type === "array";
  } catch {
    return false;
  }
}

/**
 * Build the retry prompt shown after a validation failure.
 *
 * Includes the prior error message and (when available) the target JSON Schema
 * so the model can self-correct with full type information.
 */
export function buildRetryPrompt<T>(
  config: StructuredOutputConfig<T>,
  error: string,
  jsonSchemaString: string | undefined,
): string {
  if (jsonSchemaString !== undefined) {
    const shape = isArraySchemaString(jsonSchemaString) ? "JSON array" : "JSON object";
    const constraint = isArraySchemaString(jsonSchemaString)
      ? "(do NOT wrap it in an object or add extra keys)"
      : "(exact top-level keys, no nesting/wrapping)";
    return `Your previous response did not match the required JSON Schema. Error: ${error}

The response MUST be a ${shape} matching exactly this schema ${constraint}:

${jsonSchemaString}

Original request: ${config.prompt}

Respond with ONLY the valid ${shape}. No markdown, no explanation.`;
  }

  return `Your previous response was not valid JSON. Error: ${error}

Original request: ${config.prompt}

Please respond with ONLY a valid JSON object. No markdown, no explanation.`;
}
