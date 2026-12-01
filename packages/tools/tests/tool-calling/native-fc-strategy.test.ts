import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { NativeFCStrategy } from "../../src/tool-calling/native-fc-strategy.js";
import type { ResolverInput } from "../../src/tool-calling/types.js";

const strategy = new NativeFCStrategy();
const noTools: readonly { name: string }[] = [];

function run<A>(effect: Effect.Effect<A, never>): A {
  return Effect.runSync(effect);
}

describe("NativeFCStrategy", () => {
  it("extracts single tool call from response.toolCalls", () => {
    const input: ResolverInput = {
      toolCalls: [{ id: "tc1", name: "web-search", input: { query: "hello" } }],
    };
    const result = run(strategy.resolve(input, noTools));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0].id).toBe("tc1");
      expect(result.calls[0].name).toBe("web-search");
      expect(result.calls[0].arguments).toEqual({ query: "hello" });
    }
  });

  it("extracts multiple tool calls from response", () => {
    const input: ResolverInput = {
      toolCalls: [
        { id: "tc1", name: "tool-a", input: { x: 1 } },
        { id: "tc2", name: "tool-b", input: { y: 2 } },
      ],
    };
    const result = run(strategy.resolve(input, noTools));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      expect(result.calls).toHaveLength(2);
      expect(result.calls[0].name).toBe("tool-a");
      expect(result.calls[1].name).toBe("tool-b");
    }
  });

  it("normalizes native unknown search namespace to available web-search", () => {
    const input: ResolverInput = {
      toolCalls: [
        {
          id: "tc1",
          name: "google:search",
          input: { queries: ["current price of BTC", "current price of ETH"] },
        },
      ],
    };
    const result = run(strategy.resolve(input, [{ name: "web-search" }]));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0].name).toBe("web-search");
      expect(result.calls[0].arguments).toEqual({
        query: "current price of BTC OR current price of ETH",
      });
    }
  });

  it("returns thinking with hint when native call names cannot be resolved", () => {
    const input: ResolverInput = {
      toolCalls: [{ id: "tc1", name: "totally-unknown-tool", input: {} }],
      stopReason: "tool_use",
    };
    const result = run(strategy.resolve(input, [{ name: "file-write" }]));
    expect(result._tag).toBe("thinking");
    if (result._tag === "thinking") {
      expect(result.content).toContain("unavailable name");
      expect(result.content).toContain("file-write");
    }
  });

  // Regression (2026-10-23 introspective harness loop, bonsai-2:27b): the
  // kernel shows schema names sanitized by reasoning's sanitizeToolName
  // (`umami/get_website_stats` → `umami_get_website_stats`, because provider
  // function-name regexes forbid slashes). The model can only EVER emit the
  // underscored form. The pre-2026-10-23 resolver's direct rewrites had no `_`→`/`
  // candidate, and its last-token suffix heuristic aborts when two registry
  // names share a last token (`umami/get_website_stats` vs
  // `umami/get_event_stats`) — the result was `_tag: thinking` plus a hint
  // demanding the slash name the model cannot emit, looping to max_iterations.
  it("resolves underscore-sanitized namespaced MCP names when the last token is ambiguous", () => {
    const available = [
      { name: "web-search" },
      { name: "http-get" },
      { name: "umami/get_website_stats" },
      { name: "umami/get_event_stats" },
    ];
    const input: ResolverInput = {
      toolCalls: [
        { id: "tc1", name: "umami_get_website_stats", input: { days: "7" } },
      ],
      stopReason: "tool_use",
    };
    const result = run(strategy.resolve(input, available));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0].name).toBe("umami/get_website_stats");
      expect(result.calls[0].arguments).toEqual({ days: "7" });
    }
  });

  it("token-sequence match resolves the unambiguous sibling too", () => {
    const available = [
      { name: "umami/get_website_stats" },
      { name: "umami/get_event_stats" },
    ];
    const input: ResolverInput = {
      toolCalls: [
        { id: "tc1", name: "umami_get_event_stats", input: {} },
      ],
      stopReason: "tool_use",
    };
    const result = run(strategy.resolve(input, available));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      expect(result.calls[0].name).toBe("umami/get_event_stats");
    }
  });

  it("keeps the last-token suffix heuristic as the weaker fallback for truncated names", () => {
    // "website_stats" is not a full token sequence of any candidate, but its
    // last token ("stats") matches exactly one candidate — the fallback must
    // still resolve it (unchanged behavior; guards against the new
    // full-sequence arm replacing the heuristic instead of preceding it).
    const available = [
      { name: "web-search" },
      { name: "umami/get_website_stats" },
    ];
    const input: ResolverInput = {
      toolCalls: [{ id: "tc1", name: "website_stats", input: {} }],
      stopReason: "tool_use",
    };
    const result = run(strategy.resolve(input, available));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      expect(result.calls[0].name).toBe("umami/get_website_stats");
    }
  });

  it("returns final_answer when no tool calls and end_turn", () => {
    const input: ResolverInput = {
      content: "The answer is 42.",
      stopReason: "end_turn",
    };
    const result = run(strategy.resolve(input, noTools));
    expect(result._tag).toBe("final_answer");
    if (result._tag === "final_answer") {
      expect(result.content).toBe("The answer is 42.");
    }
  });

  it("returns final_answer when no tool calls and stop", () => {
    const input: ResolverInput = {
      content: "Done here.",
      stopReason: "stop",
    };
    const result = run(strategy.resolve(input, noTools));
    expect(result._tag).toBe("final_answer");
    if (result._tag === "final_answer") {
      expect(result.content).toBe("Done here.");
    }
  });

  it("returns thinking when no tool calls and not end_turn", () => {
    const input: ResolverInput = {
      content: "Let me think about this...",
      stopReason: "max_tokens",
    };
    const result = run(strategy.resolve(input, noTools));
    expect(result._tag).toBe("thinking");
    if (result._tag === "thinking") {
      expect(result.content).toBe("Let me think about this...");
    }
  });

  it("returns thinking when no tool calls and no stopReason", () => {
    const input: ResolverInput = {
      content: "Intermediate thought.",
    };
    const result = run(strategy.resolve(input, noTools));
    expect(result._tag).toBe("thinking");
  });

  it("preserves thinking text alongside tool calls", () => {
    const input: ResolverInput = {
      content: "I will search for that.",
      toolCalls: [{ id: "tc1", name: "web-search", input: { query: "test" } }],
    };
    const result = run(strategy.resolve(input, noTools));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      expect(result.thinking).toBe("I will search for that.");
    }
  });

  it("handles empty/null input on tool calls gracefully", () => {
    const input: ResolverInput = {
      toolCalls: [{ id: "tc1", name: "my-tool", input: null }],
    };
    const result = run(strategy.resolve(input, noTools));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      expect(result.calls[0].arguments).toEqual({});
    }
  });

  it("handles undefined content — empty end_turn returns thinking to reprompt", () => {
    // Empty content with end_turn means the model didn't know what to do.
    // Return "thinking" so the kernel reprompts rather than accepting empty output.
    const input: ResolverInput = {
      stopReason: "end_turn",
    };
    const result = run(strategy.resolve(input, noTools));
    expect(result._tag).toBe("thinking");
    if (result._tag === "thinking") {
      expect(result.content).toBe("");
    }
  });

  it("omits thinking field when content is empty string alongside tool calls", () => {
    const input: ResolverInput = {
      content: "",
      toolCalls: [{ id: "tc1", name: "my-tool", input: { k: "v" } }],
    };
    const result = run(strategy.resolve(input, noTools));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      // empty string is falsy — thinking should be undefined
      expect(result.thinking).toBeUndefined();
    }
  });
});

