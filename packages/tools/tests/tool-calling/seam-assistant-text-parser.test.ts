// Run: bun test packages/tools/tests/tool-calling/seam-assistant-text-parser.test.ts --timeout 15000
//
// Direct-import seam pin for the ONE assistant-text tool-call parser and its
// ONE argument grammar (canonical tool-call extraction D1). The strategy-level
// corpus lives in text-call-corpus.test.ts; this file pins the parser's own
// contract: result union, provenance, tier order, the embedded-form risk gate
// and the argument grammar arms.
import { describe, it, expect } from "bun:test";
import { parseAssistantToolCalls, parseCallArgs } from "../../src/tool-calling/index.js";
import type { ResolverToolHint } from "../../src/tool-calling/types.js";

const surface: readonly ResolverToolHint[] = [
  { name: "file-read", paramNames: ["path", "encoding"], requiredParams: ["path"], riskLevel: "medium" },
  { name: "get-time", paramNames: ["timezone"], requiredParams: [], riskLevel: "low" },
  { name: "web-search", paramNames: ["query", "maxResults"], requiredParams: ["query"], riskLevel: "medium" },
];
const fileRead = surface[0]!;
const fence = (lang: string, body: string): string => "```" + lang + "\n" + body + "\n```";

describe("parseAssistantToolCalls — result union", () => {
  it("none for an ordinary reply", () => {
    expect(parseAssistantToolCalls("The mean is 21.83.", surface)).toEqual({ _tag: "none" });
  });

  it("none on an empty surface (names resolve only against the surface)", () => {
    expect(parseAssistantToolCalls(fence("js", 'file-read("x")'), [])._tag).toBe("none");
  });

  it("parsed calls carry provenance: source, dialect, tier, argParse, span, form", () => {
    const content = "Reading it now.\n" + fence("javascript", 'fileRead({ path: "data.csv" })');
    const r = parseAssistantToolCalls(content, surface);
    expect(r._tag).toBe("parsed");
    if (r._tag !== "parsed") return;
    const call = r.calls[0]!;
    expect(call.name).toBe("file-read");
    expect(call.arguments).toEqual({ path: "data.csv" });
    expect(call.extraction).toMatchObject({
      source: "text",
      dialect: "call",
      tier: "call-form",
      argParse: "lenient-json",
      form: "standalone",
    });
    expect(content.slice(call.extraction.span.start, call.extraction.span.end)).toBe('fileRead({ path: "data.csv" })');
  });

  it("unparseable names the tool and carries a reason", () => {
    const r = parseAssistantToolCalls(fence("js", "file-read({ path: dataPath })"), surface);
    expect(r._tag).toBe("unparseable");
    if (r._tag === "unparseable") {
      expect(r.names).toEqual(["file-read"]);
      expect(r.reason.length).toBeGreaterThan(0);
    }
  });

  it("a call-shaped reply that matches no tier is unparseable (shape fallback)", () => {
    const r = parseAssistantToolCalls('{"name":"book_flight","arguments":{"to":"NYC"}}', surface);
    expect(r).toEqual({ _tag: "unparseable", names: ["book_flight"], reason: expect.any(String) });
  });
});

describe("parseAssistantToolCalls — tiers", () => {
  it("taught markup wins over everything else", () => {
    const content = "<tool_use>\ntool: file-read\npath: data.csv\n</tool_use>\n" + fence("js", 'web-search(query: "x")');
    const r = parseAssistantToolCalls(content, surface);
    expect(r._tag).toBe("parsed");
    if (r._tag === "parsed") {
      expect(r.calls.map((c) => c.name)).toEqual(["file-read"]);
      expect(r.calls[0]!.extraction.tier).toBe("taught-markup");
    }
  });

  it("an unknown name in a wrapped taught block is unparseable, not dropped", () => {
    const r = parseAssistantToolCalls("<tool_use>\ntool: rm-rf\npath: /\n</tool_use>", surface);
    expect(r._tag).toBe("unparseable");
  });

  it("CLI form is schema-anchored and tagged cli-form", () => {
    const r = parseAssistantToolCalls(fence("bash", "web-search --query 'xrp price' --max-results 3"), surface);
    expect(r._tag).toBe("parsed");
    if (r._tag === "parsed") {
      expect(r.calls[0]!.arguments).toEqual({ query: "xrp price", maxResults: "3" });
      expect(r.calls[0]!.extraction.tier).toBe("cli-form");
    }
  });

  it("CLI form inside a non-shell fence is not read", () => {
    expect(parseAssistantToolCalls(fence("python", "file-read data.csv"), surface)._tag).toBe("none");
  });

  it("a code identifier never resolves by semantic guessing (requests.get is not a tool)", () => {
    const http: readonly ResolverToolHint[] = [{ name: "http-get", paramNames: ["url"], requiredParams: ["url"] }];
    expect(parseAssistantToolCalls(fence("python", 'r = requests.get("https://x.dev")'), http)._tag).toBe("none");
  });
});

