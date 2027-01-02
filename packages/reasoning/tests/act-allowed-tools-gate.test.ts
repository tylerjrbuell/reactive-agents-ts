import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { evaluateToolPolicy, toolPolicyFromInput } from "../src/kernel/capabilities/act/tool-observe.js";
import {
  connectedMcpServerPatterns,
  expandAllowedWithConnectedMcp,
  type LiveToolSource,
} from "../src/kernel/capabilities/act/live-tool-catalog.js";

function isToolBlocked(
  toolName: string,
  allowedTools: readonly string[],
  metaTools: ReadonlySet<string>,
): boolean {
  if (allowedTools.length === 0) return false;
  if (metaTools.has(toolName)) return false;
  return !allowedTools.includes(toolName);
}

const META = new Set(["final-answer", "task-complete", "brief", "pulse", "recall", "find", "context-status"]);

describe("act allowedTools gate", () => {
  it("blocks non-allowed user tools", () => {
    expect(isToolBlocked("web-search", ["crypto-price"], META)).toBe(true);
  });

  it("allows tools in allowedTools", () => {
    expect(isToolBlocked("crypto-price", ["crypto-price", "web-search"], META)).toBe(false);
  });

  it("never blocks meta-tools", () => {
    expect(isToolBlocked("final-answer", ["crypto-price"], META)).toBe(false);
    expect(isToolBlocked("recall", ["crypto-price"], META)).toBe(false);
  });

  it("blocks nothing when allowedTools is empty", () => {
    expect(isToolBlocked("anything", [], META)).toBe(false);
  });
});

