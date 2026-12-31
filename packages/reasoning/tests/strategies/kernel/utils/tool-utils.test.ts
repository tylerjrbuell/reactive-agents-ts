import { describe, it, expect } from "bun:test";
import {
  hasFinalAnswer,
  extractFinalAnswer,
  evaluateTransform,
} from "../../../../src/kernel/utils/tool-parsing.js";
import {
  compressToolResult,
  formatToolSchemas,
  formatToolSchemaCompact,
  formatToolSchemaMicro,
  filterToolsByRelevance,
} from "../../../../src/kernel/capabilities/attend/tool-formatting.js";
import {
  gateNativeToolCallsForRequiredTools,
  planNextMoveBatches,
} from "../../../../src/kernel/capabilities/decide/tool-gating.js";

describe("hasFinalAnswer", () => {
  it("returns true for FINAL ANSWER: prefix", () => {
    expect(hasFinalAnswer("FINAL ANSWER: The answer is 42")).toBe(true);
  });

  it("is case-insensitive", () => {
    expect(hasFinalAnswer("Final Answer: done")).toBe(true);
  });

  it("returns false when absent", () => {
    expect(hasFinalAnswer("I'm still thinking...")).toBe(false);
  });
});

describe("extractFinalAnswer", () => {
  it("extracts text after FINAL ANSWER:", () => {
    const result = extractFinalAnswer("FINAL ANSWER: The water cycle has 3 stages.");
    expect(result).toBe("The water cycle has 3 stages.");
  });

  it("handles multiline answers", () => {
    const result = extractFinalAnswer("FINAL ANSWER: Step 1: do A\nStep 2: do B");
    expect(result).toBe("Step 1: do A\nStep 2: do B");
  });

  it("returns full text when no FINAL ANSWER: marker", () => {
    const text = "Just a response without the marker";
    expect(extractFinalAnswer(text)).toBe(text);
  });
});

describe("evaluateTransform", () => {
  it("evaluates a simple property access", () => {
    const result = evaluateTransform("result.title", { title: "Hello World" });
    expect(result).toBe("Hello World");
  });

  it("returns error string on invalid expression", () => {
    const result = evaluateTransform("result.x.y.z.undefined.property", null);
    expect(result).toContain("[Transform error:");
  });
});

describe("formatToolSchemas", () => {
  const schemas = [
    {
      name: "file-write",
      description: "Write content to a file",
      parameters: [
        { name: "path", type: "string", description: "File path", required: true },
        { name: "content", type: "string", description: "Content", required: true },
      ],
    },
  ];

  it("formats compact schema by default", () => {
    const result = formatToolSchemas(schemas);
    expect(result).toContain("file-write");
    expect(result).toContain("path");
  });

  it("formats verbose schema with parameter details", () => {
    const result = formatToolSchemas(schemas, true);
    expect(result).toContain("required");
    expect(result).toContain("Write content to a file");
  });
});

describe("formatToolSchemaCompact", () => {
  it("formats tool with params as name(param: type)", () => {
    const result = formatToolSchemaCompact({
      name: "web-search",
      description: "Search the web",
      parameters: [
        { name: "query", type: "string", required: true },
        { name: "maxResults", type: "number", required: false },
      ],
    });
    expect(result).toBe("- web-search(query: string, maxResults: number?)");
  });

  it("formats tool with no params as name()", () => {
    const result = formatToolSchemaCompact({
      name: "list-groups",
      description: "List all groups",
      parameters: [],
    });
    expect(result).toBe("- list-groups()");
  });
});

describe("formatToolSchemaMicro", () => {
  const schema = {
    name: "web-search",
    description: "Search the web for information",
    parameters: [{ name: "query", type: "string", description: "search query", required: true }],
  };

  it("returns name: description with no parameters shown", () => {
    const result = formatToolSchemaMicro(schema);
    expect(result).toBe("web-search: Search the web for information");
  });

  it("truncates long descriptions at 80 chars", () => {
    const longSchema = { ...schema, description: "A".repeat(100) };
    const result = formatToolSchemaMicro(longSchema);
    expect(result).toBe(`web-search: ${"A".repeat(77)}...`);
  });

  it("handles undefined description", () => {
    const noDesc = { ...schema, description: undefined as any };
    const result = formatToolSchemaMicro(noDesc);
    expect(result).toBe("web-search: ");
  });
});