describe("parseAssistantToolCalls — embedded form risk gate (D7c)", () => {
  it("an embedded call to a low-risk tool executes, tagged embedded", () => {
    const r = parseAssistantToolCalls(fence("js", 'const t = getTime({ timezone: "UTC" });'), surface);
    expect(r._tag).toBe("parsed");
    if (r._tag === "parsed") {
      expect(r.calls[0]!.name).toBe("get-time");
      expect(r.calls[0]!.extraction.form).toBe("embedded");
    }
  });

  it("an embedded call to a non-low-risk tool is unparseable", () => {
    const r = parseAssistantToolCalls(fence("js", 'const d = await fileRead("data.csv");'), surface);
    expect(r._tag).toBe("unparseable");
  });

  it("the refusal names the exact standalone call (canonical name, JSON args) when args parse", () => {
    const r = parseAssistantToolCalls(fence("js", 'const x = fileRead("/abs/a.txt", "utf-8");'), surface);
    expect(r).toEqual({
      _tag: "unparseable",
      names: ["file-read"],
      reason: 'the call is embedded in an expression; call it on its own: file-read {"path":"/abs/a.txt","encoding":"utf-8"}',
    });
  });

  it("the refusal hint round-trips: the call it names parses as a call (N6)", () => {
    const r = parseAssistantToolCalls(fence("js", 'const x = fileRead("/abs/a.txt", "utf-8");'), surface);
    expect(r._tag).toBe("unparseable");
    if (r._tag !== "unparseable") return;
    const hinted = r.reason.split("call it on its own: ")[1]!;
    for (const reply of [hinted, `Reading the file.\n${hinted}`, fence("", hinted)]) {
      const p = parseAssistantToolCalls(reply, surface);
      expect(p._tag).toBe("parsed");
      if (p._tag === "parsed") {
        expect(p.calls[0]!.name).toBe("file-read");
        expect(p.calls[0]!.arguments).toEqual({ path: "/abs/a.txt", encoding: "utf-8" });
      }
    }
    const http: readonly ResolverToolHint[] = [{ name: "http-get", paramNames: ["url"], requiredParams: ["url"] }];
    const bare = parseAssistantToolCalls('http-get {"url":"https://jsonplaceholder.typicode.com/posts?userId=3"}', http);
    expect(bare._tag).toBe("parsed");
    if (bare._tag === "parsed") expect(bare.calls[0]!.arguments).toEqual({ url: "https://jsonplaceholder.typicode.com/posts?userId=3" });
    expect(parseAssistantToolCalls('see config {"a":1}', http)._tag).toBe("none");
  });

  it("a missing riskLevel counts as not-low", () => {
    const bare: readonly ResolverToolHint[] = [{ name: "get-time", paramNames: ["timezone"] }];
    expect(parseAssistantToolCalls(fence("js", 'const t = getTime({ timezone: "UTC" });'), bare)._tag).toBe("unparseable");
  });
});

// The embedded-call rule reads the DECLARED effect first (`toolEffect(def)`):
// read-only runs whatever the risk level, a declared writer never runs, and
// only an undeclared effect falls back to `riskLevel: "low"`. MCP tools carry
// `read` only when classifyMCPToolMutation trusted a readOnlyHint (fail closed).
describe("parseAssistantToolCalls — embedded calls by declared effect", () => {
  const effects: readonly ResolverToolHint[] = [
    { name: "file-read", paramNames: ["path"], requiredParams: ["path"], riskLevel: "medium", effect: "read" },
    { name: "file-write", paramNames: ["path", "content"], requiredParams: ["path", "content"], riskLevel: "low", effect: "write" },
    // An MCP tool whose server sent no trusted readOnlyHint: effect "unknown", no riskLevel.
    { name: "search-notes", paramNames: ["query"], requiredParams: ["query"], effect: "unknown" },
  ];

  it("a read-only tool's embedded call runs, whatever its risk level", () => {
    const r = parseAssistantToolCalls(fence("ts", 'const c = await fileRead({ path: "/abs/a.ts" });'), effects);
    expect(r._tag).toBe("parsed");
    if (r._tag === "parsed") {
      expect(r.calls[0]!.arguments).toEqual({ path: "/abs/a.ts" });
      expect(r.calls[0]!.extraction.form).toBe("embedded");
    }
  });

  it("a declared writer's embedded call is refused, even at riskLevel low", () => {
    const r = parseAssistantToolCalls(fence("ts", 'const w = fileWrite({ path: "/abs/o.txt", content: "x" });'), effects);
    expect(r._tag).toBe("unparseable");
    if (r._tag === "unparseable") expect(r.reason).toContain("embedded in an expression");
  });

  it("an MCP tool with no trusted read-only hint (effect unknown) is refused", () => {
    const r = parseAssistantToolCalls(fence("ts", 'const n = search-notes {\n  query: "x"\n}'), effects);
    expect(r._tag).toBe("unparseable");
  });
});