// Canonical ToolService MCP state admission + <server>/* prefix globs.
describe("evaluateToolPolicy & toolPolicyFromInput — canonical ToolService MCP admission", () => {
  it("matches <server>/* prefix while blocking other servers", () => {
    expect(evaluateToolPolicy("demo-mcp/search", { allowedTools: ["demo-mcp/*"] })).toEqual({ blocked: false });
    const blocked = evaluateToolPolicy("other-mcp/delete", { allowedTools: ["demo-mcp/*"] });
    expect(blocked.blocked).toBe(true);
    if (blocked.blocked) expect(blocked.message).toContain("is not in allowedTools");
  });

  it("admits connected MCP server tools when load_mcp_server is in allowedTools", async () => {
    const toolService: LiveToolSource = {
      listTools: () => Effect.succeed([{ name: "demo-mcp/search" }, { name: "demo-mcp/get" }]),
      listMCPServers: () =>
        Effect.succeed([{ name: "demo-mcp", status: "connected", tools: ["search", "get"] }]),
    };

    const patterns = await Effect.runPromise(connectedMcpServerPatterns(toolService));
    const policy = toolPolicyFromInput({ allowedTools: ["file-read", "load_mcp_server"] }, undefined, patterns);
    expect(evaluateToolPolicy("demo-mcp/search", policy)).toEqual({ blocked: false });
    expect(evaluateToolPolicy("other-mcp/delete", policy).blocked).toBe(true);
  });

  it("does NOT admit tools for disconnected or errored MCP servers", async () => {
    const toolService: LiveToolSource = {
      listTools: () => Effect.succeed([]),
      listMCPServers: () =>
        Effect.succeed([
          { name: "demo-mcp", status: "disconnected", tools: [] },
          { name: "broken-mcp", status: "error", tools: [] },
        ]),
    };

    const patterns = await Effect.runPromise(connectedMcpServerPatterns(toolService));
    expect([...patterns]).toEqual([]);
    const policy = toolPolicyFromInput({ allowedTools: ["file-read", "load_mcp_server"] }, undefined, patterns);
    expect(evaluateToolPolicy("demo-mcp/search", policy).blocked).toBe(true);
    expect(evaluateToolPolicy("broken-mcp/ping", policy).blocked).toBe(true);
  });

  it("does NOT admit connected MCP server tools when load_mcp_server is NOT in allowedTools", async () => {
    const toolService: LiveToolSource = {
      listTools: () => Effect.succeed([{ name: "demo-mcp/search" }]),
      listMCPServers: () =>
        Effect.succeed([{ name: "demo-mcp", status: "connected", tools: ["search"] }]),
    };

    const patterns = await Effect.runPromise(connectedMcpServerPatterns(toolService));
    expect([...patterns]).toContain("demo-mcp/*");
    const policy = toolPolicyFromInput({ allowedTools: ["file-read"] }, undefined, patterns);
    expect(evaluateToolPolicy("demo-mcp/search", policy).blocked).toBe(true);
  });

  it("leaves undefined or empty allowedTools untouched", () => {
    const connected = new Set(["demo-mcp/*"]);
    expect(expandAllowedWithConnectedMcp(undefined, connected)).toBeUndefined();
    expect(expandAllowedWithConnectedMcp([], connected)).toEqual([]);
  });

  it("falls back to listTools({ source: 'mcp' }) when listMCPServers is absent on a minimal mock", async () => {
    const minimalMock: LiveToolSource = {
      listTools: () => Effect.succeed([{ name: "demo-mcp/search" }, { name: "demo-mcp/get" }]),
    };

    const patterns = await Effect.runPromise(connectedMcpServerPatterns(minimalMock));
    expect([...patterns]).toEqual(["demo-mcp/*"]);
    const policy = toolPolicyFromInput({ allowedTools: ["load_mcp_server"] }, undefined, patterns);
    expect(evaluateToolPolicy("demo-mcp/search", policy)).toEqual({ blocked: false });
  });

  it("admits <server>/* for live source:'mcp' proxy tools when listMCPServers() is empty (subagent proxy)", async () => {
    const proxyToolService: LiveToolSource = {
      listMCPServers: () => Effect.succeed([]),
      listTools: (filter) =>
        filter?.source === "mcp"
          ? Effect.succeed([{ name: "airbnb/airbnb_search" }])
          : Effect.succeed([]),
    };

    const patterns = await Effect.runPromise(connectedMcpServerPatterns(proxyToolService));
    expect([...patterns]).toEqual(["airbnb/*"]);
    const policy = toolPolicyFromInput({ allowedTools: ["file-read", "load_mcp_server"] }, undefined, patterns);
    expect(evaluateToolPolicy("airbnb/airbnb_search", policy)).toEqual({ blocked: false });
    expect(evaluateToolPolicy("other-mcp/search", policy).blocked).toBe(true);
  });

  it("excludes disconnected/errored servers in listMCPServers() even when stale tools appear in listTools({ source: 'mcp' })", async () => {
    const staleToolService: LiveToolSource = {
      listMCPServers: () =>
        Effect.succeed([
          { name: "demo-mcp", status: "disconnected", tools: [] },
          { name: "broken-mcp", status: "error", tools: [] },
          { name: "live-mcp", status: "connected", tools: ["ping"] },
        ]),
      listTools: () =>
        Effect.succeed([
          { name: "demo-mcp/search" },
          { name: "broken-mcp/ping" },
          { name: "live-mcp/ping" },
          { name: "proxy-mcp/lookup" },
        ]),
    };

    const patterns = await Effect.runPromise(connectedMcpServerPatterns(staleToolService));
    expect([...patterns].sort()).toEqual(["live-mcp/*", "proxy-mcp/*"]);
    const policy = toolPolicyFromInput({ allowedTools: ["load_mcp_server"] }, undefined, patterns);
    expect(evaluateToolPolicy("demo-mcp/search", policy).blocked).toBe(true);
    expect(evaluateToolPolicy("broken-mcp/ping", policy).blocked).toBe(true);
    expect(evaluateToolPolicy("live-mcp/ping", policy)).toEqual({ blocked: false });
    expect(evaluateToolPolicy("proxy-mcp/lookup", policy)).toEqual({ blocked: false });
  });

  it("never leaks sibling MCP servers when allowedTools declares an explicit MCP scope (<server>/* or <server>/<tool>)", async () => {
    const multiServerToolService: LiveToolSource = {
      listMCPServers: () =>
        Effect.succeed([
          { name: "airbnb", status: "connected", tools: ["airbnb_search", "airbnb_delete"] },
          { name: "github", status: "connected", tools: ["list_issues"] },
          { name: "umami", status: "connected", tools: ["get_website_metrics"] },
        ]),
      listTools: () =>
        Effect.succeed([
          { name: "airbnb/airbnb_search" },
          { name: "airbnb/airbnb_delete" },
          { name: "github/list_issues" },
          { name: "umami/get_website_metrics" },
        ]),
    };

    const patterns = await Effect.runPromise(connectedMcpServerPatterns(multiServerToolService));
    expect([...patterns].sort()).toEqual(["airbnb/*", "github/*", "umami/*"]);

    // Scoped to airbnb/* + load_mcp_server: must NOT leak github/* or umami/*
    const serverScoped = expandAllowedWithConnectedMcp(
      ["file-read", "load_mcp_server", "airbnb/*"],
      patterns,
    );
    expect(serverScoped).toEqual(["file-read", "load_mcp_server", "airbnb/*"]);
    const serverPolicy = toolPolicyFromInput(
      { allowedTools: ["file-read", "load_mcp_server", "airbnb/*"] },
      undefined,
      patterns,
    );
    expect(evaluateToolPolicy("airbnb/airbnb_search", serverPolicy)).toEqual({ blocked: false });
    expect(evaluateToolPolicy("github/list_issues", serverPolicy).blocked).toBe(true);
    expect(evaluateToolPolicy("umami/get_website_metrics", serverPolicy).blocked).toBe(true);

    // Scoped to a single tool airbnb/airbnb_search + load_mcp_server: must NOT widen to airbnb/* or sibling servers
    const toolScoped = expandAllowedWithConnectedMcp(
      ["load_mcp_server", "airbnb/airbnb_search"],
      patterns,
    );
    expect(toolScoped).toEqual(["load_mcp_server", "airbnb/airbnb_search"]);
    const toolPolicy = toolPolicyFromInput(
      { allowedTools: ["load_mcp_server", "airbnb/airbnb_search"] },
      undefined,
      patterns,
    );
    expect(evaluateToolPolicy("airbnb/airbnb_search", toolPolicy)).toEqual({ blocked: false });
    expect(evaluateToolPolicy("airbnb/airbnb_delete", toolPolicy).blocked).toBe(true);
    expect(evaluateToolPolicy("github/list_issues", toolPolicy).blocked).toBe(true);
  });
});
