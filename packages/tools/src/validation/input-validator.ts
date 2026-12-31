import { Effect } from "effect";

import type { ToolDefinition, ToolParameter } from "../types.js";
import { ToolValidationError } from "../errors.js";
import { healEnumArg } from "../skills/arg-healing.js";
import { healRecallArgs } from "../skills/recall.js";
import { jsonArrayArgMessage, readJsonArrayArg } from "../healing/json-array-arg.js";
import { jsonSchemaSingleType } from "../mcp/json-schema-type.js";
import { didYouMeanHint } from "./param-suggestion.js";

/** Compact 1-line typed schema shape for a parameter (used on validation errors). */
export const formatArgSchemaHint = (param: ToolParameter): string => {
  const renderObjectProps = (
    props: Readonly<Record<string, unknown>> | undefined,
  ): string => {
    if (!props) return "{...}";
    const entries = Object.entries(props);
    if (entries.length === 0) return "{...}";
    const shown = entries.slice(0, 6).map(([k, v]) => {
      const t = typeof v === "object" && v !== null && "type" in v && typeof (v as { type?: unknown }).type === "string"
        ? (v as { type: string }).type
        : "unknown";
      return `${k}: ${t}`;
    });
    if (entries.length > 6) shown.push("...");
    return `{${shown.join(", ")}}`;
  };
  if (param.type === "object") {
    const schemaProps =
      param.jsonSchema && typeof param.jsonSchema.properties === "object" && param.jsonSchema.properties !== null
        ? (param.jsonSchema.properties as Readonly<Record<string, unknown>>)
        : undefined;
    return renderObjectProps(schemaProps);
  }
  if (param.type === "array") {
    if (param.items?.type === "object") {
      return `[${renderObjectProps(param.items.properties)}]`;
    }
    return param.items?.type ? `${param.items.type}[]` : "array";
  }
  return param.enum && param.enum.length > 0 ? param.enum.join(" | ") : param.type;
};

/** Placeholder value for a parameter in an example call, by declared type. */
const exampleValue = (param: ToolParameter): unknown => {
  if (param.enum && param.enum.length > 0) return param.enum[0];
  if (param.default !== undefined) return param.default;
  if (param.type === "string") {
    // A description that carries a literal example ("Examples: 'ls -la'") is the
    // best sample value; otherwise show the parameter name as a placeholder.
    const quoted = /Examples?:\s*'([^']+)'/.exec(param.description);
    return quoted?.[1] ?? `<${param.name}>`;
  }
  if (param.type === "number") return 1;
  if (param.type === "boolean") return true;
  if (param.type === "array") return exampleArray(param);
  return {};
};

/**
 * Sample array for an example call. A literal JSON array in the description
 * ("e.g. [\"BTC\", \"ETH\"]") is the best sample; otherwise one placeholder
 * element of the declared item type. Never `[]`: an empty array teaches nothing.
 */
const exampleArray = (param: ToolParameter): unknown[] => {
  const literal = /e\.g\.\s*(\[[^\]]*\])/.exec(param.description);
  if (literal?.[1] !== undefined) {
    try {
      const parsed: unknown = JSON.parse(literal[1]);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed.slice(0, 2);
    } catch {
      // not valid JSON: fall through to the placeholder
    }
  }
  return param.items?.type === "string" ? [`<${param.name}>`] : [];
};

/**
 * Compact JSON-object shape of a tool's required parameters, e.g.
 * `{"command":"<string>"}`. Shown when a caller sends empty arguments `{}` so
 * the exact required JSON keys and types are unmistakable.
 */
const requiredJsonShape = (params: ReadonlyArray<ToolParameter>): string => {
  const shape: Record<string, string> = {};
  for (const p of params) {
    shape[p.name] = `<${formatArgSchemaHint(p)}>`;
  }
  return JSON.stringify(shape);
};

/**
 * One-line valid example call built from a tool's REQUIRED parameters, e.g.
 * `shell-execute({"command":"git log --oneline -5"})`. Appended to the
 * missing-parameter error so a model that sent `{}` sees the exact shape.
 */
