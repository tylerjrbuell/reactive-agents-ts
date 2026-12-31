import { Effect } from "effect";
import { describe, it, expect } from "bun:test";

import { validateToolInput } from "../src/validation/input-validator.js";
import type { ToolDefinition } from "../src/types.js";

const makeDef = (
  params: ToolDefinition["parameters"],
): ToolDefinition => ({
  name: "test-tool",
  description: "Test",
  parameters: params,
  riskLevel: "low",
  timeoutMs: 5000,
  requiresApproval: false,
  source: "function",
});

describe("validateToolInput", () => {
  it("should pass valid input", async () => {
    const def = makeDef([
      {
        name: "query",
        type: "string",
        description: "Query",
        required: true,
      },
    ]);

    const result = await Effect.runPromise(
      validateToolInput(def, { query: "hello" }),
    );
    expect(result).toEqual({ query: "hello" });
  });

  it("should fail on missing required parameter", async () => {
    const def = makeDef([
      {
        name: "query",
        type: "string",
        description: "Query",
        required: true,
      },
    ]);

    const error = await Effect.runPromise(
      validateToolInput(def, {}).pipe(Effect.flip),
    );
    expect(error._tag).toBe("ToolValidationError");
    expect(error.parameter).toBe("query");
  });

  it("should fail on type mismatch", async () => {
    const def = makeDef([
      {
        name: "count",
        type: "number",
        description: "Count",
        required: true,
      },
    ]);

    const error = await Effect.runPromise(
      validateToolInput(def, { count: "not-a-number" }).pipe(Effect.flip),
    );
    expect(error._tag).toBe("ToolValidationError");
    expect(error.expected).toBe("number");
    expect(error.received).toBe("string");
  });

  it("should fail on invalid enum value", async () => {
    const def = makeDef([
      {
        name: "color",
        type: "string",
        description: "Color",
        required: true,
        enum: ["red", "green", "blue"],
      },
    ]);

    const error = await Effect.runPromise(
      validateToolInput(def, { color: "purple" }).pipe(Effect.flip),
    );
    expect(error._tag).toBe("ToolValidationError");
    expect(error.received).toBe("purple");
  });

  it("should apply default values for optional parameters", async () => {
    const def = makeDef([
      {
        name: "limit",
        type: "number",
        description: "Limit",
        required: false,
        default: 10,
      },
    ]);

    const result = await Effect.runPromise(validateToolInput(def, {}));
    expect(result).toEqual({ limit: 10 });
  });

  it("should apply default for required parameters when omitted", async () => {
    // required:true + default means "must be present; if the model omits it,
    // fall back to the default". Previously the required check fired before
    // the default could apply, making the combination contradictory.
    const def = makeDef([
      {
        name: "count",
        type: "number",
        description: "Count",
        required: true,
        default: 25,
      },
    ]);

    const result = await Effect.runPromise(validateToolInput(def, {}));
    expect(result).toEqual({ count: 25 });
  });

  it("should apply default for required parameters when null", async () => {
    const def = makeDef([
      {
        name: "count",
        type: "number",
        description: "Count",
        required: true,
        default: 25,
      },
    ]);

    const result = await Effect.runPromise(
      validateToolInput(def, { count: null }),
    );
    expect(result).toEqual({ count: 25 });
  });

  it("should allow optional parameters to be omitted", async () => {
    const def = makeDef([
      {
        name: "extra",
        type: "string",
        description: "Extra",
        required: false,
      },
    ]);

    const result = await Effect.runPromise(validateToolInput(def, {}));
    expect(result).toEqual({});
  });

  it("should validate array types", async () => {
    const def = makeDef([
      {
        name: "items",
        type: "array",
        description: "Items",
        required: true,
      },
    ]);

    const result = await Effect.runPromise(
      validateToolInput(def, { items: [1, 2, 3] }),
    );
    expect(result).toEqual({ items: [1, 2, 3] });
  });

  it("should coerce comma-separated string to array for array params", async () => {
    const def = makeDef([
      {
        name: "coins",
        type: "array",
        items: { type: "string" },
        description: "Coin symbols",
        required: true,
      },
    ]);

    const result = await Effect.runPromise(
      validateToolInput(def, { coins: "BTC,ETH,XRP" }),
    );
    expect(result).toEqual({ coins: ["BTC", "ETH", "XRP"] });
  });

  it("should coerce single-item string to array for array params", async () => {
    const def = makeDef([
      {
        name: "coins",
        type: "array",
        items: { type: "string" },
        description: "Coin symbols",
        required: true,
      },
    ]);

    const result = await Effect.runPromise(
      validateToolInput(def, { coins: "BTC" }),
    );
    expect(result).toEqual({ coins: ["BTC"] });
  });

  describe("a JSON-encoded array string for an array param (report class C3b)", () => {
    const pagesDef = makeDef([
      {
        name: "pages",
        type: "array",
        items: { type: "object", properties: { content: { type: "string" } } },
        description: "Pages",
        required: true,
      },
    ]);
    const tagsDef = makeDef([
      { name: "tags", type: "array", items: { type: "string" }, description: "Tags", required: true },
    ]);

    it("parses an array of objects whole; a comma inside a value does not split it", async () => {
      // qwen3.5 sent notion-create-pages `pages` as a string; the comma split
      // turned each object into string fragments.
      const pages = JSON.stringify([{ content: "a, b" }, { content: "c" }]);
      const result = await Effect.runPromise(validateToolInput(pagesDef, { pages }));
      expect(result).toEqual({ pages: [{ content: "a, b" }, { content: "c" }] });
    });

    it("parses a JSON array of strings", async () => {
      const result = await Effect.runPromise(validateToolInput(tagsDef, { tags: '["a","b"]' }));
      expect(result).toEqual({ tags: ["a", "b"] });
    });

    it("repairs a trailing comma through the shared lenient helper", async () => {
      const result = await Effect.runPromise(validateToolInput(tagsDef, { tags: ' ["a", "b",] ' }));
      expect(result).toEqual({ tags: ["a", "b"] });
    });

    it("still comma-splits a plain list", async () => {
      const result = await Effect.runPromise(validateToolInput(tagsDef, { tags: "a,b" }));
      expect(result).toEqual({ tags: ["a", "b"] });
    });

    it("names the parse failure and its position for malformed or truncated input; never comma-splits it", async () => {
      // A '['-led string that does not parse used to be comma-split into
      // fragments; the model then saw an item error, not its JSON error.
      const fail = (tags: string) => Effect.runPromise(validateToolInput(tagsDef, { tags }).pipe(Effect.flip));
      const bare = await fail("[");
      expect(bare.message).toContain('Parameter "tags": your JSON array does not parse (at char 1: unexpected end of text');
      expect(bare.message).toContain("Send the array itself, not a string.");
      expect((await fail("[a, b")).received).toBe("unparseable JSON string (at char 1: unexpected character)");
      // Truncated: closing the array would guess, so it is refused with the position.
      expect((await fail('["a", "b"')).message).toContain("at char 9: unexpected end of text");
    });

    it("a witness-shaped string with a surplus closer gets the parse error, not an item error", async () => {
      // qwen3.5 notion-create-pages witness shape (2026-12-02 probe): one `}`
      // too many closes the page early.
      const pages = '[{"content": "# Report", "properties": {"title": [{"text": {"content": "T"}}]}}}, "creation_mode": "draft"}]';
      const error = await Effect.runPromise(validateToolInput(pagesDef, { pages }).pipe(Effect.flip));
      expect(error.message).toContain(`at char ${pages.indexOf('}}}, "creation') + 2}: expected "," or "]" after an array item`);
      expect(error.message).not.toContain("item 0 is string");
    });

    it("repairs mismatched closers when every item is an object", async () => {
      const result = await Effect.runPromise(
        validateToolInput(pagesDef, { pages: '[{"content": "# Report", "icon": "x"]}' }),
      );
      expect(result).toEqual({ pages: [{ content: "# Report", icon: "x" }] });
    });

    it("a parsed array still meets the object-item check", async () => {
      const error = await Effect.runPromise(
        validateToolInput(pagesDef, { pages: '["title"]' }).pipe(Effect.flip),
      );
      expect(error.received).toBe("string at index 0");
    });

    it("does not change the caller's arguments object", async () => {
      const args = { pages: '[{"content":"x"}]' };
      await Effect.runPromise(validateToolInput(pagesDef, args));
      expect(args.pages).toBe('[{"content":"x"}]');
    });
  });

  it("should coerce stringified boolean 'true'/'false' for boolean params", async () => {
    // Repro: qwen3.5 / cogito emit `"full": "true"` instead of `"full": true`.
    // Surfaced in Phase-A context-stress bench 2026-06-01 — recall tool dropped
    // the `full` flag on every call from local-tier models.
    const def = makeDef([
      { name: "full", type: "boolean", description: "Full mode", required: false },
    ]);
    expect(await Effect.runPromise(validateToolInput(def, { full: "true" }))).toEqual({ full: true });
    expect(await Effect.runPromise(validateToolInput(def, { full: "false" }))).toEqual({ full: false });
    expect(await Effect.runPromise(validateToolInput(def, { full: "TRUE" }))).toEqual({ full: true });
  });

  it("should reject non-canonical strings for boolean params", async () => {
    const def = makeDef([
      { name: "full", type: "boolean", description: "Full mode", required: false },
    ]);
    const error = await Effect.runPromise(
      validateToolInput(def, { full: "yes" }).pipe(Effect.flip),
    );
    expect(error._tag).toBe("ToolValidationError");
    expect(error.expected).toBe("boolean");
  });

  it("should coerce stringified number for number params", async () => {
    const def = makeDef([
      { name: "limit", type: "number", description: "Limit", required: true },
    ]);
    expect(await Effect.runPromise(validateToolInput(def, { limit: "5" }))).toEqual({ limit: 5 });
    expect(await Effect.runPromise(validateToolInput(def, { limit: "-3.14" }))).toEqual({ limit: -3.14 });
  });

  it("should still reject non-numeric strings for number params", async () => {
    // Preserves the existing fail-on-typo behavior.
    const def = makeDef([
      { name: "count", type: "number", description: "Count", required: true },
    ]);
    const error = await Effect.runPromise(
      validateToolInput(def, { count: "not-a-number" }).pipe(Effect.flip),
    );
    expect(error._tag).toBe("ToolValidationError");
    expect(error.expected).toBe("number");
  });

  it("should validate object types", async () => {
    const def = makeDef([
      {
        name: "data",
        type: "object",
        description: "Data",
        required: true,
      },
    ]);

    const result = await Effect.runPromise(
      validateToolInput(def, { data: { key: "value" } }),
    );
    expect(result).toEqual({ data: { key: "value" } });
  });
});

