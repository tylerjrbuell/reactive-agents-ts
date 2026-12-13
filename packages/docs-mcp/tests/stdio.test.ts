import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client, type CallToolResult } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { loadBundledContent } from "../src/content.js";
import { TOOL_NAMES } from "../src/server.js";

const PKG_DIR = resolve(import.meta.dir, "..");
const version = (JSON.parse(readFileSync(resolve(PKG_DIR, "package.json"), "utf8")) as { version: string }).version;

let client: Client;

// The published shape: `bun run build` (content bundle + tsup), then the `dist/cli.js` bin under Node.
beforeAll(async () => {
  const build = spawnSync("bun", ["run", "build"], { cwd: PKG_DIR, encoding: "utf8" });
  if (build.status !== 0) throw new Error(`build failed:\n${build.stdout}\n${build.stderr}`);
  client = new Client({ name: "docs-mcp-stdio-test", version: "0.0.0" }, { versionNegotiation: { mode: "auto" } });
  await client.connect(new StdioClientTransport({ command: "node", args: [resolve(PKG_DIR, "dist/cli.js")], cwd: PKG_DIR, stderr: "pipe" }));
}, 60_000);

afterAll(async () => {
  await client?.close();
});

describe("built bin over stdio (Node)", () => {
  test("--version prints the bundled version", () => {
    const r = spawnSync("node", [resolve(PKG_DIR, "dist/cli.js"), "--version"], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(version);
  });

  test("loadBundledContent reads generated/content.json from src (repo layout)", async () => {
    const loaded = await loadBundledContent();
    expect(loaded._tag).toBe("Ok");
    if (loaded._tag === "Ok") expect(loaded.bundle.version).toBe(version);
  });

  test("serves the bundled content, pinned to the package version", async () => {
    expect(client.getServerVersion()?.version).toBe(version);
    const discovered = client.getDiscoverResult();
    expect(discovered?.supportedVersions).toContain("2026-07-28");
    expect(discovered?.cacheScope).toBe("public");
    expect(discovered?.ttlMs).toBe(3_600_000);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
    const hit = (await client.callTool({ name: "search_docs", arguments: { query: "withMCP", limit: 3 } })) as CallToolResult;
    const ids = (hit.structuredContent as { results: { id: string }[] }).results.map((h) => h.id);
    expect(ids).toContain("guides/tools/mcp-tools");
    const v = (await client.callTool({ name: "version", arguments: {} })) as CallToolResult;
    expect((v.structuredContent as { version: string }).version).toBe(version);
  });

  test("stdout carries only JSON-RPC messages, also after a junk line, a tool error and an unknown tool", () => {
    const input = [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } },
      }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      "this line is not JSON",
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_doc", arguments: { path: "../../etc/passwd" } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "no_such_tool", arguments: {} } }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "search_docs", arguments: { query: "withMCP" } } }),
      "",
    ].join("\n");
    const r = spawnSync("node", [resolve(PKG_DIR, "dist/cli.js")], { input, encoding: "utf8", timeout: 20_000 });
    const lines = r.stdout.split("\n").filter((l) => l.trim() !== "");
    const messages = lines.map((l): { jsonrpc?: string; id?: number } => {
      try {
        return JSON.parse(l) as { jsonrpc?: string; id?: number };
      } catch {
        return {};
      }
    });
    expect(messages.filter((m) => m.jsonrpc !== "2.0")).toEqual([]);
    expect(messages.map((m) => m.id).filter((id) => id !== undefined).sort()).toEqual([1, 2, 3, 4]);
  });
});
