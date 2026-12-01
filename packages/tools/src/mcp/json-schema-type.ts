// JSON Schema node helpers shared by the MCP inputSchema converter
// (input-schema-parameters.ts), its wire bounding (input-schema-bounds.ts) and
// the input validator.

import type { ToolParameter } from "../types.js";

/** The `ToolParameter` type set a JSON Schema node folds onto. */
export type JsonSchemaType = ToolParameter["type"];

/** A plain JSON object (not an array, not null). */
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Folds a JSON Schema `type` keyword onto `ToolParameter`'s type set.
 * `"integer"` is `"number"` (found live 2026-09-17: Google Home MCP uses
 * `"integer"`, and every such tool failed to register before this mapping).
 */
const foldType = (type: unknown): JsonSchemaType | undefined => {
  switch (type) {
    case "integer":
      return "number";
    case "string":
    case "number":
    case "boolean":
    case "object":
    case "array":
      return type;
    default:
      return undefined;
  }
};

/**
 * The single JSON type a schema node accepts, ignoring `"null"`, or
 * `undefined` when it accepts several (a `type` array, `anyOf`/`oneOf` over
 * different types) or declares none. A node with no `type` but with
 * `properties` is an object, with `items` an array, with a string `enum` a
 * string.
 */
export const jsonSchemaSingleType = (node: unknown): JsonSchemaType | undefined => {
  if (!isRecord(node)) return undefined;
  const { type } = node;
  if (typeof type === "string") return foldType(type);
  if (Array.isArray(type)) {
    const nonNull = type.filter((t) => t !== "null");
    return nonNull.length === 1 ? foldType(nonNull[0]) : undefined;
  }
  const branches = Array.isArray(node.anyOf) ? node.anyOf : Array.isArray(node.oneOf) ? node.oneOf : undefined;
  if (branches) {
    const types = new Set(
      branches.filter((b) => !(isRecord(b) && b.type === "null")).map((b) => jsonSchemaSingleType(b)),
    );
    const [only] = [...types];
    return types.size === 1 ? only : undefined;
  }
  if (isRecord(node.properties)) return "object";
  if (node.items !== undefined) return "array";
  if (Array.isArray(node.enum) && node.enum.every((e) => typeof e === "string")) return "string";
  return undefined;
};
