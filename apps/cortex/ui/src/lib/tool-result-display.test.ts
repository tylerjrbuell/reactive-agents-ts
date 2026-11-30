import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { reactLoopOf } from "@reactive-agents/ui-core";
import { renderComponent } from "./components/kit/test-render.js";
import { argsLine, loopArgs, resultLine, splitToolName, stripResultWrapper, withCleanResults } from "./tool-result-display.js";

const WRAPPED = "[reactive-agents-docs/search_docs result — compressed preview]\n5 result(s) for serve over MCP\n  1. Serve\n  ...3 more";

describe("stripResultWrapper", () => {
  it("removes the compressed-preview header and the trailing hints", () => {
    const out = stripResultWrapper(WRAPPED);
    expect(out).not.toContain("compressed preview");
    expect(out.startsWith("5 result(s) for serve over MCP")).toBe(true);
  });
  it("removes the STORED header, the Type line and recall hints", () => {
    const text = '[STORED: _tool_result_1 | web-search]\nType: Array(2) | Schema: title\nPreview (first 2 of 2):\n  1. a\n  — full data is stored. Use recall("_tool_result_1").';
    expect(stripResultWrapper(text)).toBe("Preview (first 2 of 2):\n  1. a");
  });
  it("leaves an unwrapped result alone", () => {
    expect(stripResultWrapper("plain output")).toBe("plain output");
  });
});

describe("resultLine", () => {
  it("shows markdown as one plain line and caps it", () => {
    expect(resultLine("# MCP tools\n\n> Connect an agent\n- first")).toBe("MCP tools Connect an agent first");
    expect(resultLine("x".repeat(300), 20).length).toBe(20);
  });
});

describe("args and names", () => {
  it("shows key=value pairs, not JSON braces, and truncates", () => {
    expect(loopArgs({ query: "serve over MCP" })).toBe('query="serve over MCP"');
    expect(argsLine({ a: "x".repeat(200) }, (t) => t, 30).endsWith("…")).toBe(true);
  });
  it("splits the MCP server prefix", () => {
    expect(splitToolName("reactive-agents-docs/search_docs")).toEqual({ server: "reactive-agents-docs", tool: "search_docs" });
    expect(splitToolName("web-search")).toEqual({ tool: "web-search" });
  });
});

describe("loop row rendering", () => {
  it("separates name, muted args and duration, and shows the unwrapped result", async () => {
    const loop = reactLoopOf({
      steps: [],
      calls: withCleanResults(
        [{ id: "a", name: "reactive-agents-docs/search_docs", status: "done" as const, iteration: 1, args: { query: "serve over MCP" }, result: WRAPPED, durationMs: 234 }],
        true,
      ),
      ended: false,
      describeArgs: loopArgs,
    });
    const html = await renderComponent(join(import.meta.dir, "components/strategy/ReactLoopRows.svelte"), { loop });
    expect(html).toContain('class="server');
    expect(html).toContain("reactive-agents-docs/");
    expect(html).toContain("search_docs");
    expect(html).not.toContain("({");
    expect(html).not.toMatch(/\)\s*<span[^>]*dur/);
    expect(html).toContain("234ms");
    expect(html).toContain("5 result(s) for serve over MCP");
    expect(html).not.toContain("compressed preview");
  });
});
