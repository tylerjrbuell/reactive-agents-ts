// Bounded wire schemas for MCP tool parameters. Each parameter's JSON Schema is
// copied out of its tool's `inputSchema` on its own (input-schema-parameters.ts),
// so a `$ref` into the root `$defs`/`definitions` would point at nothing on
// the wire, and Gemini's `parameters` (an OpenAPI subset) has no `$defs` to
// carry them in. The references are inlined instead, under one rule that
// keeps the size near the server's own:
//
//   A definition, or a large `anyOf`/`oneOf` branch, is shown in full at its
//   first (shallowest) occurrence in a parameter. Every later occurrence is a
//   stand-in: its type plus a description naming where the full shape is.
//
// Unbounded inlining grew notion-query-data-sources from 26k to 103k chars
// (2026-12-01 measurement on 77 live Notion tools); a 32k-token local model
// cannot afford that. A tool still over MCP_TOOL_SCHEMA_BUDGET_CHARS after this
// is shallowed from its deepest level up (fitToolSchemaBudget).

import { isRecord, jsonSchemaSingleType } from "./json-schema-type.js";

type Schema = Record<string, unknown>;

/**
 * Wire-size budget for one MCP tool's parameter schemas, in JSON characters
 * (about 4k tokens). One tool may then take at most an eighth of a 32k-token
 * local context. Of 77 live Notion tools (measured 2026-12-01) only
 * notion-query-data-sources exceeds it: 27k after first-occurrence inlining
 * (26k as the server lists it, properties plus root `$defs`), cut to 8.4k.
 * The next largest, notion-query-meeting-notes at 13k, is untouched.
 */
export const MCP_TOOL_SCHEMA_BUDGET_CHARS = 16_000;

/** Branches shorter than this are cheap to repeat and stay inline. */
const MIN_REPEATED_BRANCH_CHARS = 200;

/** Keywords whose values are data, not schemas: nothing inside them is a reference. */
const DATA_KEYWORDS = new Set(["const", "default", "enum", "examples"]);

/** Keywords whose values are subschemas: a node with one of them has structure to shallow. */
const STRUCTURAL_KEYWORDS = [
  "properties",
  "items",
  "prefixItems",
  "additionalProperties",
  "patternProperties",
  "anyOf",
  "oneOf",
  "allOf",
  "not",
];

/** A node's position in a parameter: a JSON Pointer to match on, and a readable path to show the model. */
interface Place {
  readonly pointer: string;
  readonly label: string;
}

/**
 * First-occurrence claim: `undefined` means "show it in full here"; a `Place`
 * means it is shown in full there, so emit a stand-in.
 */
type Claim = (key: string, at: Place) => Place | undefined;

/** One rewrite of a node, before its children are walked. */
type Step = (node: Schema, place: Place, claim: Claim) => Schema;