// Cortex trace 01M8QXTKE96Z6MA4YKZFJ6X9SD (mimo-v2.6): recall({"_tool_result_6":
// "full: true"}) put the stored key in the argument NAME. No argument matched a
// parameter, the validator dropped the unknown key, and the tool ran as a bare
// call (recall listed its index). The model repeated the call.
describe("validateToolInput: a call whose every argument is unknown", () => {
  const optionalOnly = makeDef([
    { name: "key", type: "string", description: "Key", required: false },
    { name: "full", type: "boolean", description: "Full", required: false, default: false },
  ]);

  it("fails and names the unknown argument and the valid parameters", async () => {
    const error = await Effect.runPromise(
      validateToolInput(optionalOnly, { _tool_result_6: "full: true" }).pipe(Effect.flip),
    );
    expect(error._tag).toBe("ToolValidationError");
    expect(error.message).toContain("_tool_result_6");
    expect(error.message).toContain("key: string?");
    expect(error.message).toContain("full: boolean?");
  });

  it("still drops an unknown extra when a known argument is present", async () => {
    const result = await Effect.runPromise(validateToolInput(optionalOnly, { key: "k", reason: "x" }));
    expect(result).toEqual({ key: "k", full: false });
  });

  it("a tool with no parameters still accepts a stray argument", async () => {
    const result = await Effect.runPromise(validateToolInput(makeDef([]), { verbose: true }));
    expect(result).toEqual({});
  });

  it("an empty call is still a bare call", async () => {
    const result = await Effect.runPromise(validateToolInput(optionalOnly, {}));
    expect(result).toEqual({ full: false });
  });
});