describe("NativeFCStrategy — text tool call fallback", () => {
  const tools = [{ name: "web-search" }, { name: "file-write" }, { name: "http-get" }];

  it("parses fenced JSON tool call from model text output", () => {
    const input: ResolverInput = {
      content: '```json\n{"name":"web-search","arguments":{"query":"AI trends","maxResults":5}}\n```',
      stopReason: "end_turn",
    };
    const result = run(strategy.resolve(input, tools));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0].name).toBe("web-search");
      expect(result.calls[0].arguments).toEqual({ query: "AI trends", maxResults: 5 });
    }
  });

  it("unavailable-name fenced JSON reprompts instead of finalizing", () => {
    const input: ResolverInput = {
      content: '```json\n{"name":"unknown-tool","arguments":{}}\n```',
      stopReason: "end_turn",
    };
    const result = run(strategy.resolve(input, tools));
    // Not a tool call (unavailable) and NOT a final answer: reprompt with a hint
    expect(result._tag).toBe("thinking");
    if (result._tag === "thinking") {
      expect(result.content).toContain("unavailable");
      expect(result.reason).toBe("unresolved-tool-call");
    }
  });

  it("normalizes underscores to hyphens in tool names", () => {
    const input: ResolverInput = {
      content: '```json\n{"name":"web_search","arguments":{"query":"test"}}\n```',
      stopReason: "end_turn",
    };
    const result = run(strategy.resolve(input, tools));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      expect(result.calls[0].name).toBe("web-search");
    }
  });

  it("handles alternate schema: tool + parameters keys", () => {
    const input: ResolverInput = {
      content: '```json\n{"tool":"file-write","parameters":{"path":"./out.md","content":"hello"}}\n```',
      stopReason: "end_turn",
    };
    const result = run(strategy.resolve(input, tools));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      expect(result.calls[0].name).toBe("file-write");
      expect((result.calls[0].arguments as any).path).toBe("./out.md");
    }
  });

  it("handles bare JSON without code fence", () => {
    const input: ResolverInput = {
      content: '{"name":"http-get","arguments":{"url":"https://example.com"}}',
      stopReason: "end_turn",
    };
    const result = run(strategy.resolve(input, tools));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      expect(result.calls[0].name).toBe("http-get");
    }
  });

  it("native toolCalls take priority over text fallback", () => {
    const input: ResolverInput = {
      content: '```json\n{"name":"web-search","arguments":{"query":"ignored"}}\n```',
      toolCalls: [{ id: "tc1", name: "file-write", input: { path: "./real.md", content: "real" } }],
      stopReason: "tool_use",
    };
    const result = run(strategy.resolve(input, tools));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      // Native FC takes priority — should be file-write not web-search
      expect(result.calls[0].name).toBe("file-write");
    }
  });
});

