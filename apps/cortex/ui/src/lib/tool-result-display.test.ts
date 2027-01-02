import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { reactLoopOf } from "@reactive-agents/ui-core";
import { renderComponent } from "./components/kit/test-render.js";
import { argsLine, loopArgs, resultLine, splitToolName, stripResultWrapper, withCleanResults } from "./tool-result-display.js";

const WRAPPED = "[reactive-agents-docs/search_docs result — compressed preview]\n5 result(s) for serve over MCP\n  1. Serve\n  ...3 more";
/** What the kernel's `oversizeNotice` gives for a large result when `file-read` and `recall` are both callable (head shortened). */
const NOTICE =
  '[docs/search_docs result: 80086 bytes, too large to show here (preview only). Saved in full as .rax/runs/01RUN/_tool_result_1.txt.]\nRead it with file-read({"path":".rax/runs/01RUN/_tool_result_1.txt"}) or recall({"key": "_tool_result_1", "full": true}).\nIt starts: # Serve over MCP Use recall("k") to read it. id, … row ro';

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
  it("shows an oversize notice as the start of the result and its size", () => {
    expect(stripResultWrapper(NOTICE)).toBe('# Serve over MCP Use recall("k") to read it. id, … row ro… (80,086 bytes in full)');
    const recallOnly =
      '[web-search result: 9001 bytes, too large to show here (preview only). Saved in full as _tool_result_1.]\nRead it with recall({"key": "_tool_result_1", "full": true}).\nIt starts: 1. a, …';
    expect(stripResultWrapper(recallOnly)).toBe("1. a, … (9,001 bytes in full)");
  });
  it("drops the notice's read line when a cap cut it", () => {
    expect(stripResultWrapper(NOTICE.slice(0, NOTICE.indexOf("or recall")))).toBe("… (80,086 bytes in full)");
  });
  it("leaves output that only quotes a notice alone", () => {
    expect(stripResultWrapper(`log:\n${NOTICE}`)).toBe(`log:\n${NOTICE}`);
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
  it("keeps an underscore inside a name and drops emphasis markers", () => {
    expect(resultLine("called search_docs: __done__ with _tool_result_1 and *OUT_1*")).toBe(
      "called search_docs: done with tool_result_1 and OUT_1",
    );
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

  it("shows an oversize notice without the kernel's lines", async () => {
    const calls = withCleanResults([{ id: "a", name: "docs/search_docs", status: "done" as const, iteration: 1, args: {}, result: NOTICE, durationMs: 1 }], true);
    const html = await renderComponent(join(import.meta.dir, "components/strategy/ReactLoopRows.svelte"), { loop: reactLoopOf({ steps: [], calls, ended: false }) });
    expect(html).toContain("Serve over MCP");
    expect(html).toContain("(80,086 bytes in full)");
    for (const leak of ["too large to show here", "Saved in full", "Read it with", "It starts:", ".rax/"]) expect(html).not.toContain(leak);
  });

  it("P2-4: renders clean subagent summary in ReactLoopRows instead of raw childId JSON inline", async () => {
    const rawSpawn = JSON.stringify({
      childId: "child-abc12345",
      name: "Docs Researcher",
      status: "running",
      next: "wait",
    });
    const loop = reactLoopOf({
      steps: [],
      calls: [
        {
          id: "sp-1",
          name: "spawn-agent",
          status: "done" as const,
          iteration: 1,
          args: { name: "Docs Researcher", background: true },
          result: rawSpawn,
          durationMs: 42,
        },
      ],
      ended: false,
      describeArgs: loopArgs,
    });
    const html = await renderComponent(join(import.meta.dir, "components/strategy/ReactLoopRows.svelte"), { loop });
    expect(html).toContain("Docs Researcher · running in background");
    // Raw JSON is folded inside an optional <details> toggle, not rendered bare inline
    expect(html).toContain("<details");
    expect(html).toMatch(/<details[^>]*>[\s\S]*childId[\s\S]*<\/details>/);
    const outsideDetails = html.replace(/<details[\s\S]*?<\/details>/g, "");
    expect(outsideDetails).not.toContain('"childId"');
  });
});