const escapePointer = (key: string): string => key.replace(/~/g, "~0").replace(/\//g, "~1");

/** `node` with `f` applied to every subschema value, each with its place. Data keywords are left alone. */
const mapChildren = (node: Schema, place: Place, f: (value: unknown, at: Place) => unknown): Schema =>
  Object.fromEntries(
    Object.entries(node).map(([key, value]) => {
      if (DATA_KEYWORDS.has(key)) return [key, value];
      const pointer = `${place.pointer}/${escapePointer(key)}`;
      if (key === "properties" && isRecord(value)) {
        return [
          key,
          Object.fromEntries(
            Object.entries(value).map(([name, sub]) => [
              name,
              f(sub, { pointer: `${pointer}/${escapePointer(name)}`, label: `${place.label}.${name}` }),
            ]),
          ),
        ];
      }
      if (Array.isArray(value)) {
        return [key, value.map((e, i) => f(e, { pointer: `${pointer}/${i}`, label: `${place.label}.${key}[${i}]` }))];
      }
      if (isRecord(value)) {
        return [key, f(value, { pointer, label: key === "items" ? `${place.label}[]` : `${place.label}.${key}` })];
      }
      return [key, value];
    }),
  );

/**
 * Rewrites `start` with `step` so every claimed key is shown in full at its
 * first place in breadth-first order (the shallowest), and as a stand-in
 * everywhere else. Pass one walks breadth-first and records the first place
 * of each key; pass two rebuilds depth-first, expanding only at that place.
 * Both passes run the same `step`, so they see the same tree.
 */
const firstOccurrenceWalk = (start: Schema, place: Place, step: Step): Schema => {
  const firstAt = new Map<string, Place>();
  const queue: Array<{ readonly node: Schema; readonly place: Place }> = [{ node: start, place }];
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i]!;
    const stepped = step(current.node, current.place, (key, at) => {
      const seen = firstAt.get(key);
      if (seen !== undefined) return seen;
      firstAt.set(key, at);
      return undefined;
    });
    mapChildren(stepped, current.place, (value, at) => {
      if (isRecord(value)) queue.push({ node: value, place: at });
      return value;
    });
  }
  const build = (node: Schema, at: Place): Schema =>
    mapChildren(
      step(node, at, (key, here) => {
        const first = firstAt.get(key);
        return first !== undefined && first.pointer === here.pointer ? undefined : (first ?? here);
      }),
      at,
      (value, child) => (isRecord(value) ? build(value, child) : value),
    );
  return build(start, place);
};

/** A later occurrence of `shape`: its single type (when it has one) and where it is shown in full. */
const standIn = (shape: Schema, what: string, shownAt: Place, siblings: Schema): Schema => {
  const type = jsonSchemaSingleType(shape);
  const own = typeof siblings.description === "string" ? `${siblings.description} ` : "";
  return {
    ...(type !== undefined ? { type } : {}),
    ...siblings,
    description: `${own}Same shape as ${what}, shown in full at ${shownAt.label}.`,
  };
};

/** The node a local `$ref` (`"#"` or a JSON Pointer fragment) points at in `root`, or `undefined`. */
const resolvePointer = (root: Readonly<Schema>, ref: string): unknown => {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let node: unknown = root;
  for (const raw of ref.slice(2).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(node)) node = node[Number(key)];
    else if (isRecord(node)) node = node[key];
    else return undefined;
  }
  return node;
};

const definitionName = (ref: string): string =>
  ref === "#" ? "the tool input" : (ref.split("/").pop() ?? ref).replace(/~1/g, "/").replace(/~0/g, "~");

/**
 * Ref step: follow `node`'s `$ref` chain. The first occurrence of a definition
 * is merged in (keywords next to the `$ref`, such as `description`, win);
 * later ones, and a definition that reaches itself, become stand-ins. A
 * `$ref` that is not local or resolves to nothing is dropped.
 */
const unfoldRefs =
  (root: Readonly<Schema>): Step =>
  (node, place, claim) => {
    let current = node;
    const chain = new Set<string>();
    while (typeof current.$ref === "string") {
      const ref = current.$ref;
      const { $ref: _ref, ...siblings } = current;
      const target = resolvePointer(root, ref);
      if (!isRecord(target)) {
        current = siblings;
        continue;
      }
      const shownAt = chain.has(ref) ? place : claim(`ref:${ref}`, place);
      if (shownAt !== undefined) return standIn(target, definitionName(ref), shownAt, siblings);
      chain.add(ref);
      current = { ...target, ...siblings };
    }
    return current;
  };