// cogito:8b (v0.19 idle turns) prints a multi-line object after the name, in
// any fence language; HEAD read it as prose, so it could pass as an answer.
describe("parseAssistantToolCalls — multi-line `name {object}`", () => {
  it("(a) a fenced standalone multi-line object is one call, tagged name-json", () => {
    for (const body of [
      'file-read {\n  path: "/abs/a.ts"\n}',
      '// Reading the file\nfile-read {\n  "path": "/abs/a.ts",\n  "encoding": "utf-8"\n}',
    ]) {
      for (const lang of ["typescript", "javascript", "bash"]) {
        const content = "I'll read it:\n\n" + fence(lang, body) + "\n\nThen I'll analyze it.";
        const r = parseAssistantToolCalls(content, surface);
        expect(r._tag).toBe("parsed");
        if (r._tag !== "parsed") continue;
        expect(r.calls).toHaveLength(1);
        expect(r.calls[0]!.name).toBe("file-read");
        expect(r.calls[0]!.arguments.path).toBe("/abs/a.ts");
        expect(r.calls[0]!.extraction).toMatchObject({ dialect: "name-json", tier: "call-form", form: "standalone" });
        const span = r.calls[0]!.extraction.span;
        expect(content.slice(span.start, span.end).startsWith("file-read {")).toBe(true);
        expect(content.slice(span.start, span.end).endsWith("}")).toBe(true);
      }
    }
  });

  it("(b) the same shape with a name not offered is no call", () => {
    expect(parseAssistantToolCalls(fence("typescript", 'shell-exec {\n  cmd: "ls"\n}'), surface)._tag).toBe("none");
  });

  it("(c) a multi-line object in an assignment is embedded (refusal policy unchanged)", () => {
    const r = parseAssistantToolCalls(fence("typescript", 'const x = file-read {\n  path: "/abs/a.ts"\n};'), surface);
    expect(r).toEqual({
      _tag: "unparseable",
      names: ["file-read"],
      reason: 'the call is embedded in an expression; call it on its own: file-read {"path":"/abs/a.ts"}',
    });
  });

  it("prose before the name is not a call", () => {
    expect(parseAssistantToolCalls('I would call file-read {\n  path: "/abs/a.ts"\n}', surface)._tag).toBe("none");
  });

  it("an object followed by more code on its closing line is not a call", () => {
    expect(parseAssistantToolCalls(fence("ts", 'file-read {\n  path: "/abs/a.ts"\n}.then(done)'), surface)._tag).toBe("none");
  });
});

