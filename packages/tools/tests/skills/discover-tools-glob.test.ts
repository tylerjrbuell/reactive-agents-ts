// discover-tools `names: ["<server>/*"]` prefix-matches every tool of that server.
import { describe, it, expect } from "bun:test";
import { Effect, Ref } from "effect";
import { makeDiscoverToolsHandler, type DiscoverableTool } from "../../src/skills/discover-tools.js";

const tool = (name: string): DiscoverableTool => ({
  name,
  description: `Tool ${name}.`,
  parameters: [{ name: "q", type: "string", required: false }],
});
const CATALOG = [tool("demo-mcp/search"), tool("demo-mcp/list"), tool("other-mcp/delete"), tool("file-write")];

async function byNames(names: string[]): Promise<string> {
  const discoveredRef = await Effect.runPromise(Ref.make(new Set<string>()));
  const handler = makeDiscoverToolsHandler({ getAllToolDefinitions: () => CATALOG, discoveredRef });
  return String(await Effect.runPromise(handler({ names })));
}

describe("discover-tools names glob", () => {
  it("'demo-mcp/*' matches that server's tools only", async () => {
    const out = await byNames(["demo-mcp/*"]);
    expect(out).toContain("demo-mcp/search");
    expect(out).toContain("demo-mcp/list");
    expect(out).not.toContain("other-mcp/delete");
    expect(out).not.toContain("No tools matched");
  });

  it("is case-sensitive", async () => {
    expect(await byNames(["Demo-MCP/*"])).toContain("No tools matched");
  });

  it("exact names still work", async () => {
    const out = await byNames(["file-write"]);
    expect(out).toContain("file-write");
    expect(out).not.toContain("demo-mcp/search");
  });
});
