/**
 * Shared by the HTTP seeds (`seed-http.ts`, `seed-studio-http.ts`): a JSON client for the running demo Cortex and
 * the four demo MCP servers. Two connect (a local fake over stdio, `fake-mcp.ts`), one fails and one HTTP server
 * wants an OAuth sign-in (`fake-oauth-mcp.ts`, a loopback stub started by `demo-server.ts`). No credentials, no network.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { demoOAuthEndpoint } from "./fake-oauth-mcp.js";

export type DemoApi = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: Record<string, unknown> }>;

/** A JSON client for the demo Cortex at `base`. */
export const demoApi = (base: string): DemoApi => async (method, path, body) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    const parsed: unknown = text ? JSON.parse(text) : {};
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
  } catch {
    /* not JSON: the status carries the answer */
  }
  return { status: res.status, json };
};

/** Saves the four demo MCP servers and refreshes each one's tool list. Returns each server's id by name. */
export async function seedMcpServers(api: DemoApi, demoDir: string, out: Record<string, string>): Promise<Map<string, string>> {
  mkdirSync(join(demoDir, "mcp"), { recursive: true });
  const fakeSource = await Bun.file(new URL("./fake-mcp.ts", import.meta.url)).text();
  writeFileSync(join(demoDir, "mcp", "mcp-server.ts"), fakeSource);
  const mcp = [
    { name: "docs", transport: "stdio", command: "bun", args: [join(demoDir, "mcp", "mcp-server.ts"), "docs"] },
    { name: "issues", transport: "stdio", command: "bun", args: [join(demoDir, "mcp", "mcp-server.ts"), "issues"] },
    { name: "billing", transport: "stdio", command: "bun", args: [join(demoDir, "mcp", "mcp-server.ts"), "fail"] },
    // OAuth-protected HTTP server (loopback stub started by demo-server.ts): Refresh records "Sign-in required".
    { name: "wiki", transport: "streamable-http", endpoint: demoOAuthEndpoint() },
  ];
  const ids = new Map<string, string>();
  for (const cfg of mcp) {
    const created = await api("POST", "/api/mcp-servers", cfg);
    const serverId = String(created.json["serverId"]);
    ids.set(cfg.name, serverId);
    const refreshed = await api("POST", `/api/mcp-servers/${serverId}/refresh-tools`);
    out[`mcp:${cfg.name}`] = String(refreshed.status);
  }
  return ids;
}
