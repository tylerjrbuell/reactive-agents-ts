// Run: bun test packages/reasoning/tests/kernel/seam-path-addressed-recovery-hint.test.ts --timeout 20000
//
// Seam pin for attend/recovery-schema.ts: the recovery hint on a rejected
// tool call renders the subschema at the argument path the error names.
//
// Learning audit 2026-12-02, Cortex run 01M8T5D34AKW77R2Y8W7VXD6KJ: the wire
// schema said `pages[].properties` values are `string | number | array |
// null` (`additionalProperties`), but the hint stopped at depth 2, never
// rendered `additionalProperties` and showed `properties: object`. The server
// had named the path `pages.0.properties.Name`; the hint ignored it.
//
// RED-ON-CUT (verified, then restored): make `resolveSegments` in
// recovery-schema.ts return `[]` for any non-empty path and the three path
// pins (Notion-shaped, nested array, union, text path) fail; drop the
// `additionalProperties` branch of `resolveSegments` and the Notion pins fail;
// drop it in `renderSchemaNode` and the "past depth 2" pin fails.

import { describe, expect, it } from "bun:test";
import { Effect, Option } from "effect";
import { getRecoveryHint } from "../../src/kernel/capabilities/act/recovery-hint.js";
import { executeToolCall } from "../../src/kernel/capabilities/act/tool-execution.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import {
  formatKeyPlacement,
  formatToolParametersForRecovery,
  parseArgumentErrorPaths,
  parseUnrecognizedKeys,
  resolveErrorPaths,
} from "../../src/kernel/capabilities/attend/recovery-schema.js";
import type { ToolServiceInstance } from "../../src/kernel/state/kernel-state.js";

const CREATE = "notion/notion-create-pages";

/** The MCP server's zod error text, as recorded. */
const NAME_ERROR =
  "MCP tool notion-create-pages failed: Input validation error: Invalid arguments for tool notion-create-pages: " +
  "pages.0.properties.Name: Invalid input";

/**
 * Notion-shaped: `pages` is an array of objects whose `properties` is an open
 * map. MCP registration keeps each parameter's verbatim JSON Schema on
 * `jsonSchema`, built as a variable so this test does not depend on the field
 * at compile time.
 */
const pagesParam = {
  name: "pages",
  type: "array",
  required: true,
  jsonSchema: {
    type: "array",
    items: {
      type: "object",
      properties: {
        properties: {
          type: "object",
          additionalProperties: { anyOf: [{ type: "string" }, { type: "number" }, { type: "array", items: {} }, { type: "null" }] },
        },
        content: { type: "string" },
        icon: { type: "string" },
      },
      required: ["properties"],
    },
  },
};
const CREATE_SCHEMA: ToolSchema = {
  name: CREATE,
  description: "Create pages.",
  parameters: [pagesParam, { name: "parent", type: "object", required: false }],
};