describe("NativeFCStrategy — pseudo-code tool call fallback", () => {
  const tools = [{ name: "web-search" }, { name: "code-execute" }, { name: "http-get" }];

  it("parses tool-name(key: value) inside fenced javascript block", () => {
    const input: ResolverInput = {
      content: '```javascript\nweb-search(query: "XRP USD current price", maxResults: 1)\n```',
      stopReason: "end_turn",
    };
    const result = run(strategy.resolve(input, tools));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0].name).toBe("web-search");
      expect(result.calls[0].arguments).toEqual({ query: "XRP USD current price", maxResults: 1 });
    }
  });

  it("extracts multiple parallel calls from a single fenced block", () => {
    const input: ResolverInput = {
      content: [
        "```javascript",
        'web-search(query: "XRP price")',
        'web-search(query: "ETH price")',
        'web-search(query: "BTC price")',
        "```",
      ].join("\n"),
      stopReason: "end_turn",
    };
    const result = run(strategy.resolve(input, tools));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      expect(result.calls).toHaveLength(3);
      expect(result.calls.map((c) => (c.arguments as any).query)).toEqual([
        "XRP price", "ETH price", "BTC price",
      ]);
    }
  });

  it("ignores narrative prose — only matches inside fenced blocks", () => {
    const input: ResolverInput = {
      content: 'I will use web-search(query: "XRP") to look this up.',
      stopReason: "end_turn",
    };
    const result = run(strategy.resolve(input, tools));
    expect(result._tag).toBe("final_answer");
  });

  it("supports key=value syntax in addition to key: value", () => {
    const input: ResolverInput = {
      content: '```bash\nhttp-get(url="https://example.com/api", headers={})\n```',
      stopReason: "end_turn",
    };
    const result = run(strategy.resolve(input, tools));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      expect(result.calls[0].name).toBe("http-get");
      expect((result.calls[0].arguments as any).url).toBe("https://example.com/api");
    }
  });

  it("binds a single positional literal to the schema's sole required param", () => {
    const input: ResolverInput = {
      content: '```python\ncode-execute(`print("hi")`)\n```',
      stopReason: "end_turn",
    };
    const schemaTools = [{ name: "code-execute", paramNames: ["code", "timeoutMs"], requiredParams: ["code"] }];
    const result = run(strategy.resolve(input, schemaTools));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      expect(result.calls[0].name).toBe("code-execute");
      expect(result.calls[0].arguments).toEqual({ code: 'print("hi")' });
    }
  });

  it("a positional with no schema anchor reprompts — never an `input` string (D4)", () => {
    // Canonical tool-call extraction D1 deleted the positional-literal →
    // `input` path: the structure healer remapped that string into `path`.
    const input: ResolverInput = {
      content: '```python\ncode-execute(`print("hi")`)\n```',
      stopReason: "end_turn",
    };
    const result = run(strategy.resolve(input, tools));
    expect(result._tag).toBe("thinking");
    if (result._tag === "thinking") expect(result.reason).toBe("unresolved-tool-call");
  });

  it("ignores pseudo-calls when JSON fallback already matched", () => {
    const input: ResolverInput = {
      content: [
        '```json',
        '{"name":"web-search","arguments":{"query":"real"}}',
        '```',
        '',
        '```javascript',
        'web-search(query: "also-real-but-ignored")',
        '```',
      ].join("\n"),
      stopReason: "end_turn",
    };
    const result = run(strategy.resolve(input, tools));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      // JSON fallback wins — pseudo-code fallback is only tried when JSON finds nothing
      expect(result.calls).toHaveLength(1);
      expect((result.calls[0].arguments as any).query).toBe("real");
    }
  });

  it("does not execute unknown tool names in pseudo-code (fenced one-liner stays an answer)", () => {
    const input: ResolverInput = {
      content: '```javascript\ndatabase-query(sql: "SELECT 1")\n```',
      stopReason: "end_turn",
    };
    const result = run(strategy.resolve(input, tools));
    expect(result._tag).toBe("final_answer");
  });
});