// Cortex run 01M8SV7GWQ4QESSHQEZNEFJ3TN (2026-12-01): an update-page tool was
// called with `id` instead of `page_id`. The error now names the near miss.
// Deterministic (normalized equality, substring, edit distance ≤ 2), no model.
describe("validateToolInput: did-you-mean for a near-miss parameter name", () => {
  const updatePage = makeDef([
    { name: "page_id", type: "string", description: "Page", required: true },
    { name: "title", type: "string", description: "Title", required: false },
  ]);

  it("`id` for required `page_id`: the error suggests page_id", async () => {
    const error = await Effect.runPromise(
      validateToolInput(updatePage, { id: "abc", title: "T" }).pipe(Effect.flip),
    );
    expect(error.message).toContain('Did you mean "page_id" instead of "id"?');
    expect(error.message).toContain("Valid call:");
  });

  it("every argument unknown: a typo of an optional name is suggested", async () => {
    const def = makeDef([
      { name: "query", type: "string", description: "Q", required: false },
      { name: "limit", type: "number", description: "L", required: false },
    ]);
    const error = await Effect.runPromise(validateToolInput(def, { qeury: "x" }).pipe(Effect.flip));
    expect(error.message).toContain('Did you mean "query" instead of "qeury"?');
  });

  it("no near miss: no suggestion", async () => {
    const error = await Effect.runPromise(
      validateToolInput(updatePage, { zebra: "abc" }).pipe(Effect.flip),
    );
    expect(error.message).not.toContain("Did you mean");
  });

  it("a parameter the call already filled is never suggested", async () => {
    const def = makeDef([
      { name: "page_id", type: "string", description: "Page", required: true },
      { name: "block_id", type: "string", description: "Block", required: true },
    ]);
    const error = await Effect.runPromise(
      validateToolInput(def, { page_id: "p", id: "b" }).pipe(Effect.flip),
    );
    expect(error.message).toContain('Did you mean "block_id" instead of "id"?');
  });
});