describe("the recovery hint renders the subschema at the error's path", () => {
  it("Notion-shaped: pages.0.properties.Name renders the open-map value type", () => {
    const hint = getRecoveryHint(CREATE, NAME_ERROR, undefined, CREATE_SCHEMA);
    expect(hint).toContain("At pages.0.properties.Name the tool expects: string | number | array of any | null.");
    // The parameter list still follows, two levels deep.
    expect(hint).toContain(`${CREATE} parameters: pages (array of object {properties: object, required; content: string`);
  });

  it("a path above the open map renders the map's value type in full, past depth 2", () => {
    const msg = "Invalid arguments for tool notion-create-pages: pages.0: Invalid input: expected object, received string";
    expect(getRecoveryHint(CREATE, msg, undefined, CREATE_SCHEMA)).toContain(
      "At pages.0 the tool expects: object {properties: object {<key>: string | number | array of any | null}, required; content: string; icon: string}.",
    );
  });

  it("a nested array path renders the leaf (dotted and bracketed forms)", () => {
    const rows = {
      name: "rows",
      type: "array",
      required: true,
      jsonSchema: {
        type: "array",
        items: {
          type: "object",
          properties: {
            cells: { type: "array", items: { type: "object", properties: { value: { type: "number" } }, required: ["value"] } },
          },
        },
      },
    };
    const tool: ToolSchema = { name: "sheet-write", description: "", parameters: [rows] };
    for (const path of ["rows.1.cells.0.value", "rows[1].cells[0].value"]) {
      const msg = `Input validation error: Invalid arguments for tool sheet-write: ${path}: Expected number, received string`;
      const resolved = resolveErrorPaths(tool, msg);
      expect(resolved.map((r) => r.rendered)).toEqual(["number"]);
      expect(getRecoveryHint("sheet-write", msg, undefined, tool)).toContain("At rows.1.cells.0.value the tool expects: number.");
    }
  });

  it("a union path renders every branch that has the path", () => {
    const target = {
      name: "target",
      type: "object",
      required: true,
      jsonSchema: {
        anyOf: [
          { type: "object", properties: { page_id: { type: "string" } }, required: ["page_id"] },
          { type: "object", properties: { kind: { type: "string", enum: ["database", "view"] } } },
        ],
      },
    };
    const tool: ToolSchema = { name: "move", description: "", parameters: [target] };
    const msg = 'Invalid arguments for tool move: target.kind: Invalid option: expected one of "database"|"view"';
    expect(getRecoveryHint("move", msg, undefined, tool)).toContain("At target.kind the tool expects: string (one of: database|view).");
  });

  it("a path that does not resolve adds no path block; the parameter list stays", () => {
    const msg = "Invalid arguments for tool notion-create-pages: pages.0.nope.deeper: Invalid input";
    expect(resolveErrorPaths(CREATE_SCHEMA, msg)).toEqual([]);
    const hint = getRecoveryHint(CREATE, msg, undefined, CREATE_SCHEMA);
    expect(hint).not.toContain("At pages");
    expect(hint).toContain(`${CREATE} parameters:`);
  });

  it("a missing required parameter resolves to that parameter", () => {
    const tool: ToolSchema = {
      name: "search",
      description: "",
      parameters: [{ name: "query", type: "string", required: true }],
    };
    expect(resolveErrorPaths(tool, 'Missing required parameter "query"').map((r) => r.path)).toEqual(["query"]);
    // A top-level path gets no "At" line: the parameter list already holds it.
    const hint = getRecoveryHint("search", 'Missing required parameter "query"', undefined, tool);
    expect(hint).not.toContain("At query");
    expect(hint).toContain("search parameters: query (string, required)");
  });
});

describe("error path parsing is generic", () => {
  it("reads quoted parameters and colon-ended clause paths, never prose words", () => {
    expect(
      parseArgumentErrorPaths(
        "MCP tool x failed: Input validation error: Invalid arguments for tool x: pages.0: Invalid input: expected object, " +
          'creation_mode: Invalid input: expected "draft", parent: Invalid input',
      ),
    ).toEqual([["pages", "0"], ["creation_mode"], ["parent"]]);
    expect(parseArgumentErrorPaths('Parameter "language" must be one of: javascript, typescript')).toEqual([["language"]]);
    expect(parseArgumentErrorPaths("HTTP 500 internal server error")).toEqual([]);
  });
});

describe("the bounded render never cuts a word and keeps the named parameter", () => {
  const wide: ToolSchema = {
    name: "wide-tool",
    description: "",
    parameters: Array.from({ length: 80 }, (_, i) => ({ name: `parameter_number_${i}`, type: "string", required: i % 2 === 0 })),
  };

  it("siblings are dropped whole; every entry shown is complete", () => {
    const text = formatToolParametersForRecovery(wide);
    expect(text.length).toBeLessThanOrEqual(600);
    expect(text.endsWith("; …")).toBe(true);
    const entries = text.replace(/^wide-tool parameters: /, "").replace(/; …$/, "").split("; ");
    for (const e of entries) expect(e).toMatch(/^parameter_number_\d+ \(string(, required)?\)$/);
  });

  it("the parameter the error names survives the drop", () => {
    const hint = getRecoveryHint("wide-tool", 'Missing required parameter "parameter_number_78"', undefined, wide);
    expect(hint).toContain("parameter_number_78 (string, required)");
  });
});