describe("filterToolsByRelevance", () => {
  const allTools = [
    { name: "github/list_commits", description: "List commits", parameters: [] },
    { name: "signal/send_message_to_user", description: "Send message", parameters: [] },
    { name: "web-search", description: "Search the web", parameters: [] },
    { name: "file-write", description: "Write a file", parameters: [] },
  ];

  it("classifies tools mentioned in task as primary", () => {
    const result = filterToolsByRelevance(
      "Use github/list_commits to fetch commits then signal/send_message_to_user",
      allTools,
    );
    expect(result.primary.map((t) => t.name)).toContain("github/list_commits");
    expect(result.primary.map((t) => t.name)).toContain("signal/send_message_to_user");
    expect(result.secondary.map((t) => t.name)).toContain("web-search");
    expect(result.secondary.map((t) => t.name)).toContain("file-write");
  });

  it("matches tool names without namespace prefix", () => {
    const result = filterToolsByRelevance("list_commits from the repo", allTools);
    expect(result.primary.map((t) => t.name)).toContain("github/list_commits");
  });

  it("matches tool names by the part after the slash", () => {
    // "send_message_to_user" is the suffix — should match when it appears in the task
    const result = filterToolsByRelevance("use send_message_to_user to notify them", allTools);
    expect(result.primary.map((t) => t.name)).toContain("signal/send_message_to_user");
  });

  it("returns all as secondary when none mentioned", () => {
    const result = filterToolsByRelevance("Do something unrelated", allTools);
    expect(result.primary.length).toBe(0);
    expect(result.secondary.length).toBe(allTools.length);
  });

  // #249(2): tiny task words ("a", "to") are substrings of every trigger, so the
  // reverse `trigger.includes(word)` expansion pulled generic tools into primary.
  it("does not expand keywords from 1-2 letter task words (#249)", () => {
    const result = filterToolsByRelevance("go to a b", allTools);
    expect(result.primary.length).toBe(0);
    expect(result.secondary.length).toBe(allTools.length);
  });

  it("still expands a real task verb to related tools (#249 guard)", () => {
    const result = filterToolsByRelevance("search for recent news", allTools);
    expect(result.primary.map((t) => t.name)).toContain("web-search");
  });
});