export const exampleCall = (definition: ToolDefinition): string => {
  const args: Record<string, unknown> = {};
  for (const p of definition.parameters) {
    if (p.required) args[p.name] = exampleValue(p);
  }
  return `${definition.name}(${JSON.stringify(args)})`;
};

/**
 * Normalizes a tool call's raw `arguments` to an object at the execute
 * boundary. Missing or null arguments mean a zero-argument call and become
 * `{}` (a model calling `list_websites()` is legitimate). A non-object
 * (array, string, number, boolean) fails with a typed validation error that
 * names the tool and shows the expected object shape.
 */
export const normalizeToolArguments = (
  definition: ToolDefinition,
  raw: unknown,
): Effect.Effect<Record<string, unknown>, ToolValidationError> => {
  if (raw === undefined || raw === null) return Effect.succeed({});
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return Effect.succeed(raw as Record<string, unknown>);
  }
  const received = Array.isArray(raw) ? "array" : typeof raw;
  return Effect.fail(
    new ToolValidationError({
      message: `Tool "${definition.name}" expects its arguments as a JSON object keyed by parameter name, got ${received}. Valid call: ${exampleCall(definition)}`,
      toolName: definition.name,
      parameter: "arguments",
      expected: "object",
      received,
    }),
  );
};

/**
 * Validates and coerces a tool call's arguments against its definition.
 * Raw arguments go through {@link normalizeToolArguments} first, so missing
 * or null arguments validate as `{}`.
 */