describe("validateToolInput: compact 1-line typed arg-schema hint for MCP/structured args", () => {
  const notionCreatePages: ToolDefinition = {
    name: "notion/notion-create-pages",
    description: "Create one or more Notion pages.",
    parameters: [
      {
        name: "parent",
        type: "object",
        description: "Parent page or database",
        required: false,
        jsonSchema: {
          type: "object",
          properties: {
            page_id: { type: "string", description: "Parent page ID" },
            database_id: { type: "string", description: "Parent database ID" },
          },
        },
      },
      {
        name: "pages",
        type: "array",
        description: "Pages to create",
        required: true,
        items: {
          type: "object",
          description: "Page payload",
          properties: {
            properties: { type: "object", description: "Page properties" },
            content: { type: "string", description: "Markdown content" },
          },
        },
      },
    ],
    riskLevel: "medium",
    timeoutMs: 10000,
    requiresApproval: false,
    source: "mcp",
  };

  it("returns a compact 1-line typed schema hint when an array-of-objects arg is double-stringified JSON", async () => {
    const doubleStringified = JSON.stringify(JSON.stringify([{ properties: { title: "Hi" }, content: "Body" }]));
    const error = await Effect.runPromise(
      validateToolInput(notionCreatePages, { pages: doubleStringified }).pipe(Effect.flip),
    );
    expect(error._tag).toBe("ToolValidationError");
    expect(error.message).not.toContain("\n");
    expect(error.message).toContain("pages");
    expect(error.message).toContain("JSON array");
    expect(error.message).toContain("properties");
    expect(error.message).toContain("content");
  });

  it("returns a compact 1-line typed schema hint when an object arg is passed as a JSON string", async () => {
    const error = await Effect.runPromise(
      validateToolInput(notionCreatePages, {
        parent: '{"page_id":"abc"}',
        pages: [{ properties: { title: "Hi" }, content: "Body" }],
      }).pipe(Effect.flip),
    );
    expect(error._tag).toBe("ToolValidationError");
    expect(error.message).not.toContain("\n");
    expect(error.message).toContain("parent");
    expect(error.message).toContain("raw JSON object");
    expect(error.message).toContain("page_id");
  });
});

