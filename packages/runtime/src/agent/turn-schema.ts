/**
 * Per-turn structured output for `runStream(task, { outputSchema })`.
 *
 * One turn (for example one chat message) can ask for a typed answer without
 * changing the agent: the turn's input is steered to answer as JSON (same
 * steering `.withOutputSchema()` uses), and when the run completes the answer
 * goes through the fast structured-output path (parse-first, then the
 * extraction pipeline in `degrade` mode). The result rides the terminal
 * `StreamCompleted` as `object` / `objectError` / `objectReport`, so
 * `AgentStream.collect()` gives the same fields `run()` does.
 *
 * `runStream()` never throws: a schema the runtime cannot validate ends the
 * stream with one `StreamError` before anything runs.
 */
import type { ManagedRuntime } from "effect";
import {
  buildEvidenceCorpusFromSteps,
  groundFields,
  groundedExtract,
  type ReasoningStep,
  type SchemaContract,
} from "@reactive-agents/reasoning";
import type { AgentStreamEvent } from "../stream-types.js";
import type { OutputSchemaOptions } from "../builder/types.js";
import { toOutputSchemaContract, type AnyOutputSchema } from "../engine/finalize/json-schema-contract.js";
import { deriveObjectFromAnswer, parseJsonLoose, providedValueViolation } from "../engine/finalize/extract-object.js";
import { withObjectFailure } from "../engine/finalize/derive-outcome.js";
import { buildSchemaSteering } from "./schema-steering.js";
import { appendTaskText, type TaskInput } from "./task-input.js";

/** Options-bag mixin: a structured-output schema for one `runStream()` turn. */
export interface OutputSchemaRunOption {
  /**
   * Schema for this turn only: an Effect Schema, a Standard Schema, or a JSON
   * Schema object (same forms as `.withOutputSchema()`). The turn is steered
   * to answer as JSON, and `StreamCompleted` carries `object` (schema-valid
   * value), or `objectError`, plus `objectReport` whenever the extraction
   * pipeline ran. Lenient by default (`onParseFail: "degrade"`); pass
   * `outputSchemaOptions` to select `"grounded"` mode, `"throw"` (emits
   * `StreamError` on parse failure), or `abstainBelow`. The agent's own
   * `.withOutputSchema()` is not used by `runStream()`.
   */
  readonly outputSchema?: AnyOutputSchema;
  /** Behavioural options for `outputSchema` (`mode`, `onParseFail`, `abstainBelow`). */
  readonly outputSchemaOptions?: OutputSchemaOptions;
}

/** Required top-level keys of a JSON Schema object (empty for non-objects). */
function requiredKeysOf(jsonSchema: Record<string, unknown> | undefined): ReadonlySet<string> {
  const req = jsonSchema?.["required"];
  if (!Array.isArray(req)) return new Set();
  return new Set(req.filter((k): k is string => typeof k === "string"));
}