describe("gateNativeToolCallsForRequiredTools", () => {
  const calls = [
    { name: "web-search", id: "a", arguments: {} },
    { name: "http-get", id: "b", arguments: {} },
  ] as const;

  it("passes through when no required tools", () => {
    const r = gateNativeToolCallsForRequiredTools(calls, [], new Set());
    expect(r.effective).toEqual(calls);
    expect(r.blockedOptionalBatch).toBe(false);
  });

  it("returns first call toward a missing required tool only", () => {
    const r = gateNativeToolCallsForRequiredTools(
      calls,
      ["web-search", "file-write"],
      new Set(),
    );
    expect(r.effective.map((c) => c.name)).toEqual(["web-search"]);
    expect(r.blockedOptionalBatch).toBe(false);
  });

  it("blocks when batch omits every missing required tool", () => {
    const r = gateNativeToolCallsForRequiredTools(
      [{ name: "http-get", id: "x", arguments: {} }],
      ["web-search", "file-write"],
      new Set(["web-search"]),
    );
    expect(r.effective.map((c) => c.name)).toEqual(["http-get"]);
    expect(r.blockedOptionalBatch).toBe(false);
  });

  it("blocks when strict dependency mode is enabled and batch omits missing required tools", () => {
    const r = gateNativeToolCallsForRequiredTools(
      [{ name: "http-get", id: "x", arguments: {} }],
      ["web-search", "file-write"],
      new Set(["web-search"]),
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
    expect(r.effective.length).toBe(0);
    expect(r.blockedOptionalBatch).toBe(true);
  });

  it("passes through when all required tools are satisfied", () => {
    const r = gateNativeToolCallsForRequiredTools(
      calls,
      ["web-search"],
      new Set(["web-search"]),
    );
    expect(r.effective).toEqual(calls);
    expect(r.blockedOptionalBatch).toBe(false);
  });

  it("keeps required tool missing until quantity floor is reached", () => {
    const r = gateNativeToolCallsForRequiredTools(
      calls,
      ["web-search"],
      new Set(["web-search"]),
      undefined,
      { "web-search": 1 },
      undefined,
      { "web-search": 4 },
    );
    expect(r.effective.map((c) => c.name)).toEqual(["web-search"]);
    expect(r.blockedOptionalBatch).toBe(false);
  });

  it("keeps parallel-safe required calls together while gather lane is active", () => {
    const r = gateNativeToolCallsForRequiredTools(
      [
        { name: "web-search", id: "a", arguments: { query: "btc price" } },
        { name: "web-search", id: "b", arguments: { query: "eth price" } },
        { name: "http-get", id: "c", arguments: { url: "https://example.com" } },
      ],
      ["web-search"],
      new Set(),
      undefined,
      { "web-search": 0 },
      undefined,
      { "web-search": 4 },
    );
    expect(r.effective.map((c) => c.name)).toEqual(["web-search", "web-search"]);
    expect(r.blockedOptionalBatch).toBe(false);
  });

  it("returns explicit quota-budget conflict when required minimum exceeds maxCallsPerTool", () => {
    const r = gateNativeToolCallsForRequiredTools(
      [{ name: "web-search", id: "x", arguments: { query: "btc price" } }],
      ["web-search"],
      new Set(),
      undefined,
      { "web-search": 0 },
      { "web-search": 2 },
      { "web-search": 4 },
    );
    expect(r.effective).toEqual([]);
    expect(r.blockedOptionalBatch).toBe(true);
    expect(r.quotaBudgetConflict?.[0]).toEqual({
      toolName: "web-search",
      requiredMinCalls: 4,
      maxCalls: 2,
      actualCalls: 0,
    });
  });

  it("allows relevant-tool pass-through while required tools are still missing", () => {
    const r = gateNativeToolCallsForRequiredTools(
      [{ name: "http-get", id: "x", arguments: { url: "https://example.com" } }],
      ["file-write"],
      new Set(),
      ["http-get"],
    );
    expect(r.effective.map((c) => c.name)).toEqual(["http-get"]);
    expect(r.blockedOptionalBatch).toBe(false);
  });

  // maxBatchSize shapes Act's parallel batches; it no longer caps the required
  // calls admitted in one turn (H3 at 6a6a7f4d5: deferring correct required
  // calls was churn — seam-refusal-not-failure.test.ts). maxCallsPerTool caps.
  it("admits every required-tool call of the turn regardless of nextMovesPlanning maxBatchSize", () => {
    const r = gateNativeToolCallsForRequiredTools(
      [
        { name: "web-search", id: "a", arguments: { query: "q1" } },
        { name: "web-search", id: "b", arguments: { query: "q2" } },
        { name: "web-search", id: "c", arguments: { query: "q3" } },
      ],
      ["web-search"],
      new Set(),
      undefined,
      { "web-search": 0 },
      undefined,
      { "web-search": 4 },
      undefined,
      { enabled: true, maxBatchSize: 2, allowParallelBatching: true },
    );
    expect(r.effective.map((c) => c.id)).toEqual(["a", "b", "c"]);
    expect(r.blockedOptionalBatch).toBe(false);
  });

  it("enforces one tool call per step when nextMovesPlanning is disabled", () => {
    const r = gateNativeToolCallsForRequiredTools(
      [
        { name: "web-search", id: "a", arguments: { query: "q1" } },
        { name: "web-search", id: "b", arguments: { query: "q2" } },
        { name: "web-search", id: "c", arguments: { query: "q3" } },
      ],
      ["web-search"],
      new Set(),
      undefined,
      { "web-search": 0 },
      undefined,
      { "web-search": 4 },
      undefined,
      { enabled: false, maxBatchSize: 4, allowParallelBatching: true },
    );
    expect(r.effective.map((c) => c.id)).toEqual(["a"]);
    expect(r.blockedOptionalBatch).toBe(false);
  });

  it("RC-2: admits parallel recall calls in one turn while required file-write is pending", () => {
    const r = gateNativeToolCallsForRequiredTools(
      [
        { name: "recall", id: "r1", arguments: { key: "_tool_result_1" } },
        { name: "recall", id: "r2", arguments: { key: "_tool_result_2" } },
        { name: "recall", id: "r3", arguments: { key: "_tool_result_3" } },
      ],
      ["file-write"],
      new Set(),
    );
    expect(r.effective.map((c) => c.id)).toEqual(["r1", "r2", "r3"]);
    expect(r.refused).toEqual([]);
    expect(r.blockedOptionalBatch).toBe(false);
  });

  it("RC-2: admits parallel file-read calls in one turn while spawn-agents/file-write are pending", () => {
    const r = gateNativeToolCallsForRequiredTools(
      [
        { name: "file-read", id: "f1", arguments: { path: "a.ts" } },
        { name: "file-read", id: "f2", arguments: { path: "b.ts" } },
      ],
      ["spawn-agents", "file-write"],
      new Set(),
    );
    expect(r.effective.map((c) => c.id)).toEqual(["f1", "f2"]);
    expect(r.refused).toEqual([]);
    expect(r.blockedOptionalBatch).toBe(false);
  });

  it("RC-2: still caps mutating non-required exploratory calls to 1 per turn and honors strictDependencyChain", () => {
    const mutating = gateNativeToolCallsForRequiredTools(
      [
        { name: "shell-execute", id: "s1", arguments: { command: "echo 1" } },
        { name: "shell-execute", id: "s2", arguments: { command: "echo 2" } },
      ],
      ["file-write"],
      new Set(),
    );
    expect(mutating.effective.map((c) => c.id)).toEqual(["s1"]);
    expect(mutating.refused.map((x) => [x.call.id, x.kind])).toEqual([["s2", "exploratory-limit"]]);

    const strict = gateNativeToolCallsForRequiredTools(
      [
        { name: "file-read", id: "f1", arguments: { path: "a.ts" } },
        { name: "file-read", id: "f2", arguments: { path: "b.ts" } },
      ],
      ["file-write"],
      new Set(),
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
    expect(strict.effective).toEqual([]);
    expect(strict.blockedOptionalBatch).toBe(true);
    expect(strict.refused.map((x) => x.kind)).toEqual(["strict-dependency", "strict-dependency"]);
  });
});

describe("planNextMoveBatches", () => {
  const calls = [
    { id: "1", name: "web-search" },
    { id: "2", name: "http-get" },
    { id: "3", name: "file-read" },
    { id: "4", name: "file-write" },
    { id: "5", name: "web-search" },
  ] as const;

  it("returns singletons when planner is disabled", () => {
    const batches = planNextMoveBatches(calls, { enabled: false });
    expect(batches.length).toBe(calls.length);
    expect(batches.every((b) => b.length === 1)).toBe(true);
  });

  it("groups safe contiguous calls and isolates side-effecting calls", () => {
    const batches = planNextMoveBatches(calls, {
      enabled: true,
      maxBatchSize: 3,
      allowParallelBatching: true,
    });
    expect(batches[0]?.map((c) => c.name)).toEqual(["web-search", "http-get", "file-read"]);
    expect(batches[1]?.map((c) => c.name)).toEqual(["file-write"]);
    expect(batches[2]?.map((c) => c.name)).toEqual(["web-search"]);
  });

  it("batches multiple spawn-agent calls together as parallel-safe", () => {
    const calls = [
      { id: "1", name: "spawn-agent" },
      { id: "2", name: "spawn-agent" },
      { id: "3", name: "spawn-agent" },
    ];
    const batches = planNextMoveBatches(calls, { enabled: true, maxBatchSize: 5 });
    expect(batches.length).toBe(1);
    expect(batches[0]!.length).toBe(3);
  });
});

describe("planNextMoveBatches — safe-tool batching", () => {
  const cfg = { enabled: true, maxBatchSize: 4, allowParallelBatching: true };

  function makeCalls(names: string[]) {
    return names.map((name, i) => ({ id: `id-${i}`, name, arguments: {} }));
  }

  it("batches two spawn-agents calls together", () => {
    const batches = planNextMoveBatches(makeCalls(["spawn-agents", "spawn-agents"]), cfg);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(2);
  });

  it("batches manage-agents calls together (await two children, steer one)", () => {
    const batches = planNextMoveBatches(
      makeCalls(["manage-agents", "manage-agents", "manage-agents"]),
      cfg,
    );
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(3);
  });

  it("batches two recall calls together", () => {
    const batches = planNextMoveBatches(makeCalls(["recall", "recall"]), cfg);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(2);
  });

  it("batches two find calls together", () => {
    const batches = planNextMoveBatches(makeCalls(["find", "find"]), cfg);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(2);
  });

  it("does NOT batch file-write with itself", () => {
    const batches = planNextMoveBatches(makeCalls(["file-write", "file-write"]), cfg);
    expect(batches).toHaveLength(2);
    expect(batches[0]).toHaveLength(1);
  });

  it("does NOT batch final-answer", () => {
    const batches = planNextMoveBatches(makeCalls(["final-answer", "web-search"]), cfg);
    // final-answer is unsafe; web-search lands in its own batch
    expect(batches).toHaveLength(2);
  });

  it("splits unsafe tool between two safe batches", () => {
    const calls = makeCalls(["web-search", "file-write", "web-search"]);
    const batches = planNextMoveBatches(calls, cfg);
    // web-search | file-write | web-search → 3 batches
    expect(batches).toHaveLength(3);
    expect(batches[0]![0]!.name).toBe("web-search");
    expect(batches[1]![0]!.name).toBe("file-write");
    expect(batches[2]![0]!.name).toBe("web-search");
  });
});

describe("planNextMoveBatches — default-enabled behavior", () => {
  it("batches safe tools when called with enabled config", () => {
    const defaultCfg = { enabled: true, maxBatchSize: 4, allowParallelBatching: true };
    const calls = [
      { id: "a", name: "web-search", arguments: {} },
      { id: "b", name: "web-search", arguments: {} },
      { id: "c", name: "web-search", arguments: {} },
    ];
    const batches = planNextMoveBatches(calls, defaultCfg);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(3);
  });

  it("returns singletons when batching is explicitly disabled", () => {
    const disabledCfg = { enabled: false };
    const calls = [
      { id: "a", name: "web-search", arguments: {} },
      { id: "b", name: "web-search", arguments: {} },
    ];
    const batches = planNextMoveBatches(calls, disabledCfg);
    expect(batches).toHaveLength(2);
    expect(batches[0]).toHaveLength(1);
    expect(batches[1]).toHaveLength(1);
  });

  it("respects maxBatchSize cap", () => {
    const cfg = { enabled: true, maxBatchSize: 2, allowParallelBatching: true };
    const calls = [
      { id: "a", name: "web-search", arguments: {} },
      { id: "b", name: "web-search", arguments: {} },
      { id: "c", name: "web-search", arguments: {} },
    ];
    const batches = planNextMoveBatches(calls, cfg);
    expect(batches).toHaveLength(2); // [2-call batch, 1-call batch]
    expect(batches[0]).toHaveLength(2);
    expect(batches[1]).toHaveLength(1);
  });
});

describe("compressToolResult", () => {
  it("formats GitHub commit arrays with explicit message/author/date preview", () => {
    const commits = [
      {
        sha: "a1",
        commit: {
          message: "fix: repair required tool guard\\n\\nextra details",
          author: { name: "Tyler", date: "2026-04-10T12:00:00Z" },
        },
      },
      {
        sha: "a2",
        commit: {
          message: "feat: improve shell registration",
          author: { name: "Alex", date: "2026-04-09T09:30:00Z" },
        },
      },
    ];

    const compressed = compressToolResult(
      JSON.stringify(commits),
      "shell-execute",
      40,
      5,
    );

    expect(compressed.content).toContain("Schema: commit.message, commit.author.name, commit.author.date");
    expect(compressed.content).toContain("message=fix: repair required tool guard");
    expect(compressed.content).toContain("author=Tyler");
    expect(compressed.content).toContain("date=2026-04-10T12:00:00Z");
    expect(compressed.stored?.value).toContain('"sha":"a2"');
  });

  it("skips box-drawing CLI banner and surfaces Usage/help lines in plain-text preview", () => {
    const banner = "╔══════════════════╗\n║     rax logo     ║\n╚══════════════════╝\n";
    const help =
      "Some filler line\nUsage: rax [options] <command>\n  --help    Show help\n  agent     Manage agents";
    const text = banner + help;
    const compressed = compressToolResult(text, "shell-execute", 90, 4);
    expect(compressed.stored).toBeDefined();
    expect(compressed.content).toContain("Usage: rax");
    expect(compressed.content).toContain('"full":true');
    expect(compressed.content).not.toContain("╔══════════════════");
  });

  // QA cycle 2: a truncated JSON file whose body holds a ` --flag` line (a
  // package.json `"build": "tsc --noEmit"`) made the CLI-help seek jump past the
  // leading `{` and `"name": ...` lines and report them as omitted banner lines.
  it("never strips leading JSON lines as banner when a later line looks like a CLI flag", () => {
    const text =
      '{\n  "name": "x",\n  "version": "1.0.0",\n  "scripts": {\n    "build": "tsc --noEmit"\n  },\n  "trunc' +
      "x".repeat(3000);
    const compressed = compressToolResult(text, "file-read", 300, 6);
    expect(compressed.content).toContain('{\n  "name": "x"');
    expect(compressed.content).toContain('"version": "1.0.0"');
    expect(compressed.content).not.toContain("decorative/banner");
  });

  // QA cycle 3: file-read prefixes each line with a cat -n number, so the JSON
  // start check missed `     1\t{` and the preview jumped to the flag line.
  it("treats numbered (cat -n) JSON file-read output as JSON from line 1", () => {
    const body = [
      "{",
      '  "name": "x",',
      '  "version": "1.0.0",',
      '  "scripts": {',
      '    "build": "tsc --noEmit"',
      "  },",
      '  "trunc' + "x".repeat(3000),
    ];
    const text = body.map((l, i) => `${String(i + 1).padStart(6)}\t${l}`).join("\n");
    const compressed = compressToolResult(text, "file-read", 300, 6);
    expect(compressed.content).toContain('     1\t{');
    expect(compressed.content).toContain('     2\t  "name": "x"');
    expect(compressed.content).not.toContain("decorative/banner");
  });

  it("still seeks Usage/help lines past non-JSON filler", () => {
    const text = "Some filler line\nUsage: rax [options]\n  --help    Show help";
    expect(compressToolResult(text, "shell-execute", 90, 4).content).toContain("Usage: rax");
  });

  // 2026-07-30: root cause of a live gh-cli run losing 21 of 25 requested
  // commits. `gh ... --jq '.[] | {...}'` (the tool's own recommended usage
  // pattern) emits one JSON object per line, not a single top-level array —
  // it fell through to the blind plain-text line preview below, which has no
  // concept of "N items total, M shown."
  it("recognizes NDJSON (one JSON object per line) as an array, not plain text", () => {
    const commits = [
      { sha: "1111111", message: "fix: repair guard", author: "alice" },
      { sha: "2222222", message: "feat: add thing", author: "bob" },
      {
        sha: "3333333",
        message: "docs: update readme and expand the migration notes section with extra detail",
        author: "carol",
      },
    ];
    const ndjson = commits.map((c) => JSON.stringify(c)).join("\n");
    const compressed = compressToolResult(ndjson, "gh-cli", 60, 2);

    expect(compressed.content).toContain("Array(3)");
    // All 3 commits stay safely recoverable via recall() even though only
    // `previewItems` (2) are rendered inline.
    expect(compressed.stored?.value).toBe(ndjson);
    expect(compressed.stored?.value).toContain('"sha":"3333333"');
  });

  // 2026-07-30: gh-cli, shell-execute, docker-execute and code-execute all
  // wrap their real payload as `{command, stdout, stderr, exitCode, ...}`.
  // Without unwrapping, the array/object detectors only ever see this
  // 4-6-key wrapper — the real data a task asked for reads as one opaque
  // `stdout` string sliced to 80 raw characters.
  it("unwraps a CLI-tool-result envelope so the array detector sees the real stdout payload, not an opaque field", () => {
    const commits = [
      { sha: "aaaaaaa", message: "fix: one", author: "alice" },
      { sha: "bbbbbbb", message: "feat: two", author: "bob" },
    ];
    const stdout = commits.map((c) => JSON.stringify(c)).join("\n");
    const envelope = {
      command: "gh api repos/o/r/commits?per_page=25 --jq '.[] | {sha,message,author}'",
      stdout,
      stderr: "",
      exitCode: 0,
      durationMs: 120,
    };
    const raw = JSON.stringify(envelope);
    const compressed = compressToolResult(raw, "gh-cli", 60, 5);

    // Without the unwrap this reads "Type: Object(5 keys)" and slices
    // `stdout`'s value to 80 raw characters — the actual defect.
    expect(compressed.content).not.toContain("Object(5 keys)");
    expect(compressed.content).toContain("Array(2)");
    expect(compressed.content).toContain(envelope.command);
    expect(compressed.stored?.value).toBe(stdout);
  });

  // 2026-09-03: docker-execute and code-execute wrap their real payload as
  // `{executed, output, exitCode, ...}` — never `stdout`. The envelope-unwrap
  // branch above only checked `stdout`, so it silently never fired for either
  // tool (confirmed live via grep — neither emits a `stdout` field); their
  // output fell to the generic 8-key/80-char object branch instead of the
  // intended unwrap-and-recurse treatment.
  it("unwraps a docker-execute/code-execute envelope keyed on `output`, not just `stdout`", () => {
    const items = [
      { id: 1, name: "one hundred and twenty three thousand four hundred fifty six" },
      { id: 2, name: "two hundred and thirty four thousand five hundred sixty seven" },
    ];
    const output = JSON.stringify(items);
    const envelope = { executed: true, result: null, output, exitCode: 0, durationMs: 12 };
    const raw = JSON.stringify(envelope);
    const compressed = compressToolResult(raw, "code-execute", 60, 5);

    expect(compressed.content).not.toContain("Object(5 keys)");
    expect(compressed.content).toContain("Array(2)");
    expect(compressed.content).toContain("(exit 0)");
    expect(compressed.stored?.value).toBe(output);
  });

  // 2026-09-03: the JSON-object branch previously hard-capped 8 keys x 80
  // chars regardless of `budget` — a fetched http-get page (one giant `body`
  // string) rendered byte-identical output at every model tier. Live probe
  // measured 343 chars at both the 600-char local tier and the 4000-char
  // frontier tier. `budget` must move the output.
  it("scales the object-branch preview (key count + per-value slice) with budget, not a fixed 8x80", () => {
    const pageLike = JSON.stringify({ status: 200, statusText: "OK", body: "A".repeat(2_000_000) });

    const local = compressToolResult(pageLike, "http-get", 600, 3);
    const frontier = compressToolResult(pageLike, "http-get", 4000, 3);

    expect(local.content.length).toBeLessThan(frontier.content.length);
    expect(frontier.content).toContain("A".repeat(120)); // frontier's wider value slice fits well past 80 chars
  });
});
