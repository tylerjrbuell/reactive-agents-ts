/**
 * Deterministic JSON Schema validator (0 LLM tokens). Supports the subset of
 * JSON Schema used by structured agent outputs and eval expectations:
 * `type`, `required`, `properties`, `additionalProperties`, `items`, `enum`,
 * `const`, `minimum`/`maximum`/`exclusiveMinimum`/`exclusiveMaximum`,
 * `minLength`/`maxLength`/`pattern`, and `minItems`/`maxItems`.
 *
 * Invalid schemas (e.g. uncompilable regex `pattern`) produce an `invalid`
 * field outcome so the overall verdict is `inconclusive`, never a guessed pass.
 */
import { Either } from "effect";
import type { GradeFieldResult, GradeResult, JsonTypeName } from "../types/structured-expectation.js";
import { deepEqual, isJsonType, isRecord, jsonTypeOf, show, toJsonPointer, typeLabel } from "./json.js";

const VALID_JSON_TYPES = new Set<JsonTypeName>(["string", "number", "integer", "boolean", "object", "array", "null"]);

const fieldResult = (
  path: string,
  outcome: GradeFieldResult["outcome"],
  reason: string,
  extra: { readonly expected?: unknown; readonly actual?: unknown } = {},
): GradeFieldResult => ({ path, check: "schema", outcome, reason, ...extra });

const compilePattern = (pattern: string): RegExp | undefined =>
  Either.getOrUndefined(Either.try(() => new RegExp(pattern)));

const matchesAnyType = (value: unknown, expected: unknown): { readonly ok: true; readonly types: readonly JsonTypeName[] } | { readonly ok: false; readonly reason: string } => {
  if (typeof expected === "string") {
    if (!VALID_JSON_TYPES.has(expected as JsonTypeName)) {
      return { ok: false, reason: `unknown JSON Schema type ${show(expected)}` };
    }
    return { ok: true, types: [expected as JsonTypeName] };
  }
  if (Array.isArray(expected) && expected.length > 0 && expected.every((t) => typeof t === "string" && VALID_JSON_TYPES.has(t as JsonTypeName))) {
    return { ok: true, types: expected as JsonTypeName[] };
  }
  return { ok: false, reason: `invalid JSON Schema type declaration ${show(expected)}` };
};