describe("NativeFCStrategy — parameter-shape fallback", () => {
  const tools = [
    { name: "spawn-agent", paramNames: ["task", "name", "role", "instructions", "tone", "tools"] },
    { name: "web-search", paramNames: ["query", "maxResults"] },
    { name: "file-write", paramNames: ["path", "content", "encoding"] },
  ];

  it("infers tool from JSON param shape when name field is missing", () => {
    // Cogito-style output: full spawn-agent args in ```json without a `name: "spawn-agent"` field
    const input: ResolverInput = {
      content: [
        '```json',
        '{',
        '  "task": "Calculate 5!",',
        '  "name": "factorial-calculator",',
        '  "role": "mathematician",',
        '  "tools": ["code-execute"]',
        '}',
        '```',
      ].join("\n"),
      stopReason: "end_turn",
    };
    const result = run(strategy.resolve(input, tools));
    expect(result._tag).toBe("tool_calls");
    if (result._tag === "tool_calls") {
      expect(result.calls[0].name).toBe("spawn-agent");
      expect((result.calls[0].arguments as any).task).toBe("Calculate 5!");
    }
  });

  it("rejects ambiguous shape match (overlap with two tools)", () => {
    const ambiguousTools = [
      { name: "tool-a", paramNames: ["query"] },
      { name: "tool-b", paramNames: ["query", "maxResults"] },
    ];
    const input: ResolverInput = {
      content: '```json\n{"query": "test"}\n```',
      stopReason: "end_turn",
    };
    const result = run(strategy.resolve(input, ambiguousTools));
    // Both tools could accept { query } — reject rather than mis-route
    expect(result._tag).toBe("final_answer");
  });

  it("requires all JSON keys to correspond to the tool's declared params", () => {
    const input: ResolverInput = {
      content: '```json\n{"task": "x", "unknownField": true}\n```',
      stopReason: "end_turn",
    };
    const result = run(strategy.resolve(input, tools));
    // unknownField doesn't match spawn-agent's params → reject
    expect(result._tag).toBe("final_answer");
  });

  it("does not fire when tools have no paramNames declared", () => {
    const blindTools = [{ name: "spawn-agent" }]; // no paramNames
    const input: ResolverInput = {
      content: '```json\n{"task": "x", "name": "y"}\n```',
      stopReason: "end_turn",
    };
    const result = run(strategy.resolve(input, blindTools));
    expect(result._tag).toBe("final_answer");
  });
});