/** Branch step: a large `anyOf`/`oneOf` branch seen before becomes a stand-in. */
const foldRepeatedBranches: Step = (node, place, claim) => {
  let out = node;
  for (const key of ["anyOf", "oneOf"]) {
    const branches = out[key];
    if (!Array.isArray(branches)) continue;
    out = {
      ...out,
      [key]: branches.map((branch, i) => {
        if (!isRecord(branch)) return branch;
        const text = JSON.stringify(branch);
        if (text.length < MIN_REPEATED_BRANCH_CHARS) return branch;
        const at: Place = { pointer: `${place.pointer}/${key}/${i}`, label: `${place.label}.${key}[${i}]` };
        const shownAt = claim(`branch:${text}`, at);
        return shownAt === undefined ? branch : standIn(branch, "the option", shownAt, {});
      }),
    };
  }
  return out;
};

/**
 * One MCP parameter's schema made self-contained and bounded: every `$ref`
 * into `root` resolved (first occurrence in full, later ones as stand-ins,
 * cycles cut, dangling refs dropped), then repeated large `anyOf`/`oneOf`
 * branches folded the same way. No `$ref` or `$defs` is left.
 *
 * @param name - The parameter name; stand-in descriptions give paths from it.
 * @param schema - The parameter's schema as listed in `root.properties`.
 * @param root - The tool's whole `inputSchema`, where `$ref`s resolve.
 */
export const resolveParameterSchema = (name: string, schema: Readonly<Schema>, root: Readonly<Schema>): Schema => {
  const place: Place = { pointer: "", label: name };
  return firstOccurrenceWalk(firstOccurrenceWalk(schema, place, unfoldRefs(root)), place, foldRepeatedBranches);
};

/** Has a non-empty subschema keyword. A shallowed `{ properties: {} }` / `{ items: {} }` is not composite. */
const isComposite = (node: Schema): boolean =>
  STRUCTURAL_KEYWORDS.some((k) => {
    const v = node[k];
    return (isRecord(v) && Object.keys(v).length > 0) || (Array.isArray(v) && v.length > 0);
  });

/** Deepest depth (root 0) of a node that has subschemas. */
const deepestComposite = (node: Schema, depth: number): number => {
  let deepest = isComposite(node) ? depth : -1;
  mapChildren(node, { pointer: "", label: "" }, (value) => {
    if (isRecord(value)) deepest = Math.max(deepest, deepestComposite(value, depth + 1));
    return value;
  });
  return deepest;
};

/** A node cut to its type, in the provider-valid form (objects keep `properties`, arrays `items`). */
const shallowed = (node: Schema): Schema => {
  const type = jsonSchemaSingleType(node);
  if (type === "object") return { type, properties: {} };
  if (type === "array") return { type, items: {} };
  return type !== undefined ? { type } : {};
};

const shallowAt = (node: Schema, depth: number, target: number): Schema =>
  depth === target && isComposite(node)
    ? shallowed(node)
    : mapChildren(node, { pointer: "", label: "" }, (value) =>
        isRecord(value) ? shallowAt(value, depth + 1, target) : value,
      );

const totalChars = (schemas: readonly Schema[]): number =>
  schemas.reduce((sum, s) => sum + JSON.stringify(s).length, 0);

/**
 * One tool's parameter schemas within `budget` JSON characters: while over
 * it, every node with subschemas at the deepest such level (across all of
 * the tool's parameters) is cut to its type, one level at a time. A
 * parameter's own root is never cut, so its type stays. Schemas already
 * within budget come back unchanged.
 *
 * @param schemas - The tool's parameter schemas, in parameter order.
 * @param budget - Maximum total JSON characters; see {@link MCP_TOOL_SCHEMA_BUDGET_CHARS}.
 */
export const fitToolSchemaBudget = (schemas: readonly Schema[], budget: number): Schema[] => {
  let out = [...schemas];
  let size = totalChars(out);
  while (size > budget) {
    const deepest = Math.max(...out.map((s) => deepestComposite(s, 0)));
    if (deepest < 1) break;
    const next = out.map((s) => shallowAt(s, 0, deepest));
    const nextSize = totalChars(next);
    if (nextSize >= size) break;
    out = next;
    size = nextSize;
  }
  return out;
};