const validateNode = (
  schema: Record<string, unknown>,
  value: unknown,
  pathPrefix: ReadonlyArray<string | number>,
  out: GradeFieldResult[],
): void => {
  const path = toJsonPointer(pathPrefix);

  if (Object.hasOwn(schema, "const")) {
    if (!deepEqual(value, schema.const)) {
      out.push(fieldResult(path, "fail", `expected const ${show(schema.const)}, got ${show(value)}`, { expected: schema.const, actual: value }));
    }
  }

  if (Array.isArray(schema.enum)) {
    const hit = schema.enum.some((candidate) => deepEqual(value, candidate));
    if (!hit) {
      out.push(fieldResult(path, "fail", `expected one of ${show(schema.enum)}, got ${show(value)}`, { expected: schema.enum, actual: value }));
    }
  }

  if (Object.hasOwn(schema, "type")) {
    const parsedType = matchesAnyType(value, schema.type);
    if (!parsedType.ok) {
      out.push(fieldResult(path, "invalid", parsedType.reason));
      return;
    }
    const typeOk = parsedType.types.some((t) => isJsonType(value, t));
    if (!typeOk) {
      const label = parsedType.types.join(" | ");
      out.push(fieldResult(path, "fail", `expected ${label}, got ${jsonTypeOf(value) === "integer" ? "integer" : typeLabel(value)}`, { expected: schema.type, actual: value }));
      return;
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      out.push(fieldResult(path, "fail", `${value} is less than minimum ${schema.minimum}`, { expected: schema.minimum, actual: value }));
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      out.push(fieldResult(path, "fail", `${value} must be greater than ${schema.exclusiveMinimum}`, { expected: schema.exclusiveMinimum, actual: value }));
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      out.push(fieldResult(path, "fail", `${value} exceeds maximum ${schema.maximum}`, { expected: schema.maximum, actual: value }));
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      out.push(fieldResult(path, "fail", `${value} must be less than ${schema.exclusiveMaximum}`, { expected: schema.exclusiveMaximum, actual: value }));
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      out.push(fieldResult(path, "fail", `length ${value.length} is less than minLength ${schema.minLength}`, { expected: schema.minLength, actual: value.length }));
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      out.push(fieldResult(path, "fail", `length ${value.length} exceeds maxLength ${schema.maxLength}`, { expected: schema.maxLength, actual: value.length }));
    }
    if (typeof schema.pattern === "string") {
      const re = compilePattern(schema.pattern);
      if (re === undefined) {
        out.push(fieldResult(path, "invalid", `invalid JSON Schema regex pattern /${schema.pattern}/`));
      } else if (!re.test(value)) {
        out.push(fieldResult(path, "fail", `does not match pattern /${schema.pattern}/`, { expected: schema.pattern, actual: value }));
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      out.push(fieldResult(path, "fail", `length ${value.length} is less than minItems ${schema.minItems}`, { expected: schema.minItems, actual: value.length }));
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      out.push(fieldResult(path, "fail", `length ${value.length} exceeds maxItems ${schema.maxItems}`, { expected: schema.maxItems, actual: value.length }));
    }
    if (isRecord(schema.items)) {
      for (let i = 0; i < value.length; i += 1) {
        validateNode(schema.items, value[i], [...pathPrefix, i], out);
      }
    }
  }

  if (isRecord(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === "string" && !Object.hasOwn(value, reqKey)) {
          out.push(fieldResult(toJsonPointer([...pathPrefix, reqKey]), "fail", `missing required field "${reqKey}"`));
        }
      }
    }
    const properties = isRecord(schema.properties) ? schema.properties : undefined;
    if (properties !== undefined) {
      for (const [key, propSchema] of Object.entries(properties)) {
        if (Object.hasOwn(value, key) && isRecord(propSchema)) {
          validateNode(propSchema, value[key], [...pathPrefix, key], out);
        }
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (properties === undefined || !Object.hasOwn(properties, key)) {
          out.push(fieldResult(toJsonPointer([...pathPrefix, key]), "fail", `unexpected additional property "${key}"`, { actual: value[key] }));
        }
      }
    } else if (isRecord(schema.additionalProperties)) {
      for (const key of Object.keys(value)) {
        if (properties === undefined || !Object.hasOwn(properties, key)) {
          validateNode(schema.additionalProperties, value[key], [...pathPrefix, key], out);
        }
      }
    }
  }
};

/**
 * Run JSON Schema validation and return the raw `GradeFieldResult[]` entries
 * (one passing root result when valid, or one entry per failure / invalid schema rule).
 */
export const validateJsonSchemaFields = (
  schema: Readonly<Record<string, unknown>>,
  actual: unknown,
): GradeFieldResult[] => {
  const failures: GradeFieldResult[] = [];
  validateNode(schema, actual, [], failures);
  return failures.length === 0
    ? [fieldResult("", "pass", "matches the JSON schema")]
    : failures;
};

/**
 * Validate `actual` deterministically against a plain JSON Schema object
 * (0 LLM tokens). Returns one passing root result when valid, or one result
 * per failing / invalid check with RFC 6901 JSON Pointer paths.
 */
export const gradeJsonSchema = (
  schema: Readonly<Record<string, unknown>>,
  actual: unknown,
): GradeResult => {
  const fields = validateJsonSchemaFields(schema, actual);
  const passed = fields.filter((f) => f.outcome === "pass").length;
  const failed = fields.filter((f) => f.outcome === "fail").length;
  const invalid = fields.length - passed - failed;
  const decided = passed + failed;
  const verdict = invalid > 0 || decided === 0 ? "inconclusive" : failed > 0 ? "fail" : "pass";
  return { verdict, score: decided > 0 ? passed / decided : 0, passed, failed, invalid, fields };
};