describe("executeToolCall (text path) gives the hint the tool's schema", () => {
  it("a nested argument rejection names the path's subschema", async () => {
    const tools: Option.Option<ToolServiceInstance> = Option.some({
      execute: () => Effect.fail(new Error(NAME_ERROR)),
      getTool: () => Effect.succeed({ parameters: CREATE_SCHEMA.parameters.map((p) => ({ ...p })) }),
      listTools: () => Effect.succeed([]),
    });
    const result = await Effect.runPromise(executeToolCall(tools, { tool: CREATE, input: '{"pages":[]}' }, {}));
    expect(result.content).toContain("At pages.0.properties.Name the tool expects: string | number | array of any | null.");
  });
});

// ── Key placement + example value (small-model regression report 2026-12-02, C3) ──
// qwen3.5 sent `creation_mode` inside `pages[]` three times in a row; the
// server answered `pages.0: Unrecognized key: "creation_mode"` each time.
//
// RED-ON-CUT (verified, then restored): make `formatKeyPlacement` return ""
// and the three placement pins fail; drop the `isRecord(node.properties[key])`
// push in `levelsDeclaring` and the nested-level pin fails; make `exampleAt`
// return undefined and the two example pins fail.

/** Notion-shaped with the top-level `creation_mode` the real tool declares. */
const CREATE_WITH_MODE: ToolSchema = {
  ...CREATE_SCHEMA,
  parameters: [...CREATE_SCHEMA.parameters, { name: "creation_mode", type: "string", required: false }],
};

const MODE_ERROR =
  "MCP error -32602: Input validation error: Invalid arguments for tool notion-create-pages: " +
  'pages.0: Unrecognized key: "creation_mode"';

describe("an unrecognized key names the level that declares it", () => {
  it("Notion-shaped: creation_mode inside pages[] belongs at the top level", () => {
    expect(formatKeyPlacement(CREATE_WITH_MODE, MODE_ERROR)).toBe("creation_mode belongs at the top level (not at pages.0). ");
    const hint = getRecoveryHint(CREATE, MODE_ERROR, undefined, CREATE_WITH_MODE);
    expect(hint.startsWith(" → creation_mode belongs at the top level (not at pages.0). ")).toBe(true);
    // The parameter list still follows.
    expect(hint).toContain(`${CREATE} parameters:`);
  });

  it("a key sent at the top level that a nested level declares names that level", () => {
    const msg = 'Invalid arguments for tool notion-create-pages: Unrecognized key: "icon"';
    expect(formatKeyPlacement(CREATE_SCHEMA, msg)).toBe("icon belongs at pages[] (not at the top level). ");
  });

  it("zod's plural and v3 shapes parse; a key declared nowhere gets no line", () => {
    expect(parseUnrecognizedKeys('pages.0: Unrecognized keys: "creation_mode", "nope"')).toEqual([
      { at: ["pages", "0"], key: "creation_mode" },
      { at: ["pages", "0"], key: "nope" },
    ]);
    expect(parseUnrecognizedKeys("Unrecognized key(s) in object: 'creation_mode'")).toEqual([{ at: [], key: "creation_mode" }]);
    expect(formatKeyPlacement(CREATE_WITH_MODE, 'pages.0: Unrecognized keys: "creation_mode", "nope"')).toBe(
      "creation_mode belongs at the top level (not at pages.0). ",
    );
    expect(formatKeyPlacement(CREATE_WITH_MODE, "pages.0.properties.Name: Invalid input")).toBe("");
  });
});

