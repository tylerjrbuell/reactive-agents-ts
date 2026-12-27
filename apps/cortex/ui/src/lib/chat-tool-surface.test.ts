import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  chatToolSurfaceAnnotationLabel,
  chatToolSurfaceAnnotationTone,
  chatToolSurfaceStatusLabel,
  chatToolSurfaceStatusTone,
  fetchChatToolSurface,
  filterChatToolSurfaceRows,
  formatChatToolSurfaceSummary,
  type ChatToolSurfaceRowWire,
  type ChatToolSurfaceWire,
} from "./chat-tool-surface.js";

const SAMPLE_ROWS: readonly ChatToolSurfaceRowWire[] = [
  {
    name: "file-read",
    source: "built-in",
    status: "active",
    effect: "read",
    reason: "Pinned upfront on iteration 0.",
    governingRule: { kind: "posture", label: "auto posture", settingsHref: "/settings?tab=trust" },
  },
  {
    name: "context7-docs/query-documentation-with-very-long-method-name",
    source: "mcp:context7-docs",
    status: "lazy",
    effect: "read",
    annotation: "readOnlyHint",
    reason: "hidden: listed in the tool index",
    governingRule: {
      kind: "mcp-trust-mode",
      label: "MCP trustMode: trust-hints",
      trustMode: "trust-hints",
      settingsHref: "/settings?tab=trust",
    },
  },
  {
    name: "github/delete-repository",
    source: "mcp:github",
    status: "excluded",
    effect: "destructive",
    annotation: "destructive",
    reason: "hidden: forbidden-by-contract",
    governingRule: {
      kind: "grant",
      label: "workspace grant · mcp:github:*",
      grantId: "01GRANT",
      scope: "workspace",
      settingsHref: "/settings?tab=trust",
    },
  },
  {
    name: "custom/unannotated-call",
    source: "mcp:custom",
    status: "owed",
    effect: "unknown",
    annotation: "unannotated",
    reason: "visible: required by task",
    governingRule: { kind: "posture", label: "auto posture" },
  },
];

describe("Chat Inspector Tool Surface helpers & wiring (#653)", () => {
  it("formats N active · M lazy summary (and includes owed count when non-zero)", () => {
    expect(formatChatToolSurfaceSummary({ active: 6, lazy: 4, owed: 0, excluded: 1 })).toBe("6 active · 4 lazy");
    expect(formatChatToolSurfaceSummary({ active: 6, lazy: 4, owed: 2, excluded: 1 })).toBe("6 active · 4 lazy · 2 owed");
  });

  it("maps status and annotation labels/tones accurately", () => {
    expect(chatToolSurfaceStatusLabel("active")).toBe("Active");
    expect(chatToolSurfaceStatusLabel("lazy")).toBe("Lazy");
    expect(chatToolSurfaceStatusLabel("owed")).toBe("Owed");
    expect(chatToolSurfaceStatusLabel("excluded")).toBe("Excluded");
    expect(chatToolSurfaceStatusTone("active")).toBe("ok");
    expect(chatToolSurfaceStatusTone("excluded")).toBe("warn");

    expect(chatToolSurfaceAnnotationLabel(SAMPLE_ROWS[1]!)).toBe("readOnlyHint");
    expect(chatToolSurfaceAnnotationTone(SAMPLE_ROWS[1]!)).toBe("ok");
    expect(chatToolSurfaceAnnotationLabel(SAMPLE_ROWS[2]!)).toBe("destructive");
    expect(chatToolSurfaceAnnotationTone(SAMPLE_ROWS[2]!)).toBe("bad");
    expect(chatToolSurfaceAnnotationLabel(SAMPLE_ROWS[3]!)).toBe("unannotated");
    expect(chatToolSurfaceAnnotationTone(SAMPLE_ROWS[3]!)).toBe("warn");
  });

  it("filters rows by status and query across name, source, annotation, and governing rule", () => {
    expect(filterChatToolSurfaceRows(SAMPLE_ROWS, { status: "lazy" })).toHaveLength(1);
    expect(filterChatToolSurfaceRows(SAMPLE_ROWS, { query: "context7-docs" })).toHaveLength(1);
    expect(filterChatToolSurfaceRows(SAMPLE_ROWS, { query: "readOnlyHint" })).toHaveLength(1);
    expect(filterChatToolSurfaceRows(SAMPLE_ROWS, { query: "workspace grant" })).toHaveLength(1);
    expect(filterChatToolSurfaceRows(SAMPLE_ROWS, { query: "unannotated" })).toHaveLength(1);
  });

  it("fetches /api/chat/sessions/:sessionId/tool-surface with optional runId", async () => {
    const payload: ChatToolSurfaceWire = {
      source: "session-config",
      posture: "auto",
      mcpAutoDefaultNote: "MCP read-only hints auto-run",
      counts: { active: 1, lazy: 1, owed: 1, excluded: 1 },
      rows: SAMPLE_ROWS,
    };
    const seenUrls: string[] = [];
    const mockFetch = (async (url: string | URL | Request) => {
      seenUrls.push(typeof url === "string" ? url : url.toString());
      return new Response(JSON.stringify(payload), { status: 200 });
    }) as typeof fetch;

    const res = await fetchChatToolSurface("sess-1", "run-9", mockFetch);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.surface.counts.active).toBe(1);
      expect(res.surface.mcpAutoDefaultNote).toBe("MCP read-only hints auto-run");
    }
    expect(seenUrls[0]).toContain("/api/chat/sessions/sess-1/tool-surface?runId=run-9");
  });

  it("wires the Tool Surface tab into ChatTraceDrawer.svelte", () => {
    const drawerSrc = readFileSync(
      resolve(import.meta.dir, "components/ChatTraceDrawer.svelte"),
      "utf8",
    );
    expect(drawerSrc).toContain('{ id: "surface", label: "Tool Surface" }');
    expect(drawerSrc).toContain("ChatToolSurface");
  });
});
