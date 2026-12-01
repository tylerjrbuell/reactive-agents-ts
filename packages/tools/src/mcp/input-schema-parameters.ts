// The one MCP `inputSchema` -> `ToolParameter[]` converter. Every MCP tool
// registration goes through `mcpInputSchemaToParameters`; Cortex's cached-tool
// catalog calls the same export instead of flattening a second copy.
//
// Each parameter keeps the server's JSON Schema verbatim in `jsonSchema` (the
// wire projection sends it as is), plus the typed fields the input validator
// and example-call builder read (`type`, `items`, `enum`, `default`). Before
// this, only name/type/description/required were copied, so an array's items
// fell back to `{ type: "string" }` on the wire: a model asked for
// `pages: [{ ... }]` (Notion notion-create-pages) was told `pages: string[]`.

import type { ToolParameter } from "../types.js";

type JsonSchemaType = ToolParameter["type"];
type ItemsSchema = NonNullable<ToolParameter["items"]>;

const isRecord = (v: unknown): v is Record<string, unknown> =>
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

const stringArray = (v: unknown): readonly string[] | undefined =>
  Array.isArray(v) && v.every((e): e is string => typeof e === "string") ? v : undefined;

/** Typed `items` for the validator; `undefined` when the item schema has no single type. */
const typedItems = (items: unknown): ItemsSchema | undefined => {
  const type = jsonSchemaSingleType(items);
  if (type === undefined || !isRecord(items)) return undefined;
  const required = stringArray(items.required);
  return {
    type,
    ...(isRecord(items.properties) ? { properties: items.properties } : {}),
    ...(required ? { required } : {}),
    ...(typeof items.additionalProperties === "boolean"
      ? { additionalProperties: items.additionalProperties }
      : {}),
  };
};

/** One property of an MCP `inputSchema` as a `ToolParameter`. */
const toParameter = (name: string, prop: unknown, required: boolean): ToolParameter => {
  const node = isRecord(prop) ? prop : {};
  const type = jsonSchemaSingleType(node);
  const items = type === "array" ? typedItems(node.items) : undefined;
  const enumValues = stringArray(node.enum);
  return {
    name,
    // A multi-type parameter has no `ToolParameter` type; "string" is the
    // placeholder, and the validator skips its type check (see `jsonSchema`).
    type: type ?? "string",
    description: typeof node.description === "string" ? node.description : "",
    required,
    ...(node.default !== undefined ? { default: node.default } : {}),
    ...(items ? { items } : {}),
    ...(enumValues ? { enum: enumValues } : {}),
    jsonSchema: node,
  };
};

/**
 * Converts an MCP tool's `inputSchema` (a JSON Schema object) to the
 * `ToolParameter[]` a `ToolDefinition` carries. Pure; the one converter for
 * MCP tool parameters.
 *
 * Each parameter keeps its JSON Schema verbatim in `jsonSchema`: array
 * `items` with nested object `properties`/`required`, `enum`, nested object
 * shapes, `anyOf`/`oneOf`, `additionalProperties` and `default` all reach
 * the model as the server declared them. The typed fields are derived from
 * it: `type` (`"integer"` folds to `"number"`; a multi-type parameter gets
 * `"string"` as a placeholder), `items` when the item schema has one type,
 * string `enum`, `default`. Properties that are not objects become
 * untyped string parameters rather than failing registration.
 *
 * @param inputSchema - The tool's `inputSchema`, as listed by the MCP server.
 * @returns One parameter per entry in `inputSchema.properties`, in order;
 *   `[]` when the schema has none.
 *
 * @example
 * ```typescript
 * mcpInputSchemaToParameters({
 *   type: "object",
 *   properties: { pages: { type: "array", items: { type: "object", properties: { content: { type: "string" } } } } },
 *   required: ["pages"],
 * });
 * // [{ name: "pages", type: "array", required: true, items: { type: "object", properties: {...} }, jsonSchema: {...}, ... }]
 * ```
 */
export const mcpInputSchemaToParameters = (
  inputSchema: Readonly<Record<string, unknown>> | undefined,
): ToolParameter[] => {
  if (!inputSchema || !isRecord(inputSchema.properties)) return [];
  const required = stringArray(inputSchema.required) ?? [];
  return Object.entries(inputSchema.properties).map(([name, prop]) =>
    toParameter(name, prop, required.includes(name)),
  );
};
