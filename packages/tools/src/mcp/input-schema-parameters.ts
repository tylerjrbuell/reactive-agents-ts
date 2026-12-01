// The one MCP `inputSchema` -> `ToolParameter[]` converter. Every MCP tool
// registration goes through `mcpInputSchemaToParameters`; Cortex's cached-tool
// catalog calls the same export instead of flattening a second copy.
//
// Each parameter keeps the server's JSON Schema in `jsonSchema` (the wire
// projection sends it as is), made self-contained and size-bounded by
// input-schema-bounds.ts, plus the typed fields the input validator and
// example-call builder read (`type`, `items`, `enum`, `default`). Before
// this, only name/type/description/required were copied, so an array's items
// fell back to `{ type: "string" }` on the wire: a model asked for
// `pages: [{ ... }]` (Notion notion-create-pages) was told `pages: string[]`.

import type { ToolParameter } from "../types.js";
import { isRecord, jsonSchemaSingleType } from "./json-schema-type.js";
import { fitToolSchemaBudget, MCP_TOOL_SCHEMA_BUDGET_CHARS, resolveParameterSchema } from "./input-schema-bounds.js";

type ItemsSchema = NonNullable<ToolParameter["items"]>;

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

/**
 * One property of an MCP `inputSchema` as a `ToolParameter`. Typed fields come
 * from `node` (refs resolved, before the size budget), so validation sees the
 * real shape; `wire` is the bounded schema sent to the model.
 */
const toParameter = (
  name: string,
  node: Readonly<Record<string, unknown>>,
  wire: Record<string, unknown>,
  required: boolean,
): ToolParameter => {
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
    jsonSchema: wire,
  };
};

/**
 * Converts an MCP tool's `inputSchema` (a JSON Schema object) to the
 * `ToolParameter[]` a `ToolDefinition` carries. Pure; the one converter for
 * MCP tool parameters.
 *
 * Each parameter keeps its JSON Schema in `jsonSchema`: array `items` with
 * nested object `properties`/`required`, `enum`, nested object shapes,
 * `anyOf`/`oneOf`, `additionalProperties` and `default` all reach the model
 * as the server declared them. The typed fields are derived from it: `type`
 * (`"integer"` folds to `"number"`; a multi-type parameter gets `"string"` as
 * a placeholder), `items` when the item schema has one type, string `enum`,
 * `default`. Properties that are not objects become untyped string
 * parameters rather than failing registration.
 *
 * Each parameter's schema travels without the root, so a `$ref` into the
 * root `$defs`/`definitions` is inlined: in full at its first occurrence in
 * the parameter, as a typed stand-in that says where the full shape is
 * everywhere else (repeated large `anyOf`/`oneOf` branches likewise). No
 * `$ref` or `$defs` reaches the wire. A tool still over
 * `MCP_TOOL_SCHEMA_BUDGET_CHARS` is then cut from its deepest level up.
 * See input-schema-bounds.ts.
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
  const entries = Object.entries(inputSchema.properties).map(([name, prop]) => ({
    name,
    node: isRecord(prop) ? resolveParameterSchema(name, prop, inputSchema) : {},
  }));
  const wire = fitToolSchemaBudget(
    entries.map((e) => e.node),
    MCP_TOOL_SCHEMA_BUDGET_CHARS,
  );
  return entries.map(({ name, node }, i) => toParameter(name, node, wire[i] ?? node, required.includes(name)));
};