describe("a simple subschema at the failing path carries one example value", () => {
  it("Notion-shaped: pages.0.properties.title shows a string value under properties", () => {
    const msg = "Invalid arguments for tool notion-create-pages: pages.0.properties.title: Invalid input";
    expect(resolveErrorPaths(CREATE_SCHEMA, msg).map((r) => r.example)).toEqual(['"properties": {"title": "<string>"}']);
    expect(getRecoveryHint(CREATE, msg, undefined, CREATE_SCHEMA)).toContain(
      'At pages.0.properties.title the tool expects: string | number | array of any | null. Example: "properties": {"title": "<string>"}. ',
    );
  });

  it("an enum leaf uses its first value; an object or array-index path gets none", () => {
    const target = {
      name: "target",
      type: "object",
      required: true,
      jsonSchema: { type: "object", properties: { kind: { type: "string", enum: ["database", "view"] } } },
    };
    const tool: ToolSchema = { name: "move", description: "", parameters: [target] };
    expect(resolveErrorPaths(tool, "target.kind: Invalid option").map((r) => r.example)).toEqual(['"target": {"kind": "database"}']);
    expect(resolveErrorPaths(CREATE_SCHEMA, "pages.0: Invalid input").map((r) => r.example)).toEqual([undefined]);
    expect(resolveErrorPaths(CREATE_SCHEMA, "pages.0.properties: Invalid input").map((r) => r.example)).toEqual([undefined]);
  });
});

// Item 289 / B3b: truncate long enum lists and guard empty join against "; …".
describe("long enum truncation & empty-join guard (Item 289 / B3b)", () => {
  const ops51 = Array.from({ length: 51 }, (_, i) => `domain.operation_${i}`);

  it("truncates a 51-value param enum so op, input, and offer all fit cleanly", () => {
    const cortexTool: ToolSchema = {
      name: "cortex",
      description: "Cortex control plane",
      parameters: [
        { name: "op", type: "string", required: true, enum: ops51 },
        { name: "input", type: "object", required: false },
        { name: "offer", type: "boolean", required: false },
      ],
    };
    const text = formatToolParametersForRecovery(cortexTool);
    expect(text).not.toBe("cortex parameters: ; …");
    expect(text).not.toContain("parameters: ;");
    expect(text.length).toBeLessThanOrEqual(600);
    expect(text).toContain("op (string, required, one of: domain.operation_0|domain.operation_1|domain.operation_2|domain.operation_3|domain.operation_4 (+46 more))");
    expect(text).toContain("input (object)");
    expect(text).toContain("offer (boolean)");
  });

  it("truncates a 51-value jsonSchema enum too", () => {
    const cortexTool: ToolSchema = {
      name: "cortex",
      description: "Cortex control plane",
      parameters: [
        { name: "op", type: "string", required: true, jsonSchema: { type: "string", enum: ops51 } },
        { name: "input", type: "object", required: false },
      ],
    };
    const text = formatToolParametersForRecovery(cortexTool);
    expect(text).not.toContain("parameters: ;");
    expect(text).toContain("(+46 more)");
    expect(text).toContain("input (object)");
  });

  it("never produces a stray leading '; ' even when the only parameter exceeds max chars", () => {
    const hugeSingle: ToolSchema = {
      name: "giant",
      description: "",
      parameters: [
        {
          name: "payload",
          type: "object",
          required: true,
          jsonSchema: {
            type: "object",
            properties: Object.fromEntries(
              Array.from({ length: 40 }, (_, i) => [`very_long_property_name_${i}`, { type: "string" }]),
            ),
          },
        },
      ],
    };
    const text = formatToolParametersForRecovery(hugeSingle);
    expect(text).not.toContain("parameters: ;");
    expect(text).toContain("payload (");
    expect(text.length).toBeLessThanOrEqual(600);
  });
});