/** Omit optional fields whose grounding confidence falls below `abstainBelow`. */
function applyAbstainBelow(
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

/**
 * Run one streamed turn with an optional per-turn schema.
 *
 * @param schema - The turn's `outputSchema`, or `undefined` for a plain turn.
 * @param input - The turn's input before steering.
 * @param runtime - The agent's runtime (provides `LLMService` for extraction).
 * @param start - Starts the run with the (possibly steered) input.
 * @param schemaOptions - Optional `outputSchemaOptions` (`mode`, `onParseFail`, `abstainBelow`).
 * @returns The run's events; `StreamCompleted` carries the object fields when a schema was given (or `StreamError` on parse failure when `onParseFail === "throw"`).
 */
export async function* runTurnWithSchema(
  schema: AnyOutputSchema | undefined,
  input: TaskInput,
  runtime: ManagedRuntime.ManagedRuntime<unknown, never>,
  start: (input: TaskInput) => AsyncGenerator<AgentStreamEvent>,
  schemaOptions?: OutputSchemaOptions,
): AsyncGenerator<AgentStreamEvent> {
  if (schema === undefined) {
    yield* start(input);
    return;
  }
  let contract: SchemaContract<unknown>;
  try {
    contract = toOutputSchemaContract(schema);
  } catch (e) {
    yield { _tag: "StreamError", cause: String((e as { message?: unknown }).message ?? e) };
    return;
  }
  const mode = schemaOptions?.mode ?? "auto";
  const onParseFail = schemaOptions?.onParseFail ?? "degrade";
  const abstainBelow = schemaOptions?.abstainBelow;
  const needsGrounding = mode === "grounded" || abstainBelow !== undefined;

  for await (const event of start(appendTaskText(input, buildSchemaSteering(contract)))) {
    // A paused or failed run has no final answer to type.
    if (event._tag !== "StreamCompleted" || event.status !== undefined || event.success === false) {
      yield event;
      continue;
    }

    const steps = (event.metadata as { reasoningSteps?: readonly ReasoningStep[] }).reasoningSteps ?? [];
    const evidenceCorpus = needsGrounding ? buildEvidenceCorpusFromSteps(steps) : "";

    if (needsGrounding) {
      const parsedLoose = parseJsonLoose(event.output);
      const direct = parsedLoose !== null ? contract.validate(parsedLoose) : null;
      const js = contract.toJsonSchema();
      const isTopLevelObject = !js || js["type"] === "object";
      if (
        direct?.ok === true &&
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
        yield {
          ...event,
          object: filtered.object,
          provenance: grounded.provenance,
          confidence: grounded.confidence,
          ...(filtered.abstained !== undefined ? { abstained: filtered.abstained } : {}),
        };
        continue;
      }

      const violation = providedValueViolation(parsedLoose, direct);
      if (violation !== undefined) {
        yield onParseFail === "throw"
          ? { _tag: "StreamError", cause: violation, outcome: "failed" }
          : withObjectFailure({ ...event, objectError: violation });
        continue;
      }

      const derived = await runtime
        .runPromise(
          groundedExtract({
            contract,
            finalAnswer: event.output,
            evidenceCorpus,
            onParseFail,
            ...(abstainBelow !== undefined ? { abstainBelow } : {}),
          }),
        )
        .catch((e: unknown) => ({
          objectError: String((e as { message?: unknown }).message ?? e),
          object: undefined,
          provenance: undefined,
          confidence: undefined,
          abstained: undefined,
        }));
      if (derived.objectError !== undefined && onParseFail === "throw") {
        yield { _tag: "StreamError", cause: derived.objectError, outcome: "failed" };
        continue;
      }
      yield withObjectFailure({
        ...event,
        ...(derived.object !== undefined ? { object: derived.object } : {}),
        ...(derived.objectError !== undefined ? { objectError: derived.objectError } : {}),
        ...(derived.provenance !== undefined ? { provenance: derived.provenance } : {}),
        ...(derived.confidence !== undefined ? { confidence: derived.confidence } : {}),
        ...(derived.abstained !== undefined ? { abstained: derived.abstained } : {}),
      });
      continue;
    }

    // deriveObjectFromAnswer never fails; a defect (no LLM service) still must not throw out of runStream().
    const derived = await runtime
      .runPromise(deriveObjectFromAnswer({ contract, finalAnswer: event.output, ...(event.taskId ? { taskId: event.taskId } : {}) }))
      .catch((e: unknown) => ({ objectError: String((e as { message?: unknown }).message ?? e), object: undefined, objectReport: undefined }));
    if (derived.objectError !== undefined && onParseFail === "throw") {
      yield { _tag: "StreamError", cause: derived.objectError, outcome: "failed" };
      continue;
    }
    yield withObjectFailure({
      ...event,
      ...(derived.object !== undefined ? { object: derived.object } : {}),
      ...(derived.objectError !== undefined ? { objectError: derived.objectError } : {}),
      ...(derived.objectReport !== undefined ? { objectReport: derived.objectReport } : {}),
    });
  }
}
