// Run: bun test packages/reasoning/tests/kernel/reason/tool-index-text.test.ts --timeout 20000
//
// The tool index text (tool-index-disclosure.ts): one line per tool the
// schema allocator presents as `index`. A tool with a schema on the wire never
// gets a line (the 2026-08-19 double-payment fix: name and parameters were sent
// twice, once as prose and once as the schema). Since 2026-12-01 the caller
// passes the allocation's index tools; there is no promotion path here.
import { describe, it, expect } from "bun:test";
import { buildToolIndexText } from "../../../src/kernel/capabilities/reason/think.js";
import type { ToolSchema } from "../../../src/kernel/capabilities/attend/tool-formatting.js";

function tool(name: string, description: string, scope?: "harness"): ToolSchema {
  return {
    name,
    description,
    parameters: [{ name: "query", type: "string", description: "", required: true }],
    ...(scope ? { scope } : {}),
  };
}

describe("buildToolIndexText", () => {
  it("returns empty string when nothing is indexed", () => {
    expect(buildToolIndexText([])).toBe("");
  });

  it("one line per indexed tool: name and the first sentence of its description", () => {
    const text = buildToolIndexText([tool("a", "Does A. More detail."), tool("b", "Does B.")]);
    expect(text).toContain("call one by name");
    expect(text).toContain("- a: Does A.");
    expect(text).not.toContain("More detail");
    expect(text).toContain("- b: Does B.");
  });

  it("never lists a harness tool (its own offer rule hides it)", () => {
    expect(buildToolIndexText([tool("recall", "Read a stored result.", "harness")])).toBe("");
  });

  it("a cap lists the first tools and counts the rest; discover-tools is named only when registered", () => {
    const listed = [tool("a", "Does A."), tool("b", "Does B."), tool("c", "Does C."), tool("d", "Does D.")];
    const plain = buildToolIndexText(listed, 2);
    expect(plain).toContain("- a: Does A.");
    expect(plain).not.toContain("- c:");
    expect(plain).toContain("2 additional tool(s)");
    expect(plain).not.toContain("discover-tools");
    expect(buildToolIndexText(listed, 2, true)).toContain("call discover-tools with a query");
  });

  it("a cap at or above the indexed count adds no overflow note", () => {
    expect(buildToolIndexText([tool("a", "Does A.")], 5)).not.toContain("additional");
  });
});