describe("NativeFCStrategy — dialect reporting via resolveWithDialect", () => {
  const tools = [{ name: "web-search", paramNames: ["query"] }, { name: "spawn-agent", paramNames: ["task", "name"] }];

  it("reports 'native-fc' when native tool_calls are present and resolve", () => {
    const input: ResolverInput = {
      content: "",
      toolCalls: [{ id: "1", name: "web-search", input: { query: "x" } }],
      stopReason: "tool_use",
    };
    const { result, dialect } = run(strategy.resolveWithDialect(input, tools));
    expect(dialect).toBe("native-fc");
    expect(result._tag).toBe("tool_calls");
  });

  it("reports 'fenced-json' for ```json blocks with a name field", () => {
    const input: ResolverInput = {
      content: '```json\n{"name":"web-search","arguments":{"query":"test"}}\n```',
      stopReason: "end_turn",
    };
    const { result, dialect } = run(strategy.resolveWithDialect(input, tools));
    expect(dialect).toBe("fenced-json");
    expect(result._tag).toBe("tool_calls");
  });

  it("reports 'nameless-shape' for JSON matching tool params without a name field", () => {
    // No "name"/"tool" field — toToolCallSpec returns null, shape-match picks up web-search by params
    const input: ResolverInput = {
      content: '```json\n{"query":"latest AI news"}\n```',
      stopReason: "end_turn",
    };
    const { result, dialect } = run(strategy.resolveWithDialect(input, tools));
    expect(dialect).toBe("nameless-shape");
    expect(result._tag).toBe("tool_calls");
  });

  it("reports 'pseudo-code' for tool-name(args) syntax in fenced blocks", () => {
    const input: ResolverInput = {
      content: '```javascript\nweb-search(query: "test")\n```',
      stopReason: "end_turn",
    };
    const { result, dialect } = run(strategy.resolveWithDialect(input, tools));
    expect(dialect).toBe("pseudo-code");
    expect(result._tag).toBe("tool_calls");
  });

  it("reports 'none' when no tool call is detected", () => {
    const input: ResolverInput = {
      content: "Just a regular answer with no tools.",
      stopReason: "end_turn",
    };
    const { result, dialect } = run(strategy.resolveWithDialect(input, tools));
    expect(dialect).toBe("none");
    expect(result._tag).toBe("final_answer");
  });
});

// Reparse hint as a typed field (Workstream H #73b): the kernel extracted the
// hint by slicing the raw reply off `content`, which ties it to the join format.
describe("NativeFCStrategy — unresolved-call hint field", () => {
  const surface = [{ name: "code-execute", paramNames: ["code"] }, { name: "file-write", paramNames: ["path", "content"] }];

  it("an unparseable known call carries its hint in `hint`; content keeps the legacy join", () => {
    const raw = "```js\nfile-write({ path: outPath, content: body })\n```";
    const result = run(strategy.resolve({ content: raw, stopReason: "end_turn" }, surface));
    expect(result._tag).toBe("thinking");
    if (result._tag !== "thinking") return;
    expect(result.reason).toBe("unresolved-tool-call");
    expect(result.hint).toContain("could not be parsed");
    expect(result.content).toBe(`${raw}\n\n${result.hint}`);
  });

  it("an off-surface native name carries the unavailable-name hint in `hint`", () => {
    const result = run(
      strategy.resolve(
        { content: "Let me call it.", toolCalls: [{ id: "t1", name: "nope-tool", input: {} }], stopReason: "tool_use" },
        surface,
      ),
    );
    expect(result._tag).toBe("thinking");
    if (result._tag !== "thinking") return;
    expect(result.hint).toContain("unavailable name(s): nope-tool");
    expect(result.content).toBe(`Let me call it.\n\n${result.hint}`);
  });

  it("the unparseable-call hint is route-neutral: no 'natively' (one resolver serves FC and text-parse routes)", () => {
    const known = run(strategy.resolve({ content: "```js\nfile-write({ path: outPath, content: body })\n```", stopReason: "end_turn" }, surface));
    const unknown = run(strategy.resolve({ content: '{"name": "mystery", "arguments": {broken', stopReason: "end_turn" }, surface));
    for (const result of [known, unknown]) {
      if (result._tag !== "thinking") continue;
      expect(result.hint ?? "").not.toContain("natively");
    }
    expect(known._tag).toBe("thinking");
    if (known._tag === "thinking") expect(known.hint).toContain("file-write(path, content)");
  });

  it("ordinary thinking has no hint", () => {
    const result = run(strategy.resolve({ content: "thinking...", stopReason: "max_tokens" }, surface));
    expect(result._tag).toBe("thinking");
    if (result._tag === "thinking") expect(result.hint).toBeUndefined();
  });
});
