import { describe, expect, test } from "bun:test";
import { pickerCount, pickerRows, setToolsSelected } from "./mcp-tool-picker.js";
import type { AttachServer } from "./mcp-attach.js";
import { mcpAvailableCount, mcpServerMode } from "./tool-selection.js";

const many = (n: number) => Array.from({ length: n }, (_, i) => ({ toolName: `notion/tool-${i}`, description: i === 3 ? "Search pages by title" : `does thing ${i}` }));
const notion: AttachServer = { serverId: "n1", name: "notion", tools: many(77), config: { readOnly: ["tool-1"] } };
const server = { serverId: "n1", tools: notion.tools.map((t) => t.toolName) };
const none = { tools: [] as string[], mcpServerIds: [] as string[] };

describe("pickerRows", () => {
  test("every tool with bare name, description, checked state and read-only hint", () => {
    const cfg = { tools: ["notion/tool-1"], mcpServerIds: ["n1"] };
    const rows = pickerRows(cfg, notion, "");
    expect(rows).toHaveLength(77);
    expect(rows[1]).toEqual({ toolName: "notion/tool-1", bare: "tool-1", description: "does thing 1", on: true, readOnly: true });
    expect(rows[0]?.on).toBe(false);
  });
  test("search matches name or description, case-insensitively", () => {
    expect(pickerRows(none, notion, "tool-7").map((r) => r.bare)).toEqual(["tool-7", "tool-70", "tool-71", "tool-72", "tool-73", "tool-74", "tool-75", "tool-76"]);
    expect(pickerRows(none, notion, "SEARCH PAGES").map((r) => r.bare)).toEqual(["tool-3"]);
  });
});

describe("pickerCount", () => {
  test("'3 of 77' when granular, all when whole, none when off", () => {
    expect(pickerCount({ tools: ["notion/tool-1", "notion/tool-2", "notion/tool-3"], mcpServerIds: ["n1"] }, notion)).toBe("3 of 77");
    expect(pickerCount({ tools: [], mcpServerIds: ["n1"] }, notion)).toBe("77 of 77");
    expect(pickerCount(none, notion)).toBe("0 of 77");
  });
});

describe("setToolsSelected (select all / none in view)", () => {
  test("select all in view on an unattached server attaches it with just those tools", () => {
    const view = ["notion/tool-3", "notion/tool-4"];
    const next = setToolsSelected(none, server, view, true);
    expect(next).toEqual({ tools: view, mcpServerIds: ["n1"] });
    expect(mcpServerMode(next, server)).toBe("subset");
    expect(mcpAvailableCount(next, server)).toBe(2);
  });
  test("adds to an existing subset, keeping other servers' names", () => {
    const cfg = { tools: ["files/read", "notion/tool-1"], mcpServerIds: ["f1", "n1"] };
    const next = setToolsSelected(cfg, server, ["notion/tool-2"], true);
    expect(next.tools).toEqual(["files/read", "notion/tool-1", "notion/tool-2"]);
    expect(next.mcpServerIds).toEqual(["f1", "n1"]);
  });
  test("selecting every tool collapses to a whole-server attach", () => {
    expect(setToolsSelected(none, server, server.tools, true)).toEqual({ tools: [], mcpServerIds: ["n1"] });
  });
  test("select none in view removes just those; emptying detaches the server", () => {
    const cfg = { tools: ["notion/tool-1", "notion/tool-2"], mcpServerIds: ["n1"] };
    expect(setToolsSelected(cfg, server, ["notion/tool-2"], false)).toEqual({ tools: ["notion/tool-1"], mcpServerIds: ["n1"] });
    expect(setToolsSelected(cfg, server, server.tools, false)).toEqual({ tools: [], mcpServerIds: [] });
  });
  test("select none from a whole-server attach leaves the other tools named", () => {
    const next = setToolsSelected({ tools: [], mcpServerIds: ["n1"] }, server, ["notion/tool-0"], false);
    expect(next.tools).toHaveLength(76);
    expect(next.tools).not.toContain("notion/tool-0");
  });
});