export const validateToolInput = (
  definition: ToolDefinition,
  rawArgs: unknown,
): Effect.Effect<Record<string, unknown>, ToolValidationError> =>
  Effect.gen(function* () {
    const normalizedArgs = yield* normalizeToolArguments(definition, rawArgs);
    const args = definition.name === "recall" ? healRecallArgs(normalizedArgs) : normalizedArgs;
    const validated: Record<string, unknown> = {};

    // Pre-check: detect unknown parameters BEFORE the per-param loop.
    // When a model passes wrong param names (e.g. "queries" instead of "query"),
    // the per-param loop would emit a generic "Missing required parameter" and stop.
    // Checking here lets us emit a much more helpful error with the correct signature.
    const knownNamesPre = new Set(definition.parameters.map((p) => p.name));
    const unknownKeysPre = Object.keys(args).filter((k) => !knownNamesPre.has(k));
    // A required param with a `default` is NOT missing — the default will be applied
    // in the per-param loop below. Excluding here keeps the "unknown + missing" error
    // consistent with the per-param behavior.
    const missingRequiredPre = definition.parameters.filter(
      (p) =>
        p.required &&
        p.default === undefined &&
        (args[p.name] === undefined || args[p.name] === null),
    );
    const validSig = definition.parameters
      .map((p) => `${p.name}: ${p.type}${p.required ? "" : "?"}`)
      .join(", ");
    const unknown = unknownKeysPre.join(", ");
    // Near-miss names (`id` for `page_id`): deterministic, no model call.
    const didYouMean = didYouMeanHint(unknownKeysPre, definition.parameters, args);
    // Every argument unknown, no required one missing (that case is the
    // missing-parameter error below): dropping them would run the tool
    // as a bare call the model never made (Cortex trace 01M8QXTKE96Z6MA4YKZFJ6X9SD:
    // `recall({"_tool_result_6": "full: true"})` listed the index, and the model
    // repeated it). A tool with no parameters still ignores a stray argument.
    const knownProvided = definition.parameters.some((p) => args[p.name] !== undefined && args[p.name] !== null);
    if (unknownKeysPre.length > 0 && !knownProvided && missingRequiredPre.length === 0 && definition.parameters.length > 0) {
      return yield* Effect.fail(
        new ToolValidationError({
          message:
            `No argument matches a parameter of "${definition.name}". Unknown parameter(s) passed: ${unknown}. ` +
            `Valid call: ${definition.name}(${validSig}).${didYouMean} Pass each value under its parameter name, ` +
            `one argument per parameter.`,
          toolName: definition.name,
          parameter: unknownKeysPre[0]!,
          expected: validSig,
          received: unknown,
        }),
      );
    }
    if (unknownKeysPre.length > 0 && missingRequiredPre.length > 0) {
      return yield* Effect.fail(
        new ToolValidationError({
          message: `Missing required parameter "${missingRequiredPre[0].name}". Unknown parameter(s) passed: ${unknown}. Valid call: ${definition.name}(${validSig}).${didYouMean} To call multiple times in parallel, use one call per item in the same response.`,
          toolName: definition.name,
          parameter: missingRequiredPre[0].name,
          expected: missingRequiredPre[0].type,
          received: "undefined",
        }),
      );
    }

    // Empty-object `{}` call on a tool with required parameters: explicitly
    // report the empty arguments, every missing required parameter name/type,
    // the exact required JSON object shape, and a valid example call.
    if (Object.keys(args).length === 0 && missingRequiredPre.length > 0) {
      const firstMissing = missingRequiredPre[0]!;
      const requiredList = missingRequiredPre
        .map((p) => `${p.name}: ${formatArgSchemaHint(p)}`)
        .join(", ");
      return yield* Effect.fail(
        new ToolValidationError({
          message:
            `Empty arguments {} passed to "${definition.name}". ` +
            `Missing required parameter "${firstMissing.name}" (${requiredList}). ` +
            `Required JSON shape: ${requiredJsonShape(missingRequiredPre)}. ` +
            `Valid call: ${exampleCall(definition)}`,
          toolName: definition.name,
          parameter: firstMissing.name,
          expected: firstMissing.type,
          received: "undefined",
        }),
      );
    }

    for (const param of definition.parameters) {
      let value = args[param.name];

      // Treat null the same as undefined — many LLMs (especially smaller models)
      // emit "param": null for fields they intended to omit.
      if (value === undefined || value === null) {
        // Defaults win over "required": if a default is defined, apply it and
        // continue. A `required` param that also carries a default is effectively
        // "has a value" — the caller chose to provide one if the model didn't.
        if (param.default !== undefined) {
          validated[param.name] = param.default;
          continue;
        }

        if (param.required) {
          return yield* Effect.fail(
            new ToolValidationError({
              message: `Missing required parameter "${param.name}". Valid call: ${exampleCall(definition)}`,
              toolName: definition.name,
              parameter: param.name,
              expected: param.type,
              received: "undefined",
            }),
          );
        }

        continue;
      }

      // Coerce string → array. A JSON-encoded array ("[{...}]") is read by the
      // package's one JSON-array reader (`healing/json-array-arg.ts`):
      // comma-splitting it broke an array of objects into string fragments
      // (qwen3.5 `pages` for notion-create-pages, small-model regression
      // report class C3b). One that does not parse, or repairs only by closing
      // a truncated container, fails here with the parse position and reason,
      // so the model can fix its JSON. A plain list ("a,b") is still
      // comma-split. The parsed array then meets the type and item checks below.
      if (param.type === "array" && typeof value === "string") {
        const trimmedArr = value.trim();
        // Detect double-stringified JSON array (e.g. "\"[{...}]\"") from small models
        // so it never silently comma-splits into string fragments.
        if (trimmedArr.startsWith('"') && trimmedArr.endsWith('"')) {
          try {
            const unwrapped: unknown = JSON.parse(trimmedArr);
            if (typeof unwrapped === "string" && unwrapped.trim().startsWith("[")) {
              return yield* Effect.fail(
                new ToolValidationError({
                  message: `Parameter "${param.name}" expected JSON array (${formatArgSchemaHint(param)}), got double-stringified JSON string — pass a raw JSON array, not a quoted string.`,
                  toolName: definition.name,
                  parameter: param.name,
                  expected: param.type,
                  received: "double-stringified JSON string",
                }),
              );
            }
          } catch {
            // Fall through to normal handling
          }
        }
        if (trimmedArr.startsWith("[")) {
          const read = readJsonArrayArg(value, param.items?.type);
          if (!read.ok) {
            return yield* Effect.fail(
              new ToolValidationError({
                message: `${jsonArrayArgMessage(param.name, value, read)} Expected shape: ${formatArgSchemaHint(param)}.`,
                toolName: definition.name,
                parameter: param.name,
                expected: param.type,
                received: `unparseable JSON string (at char ${read.at}: ${read.reason})`,
              }),
            );
          }
          value = read.value;
        } else if (param.items?.type === "object") {
          return yield* Effect.fail(
            new ToolValidationError({
              message: `Parameter "${param.name}" expected JSON array (${formatArgSchemaHint(param)}), got string — pass a raw JSON array of objects, not a quoted string.`,
              toolName: definition.name,
              parameter: param.name,
              expected: "object[]",
              received: "string",
            }),
          );
        } else {
          validated[param.name] = value.split(",").map((s) => s.trim()).filter(Boolean);
          continue;
        }
      }

      // Coerce stringified boolean: small models (qwen3.5, cogito) emit
      // `"full": "true"` instead of `"full": true`. Only accept canonical forms.
      if (param.type === "boolean" && typeof value === "string") {
        const lowered = value.trim().toLowerCase();
        if (lowered === "true" || lowered === "false") {
          validated[param.name] = lowered === "true";
          continue;
        }
      }

      // Coerce stringified number: same models often emit `"limit": "5"`.
      // Only accept clean numeric literals so non-numeric strings still fail
      // the type check below (preserves typo-detection behavior).
      if (param.type === "number" && typeof value === "string") {
        const trimmed = value.trim();
        if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
          validated[param.name] = Number(trimmed);
          continue;
        }
      }

      // Type check. A multi-type JSON Schema (`anyOf` over types, a `type`
      // array) has no single declared type to check against.
      const actualType = Array.isArray(value) ? "array" : typeof value;
      const multiType = param.jsonSchema !== undefined && jsonSchemaSingleType(param.jsonSchema) === undefined;
      if (
        !multiType &&
        actualType !== param.type &&
        !(param.type === "object" && actualType === "object")
      ) {
        const isJsonEncodedObject =
          param.type === "object" &&
          typeof value === "string" &&
          (value.trim().startsWith("{") || value.trim().startsWith('"'));
        const shapeSuffix =
          param.type === "object" || param.type === "array"
            ? `${isJsonEncodedObject ? " (pass a raw JSON object, not a JSON-encoded string)" : ""}. Expected shape: ${formatArgSchemaHint(param)}.`
            : "";
        return yield* Effect.fail(
          new ToolValidationError({
            message: `Parameter "${param.name}" expected ${param.type}, got ${actualType}${shapeSuffix}`,
            toolName: definition.name,
            parameter: param.name,
            expected: param.type,
            received: actualType,
          }),
        );
      }

      // Object items: an element that is not an object (`pages: ["title"]`
      // where each page is `{ properties, content }`) fails here with the item
      // index, before the call reaches the tool. Primitive item types are left
      // to each tool's own healing.
      if (param.type === "array" && param.items?.type === "object" && Array.isArray(value)) {
        const bad = value.findIndex((e) => typeof e !== "object" || e === null || Array.isArray(e));
        if (bad >= 0) {
          const got = Array.isArray(value[bad]) ? "array" : value[bad] === null ? "null" : typeof value[bad];
          const keys = Object.keys(param.items.properties ?? {}).join(", ");
          return yield* Effect.fail(
            new ToolValidationError({
              message: `Parameter "${param.name}" expects an array of objects${keys ? ` with keys {${keys}}` : ""}; item ${bad} is ${got}.`,
              toolName: definition.name,
              parameter: param.name,
              expected: "object[]",
              received: `${got} at index ${bad}`,
            }),
          );
        }
      }

      // Enum check. A case/whitespace variant, or a word in the parameter's
      // closed `aliases` table, is rewritten to its canonical value first, so
      // declaring a value set as `enum` never costs a near-miss call that a
      // tool's own healing used to accept. Anything else still fails.
      if (param.enum && typeof value === "string" && !param.enum.includes(value)) {
        const healed = healEnumArg(value, param.enum, param.aliases);
        if (param.enum.includes(healed.value)) {
          validated[param.name] = healed.value;
          continue;
        }
      }
      if (
        param.enum &&
        typeof value === "string" &&
        !param.enum.includes(value)
      ) {
        return yield* Effect.fail(
          new ToolValidationError({
            message: `Parameter "${param.name}" must be one of: ${param.enum.join(", ")}`,
            toolName: definition.name,
            parameter: param.name,
            expected: param.enum.join(" | "),
            received: String(value),
          }),
        );
      }

      validated[param.name] = value;
    }

    return validated;
  });