describe("validateToolInput: empty-object {} calls missing required parameters", () => {
  it("notes empty arguments {}, names the missing parameter/type, and shows exact required JSON shape + valid call", async () => {
    const shellLike: ToolDefinition = {
      name: "shell-execute",
      description: "Execute a shell command.",
      parameters: [
        {
          name: "command",
          type: "string",
          description: "Shell command to execute. Example: 'git log --oneline -5'.",
          required: true,
        },
        {
          name: "background",
          type: "boolean",
          description: "Run in background.",
          required: false,
        },
      ],
      riskLevel: "high",
      timeoutMs: 30_000,
      requiresApproval: true,
      source: "builtin",
    };

    const error = await Effect.runPromise(
      validateToolInput(shellLike, {}).pipe(Effect.flip),
    );
    expect(error._tag).toBe("ToolValidationError");
    expect(error.parameter).toBe("command");
    expect(error.message).toContain('Empty arguments {} passed to "shell-execute"');
    expect(error.message).toContain('Missing required parameter "command"');
    expect(error.message).toContain("command: string");
    expect(error.message).toContain('Required JSON shape: {"command":"<string>"}');
    expect(error.message).toContain('Valid call: shell-execute({"command":"git log --oneline -5"})');
  });

  it("lists all missing required parameters in Required JSON shape when multiple are required", async () => {
    const writeLike = makeDef([
      { name: "path", type: "string", description: "File path", required: true },
      { name: "content", type: "string", description: "File content", required: true },
      { name: "append", type: "boolean", description: "Append mode", required: false },
    ]);

    const error = await Effect.runPromise(
      validateToolInput(writeLike, {}).pipe(Effect.flip),
    );
    expect(error._tag).toBe("ToolValidationError");
    expect(error.message).toContain('Empty arguments {} passed to "test-tool"');
    expect(error.message).toContain("path: string, content: string");
    expect(error.message).toContain('Required JSON shape: {"path":"<string>","content":"<string>"}');
    expect(error.message).toContain('Valid call: test-tool({"path":"<path>","content":"<content>"})');
  });

  it("does not say Empty arguments {} when some arguments were provided", async () => {
    const writeLike = makeDef([
      { name: "path", type: "string", description: "File path", required: true },
      { name: "content", type: "string", description: "File content", required: true },
    ]);

    const error = await Effect.runPromise(
      validateToolInput(writeLike, { path: "notes.txt" }).pipe(Effect.flip),
    );
    expect(error._tag).toBe("ToolValidationError");
    expect(error.parameter).toBe("content");
    expect(error.message).toContain('Missing required parameter "content"');
    expect(error.message).not.toContain("Empty arguments {}");
  });
});