describe("parseAssistantToolCalls — alternative calls run none", () => {
  it("(d) `A`, `# or`, `B` in one fence recovers no call and is unparseable", () => {
    for (const sep of ["# or", "or", "// Alternatively:", "Or, to read the other one:"]) {
      const r = parseAssistantToolCalls(fence("bash", `file-read ./a.txt\n${sep}\nfile-read ./b.txt`), surface);
      expect(r).toEqual({ _tag: "unparseable", names: ["file-read"], reason: expect.stringContaining("alternative") });
    }
  });

  it("alternatives across call forms and tools are refused too", () => {
    const r = parseAssistantToolCalls(fence("ts", 'fileRead("/a")\n// or\nwebSearch("a")'), surface);
    expect(r._tag).toBe("unparseable");
    if (r._tag === "unparseable") expect(r.names).toEqual(["file-read", "web-search"]);
  });

  it("(e) two calls without an alternative line still both run", () => {
    const r = parseAssistantToolCalls(fence("bash", "file-read ./a.txt\nfile-read ./b.txt"), surface);
    expect(r._tag).toBe("parsed");
    if (r._tag === "parsed") expect(r.calls.map((c) => c.arguments.path)).toEqual(["./a.txt", "./b.txt"]);
  });

  it("an `or` line between two fenced calls offers alternatives too", () => {
    const r = parseAssistantToolCalls(fence("bash", "file-read ./a.txt") + "\nor\n" + fence("bash", "file-read ./b.txt"), surface);
    expect(r._tag).toBe("unparseable");
  });

  it("two fenced calls with ordinary prose between both run", () => {
    const r = parseAssistantToolCalls(fence("bash", "file-read ./a.txt") + "\nThen the second file:\n" + fence("bash", "file-read ./b.txt"), surface);
    expect(r._tag).toBe("parsed");
  });

  it("(e) single-line name-json and positional forms are unchanged", () => {
    const one = parseAssistantToolCalls(fence("", 'file-read {"path":"/abs/a.ts"}'), surface);
    expect(one._tag).toBe("parsed");
    if (one._tag === "parsed") expect(one.calls[0]!.extraction.dialect).toBe("name-json");
    const pos = parseAssistantToolCalls(fence("bash", "file-read ./notes.txt"), surface);
    expect(pos._tag).toBe("parsed");
    if (pos._tag === "parsed") expect(pos.calls[0]!.extraction.tier).toBe("cli-form");
  });
});

describe("parseCallArgs — the one argument grammar", () => {
  const cases: [string, string, Record<string, unknown>, string][] = [
    ["empty", "", {}, "empty"],
    ["JSON object", '{"path":"a.txt"}', { path: "a.txt" }, "json"],
    ["lenient: unquoted keys, single quotes, trailing comma", "{ path: 'a.txt', encoding: 'utf-8', }", { path: "a.txt", encoding: "utf-8" }, "lenient-json"],
    ["key: value pairs", 'path: "a.txt", encoding: "utf-8"', { path: "a.txt", encoding: "utf-8" }, "key-value"],
    ["key=value pairs with typed literals", "query=\"x\", maxResults=3", { query: "x", maxResults: 3 }, "key-value"],
    ["single positional to the sole required param", '"a.txt"', { path: "a.txt" }, "positional"],
  ];
  for (const [label, raw, args, argParse] of cases) {
    it(label, () => expect(parseCallArgs(raw, fileRead)).toEqual({ _tag: "ok", args, argParse }));
  }

  const rejects: [string, string][] = [
    ["method-call expression value", "{ path: name.toString() }"],
    ["bare identifier value", "path: dataPath"],
    ["bare identifier positional", "dataPath"],
    ["template with interpolation", "`${dir}/a.txt`"],
    ["concatenation", '"data/" + name'],
    ["more positionals than declared params", '"a.txt", "utf-8", 3'],
    ["a non-literal among several positionals", '"a.txt", enc.toString()'],
    ["a positional colliding with a named arg", '"a.txt", "utf-8", encoding: "ascii"'],
  ];
  for (const [label, raw] of rejects) {
    it(`unparseable: ${label}`, () => expect(parseCallArgs(raw, fileRead)._tag).toBe("unparseable"));
  }
});

describe("parseCallArgs — several positionals bind in declared order", () => {
  it("two literal positionals bind to paramNames in order", () => {
    expect(parseCallArgs('"/abs/a.txt", "utf-8"', fileRead)).toEqual({
      _tag: "ok",
      args: { path: "/abs/a.txt", encoding: "utf-8" },
      argParse: "positional",
    });
  });

  it("positionals then a named arg for a later param", () => {
    const search = surface[2]!;
    expect(parseCallArgs('"xrp", maxResults: 3', search)).toEqual({
      _tag: "ok",
      args: { query: "xrp", maxResults: 3 },
      argParse: "positional",
    });
  });

  it("a surplus trailing positional is refused when only [path] is declared", () => {
    const pathOnly: ResolverToolHint = { name: "file-read", paramNames: ["path"], requiredParams: ["path"] };
    expect(parseCallArgs('"/abs/a.txt", "utf-8"', pathOnly)._tag).toBe("unparseable");
  });

  it("a required param left unbound is refused", () => {
    const write: ResolverToolHint = {
      name: "file-write", paramNames: ["path", "mode", "content"], requiredParams: ["path", "content"],
    };
    expect(parseCallArgs('"/abs/a.txt", "w"', write)._tag).toBe("unparseable");
  });

  it("several positionals are refused when the surface declares no param names", () => {
    const anonymous: ResolverToolHint = { name: "file-read" };
    expect(parseCallArgs('"/abs/a.txt", "utf-8"', anonymous)._tag).toBe("unparseable");
  });
});
