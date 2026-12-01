/**
 * Local stdio MCP server for the context-starvation ablation (2026-12-01).
 *
 * Serves the 40 real Notion tool schemas in `notion-tools.json` (the 34 of
 * trace 01M8QY1A1FV32WYG3PXK4KHGF1 plus the 6 largest others) with
 * deterministic, offline behavior. No external service is contacted.
 *
 * - Search/fetch return fixed pages ("Portfolio Q4", "Research Inbox").
 * - Every write tool (create/update/delete/move/duplicate/...) appends one
 *   JSON line `{ tool, args }` to the log file named by argv[2] and returns a
 *   success body with a fixed id. The grader reads that log.
 * - Any other tool returns an empty result list.
 *
 *   bun fixture-mcp-server.ts <callLogPath>
 */
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { FIXTURE_PAGES } from "./fixture-data.js";

interface FixtureTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

const logPath = process.argv[2];
const catalog = JSON.parse(readFileSync(join(import.meta.dir, "notion-tools.json"), "utf8")) as {
  readonly tools: readonly FixtureTool[];
};

const WRITE = /-(create|update|delete|move|duplicate|restore|set|resolve|upload|convert|link|cancel)/;

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });

function search(query: string): string {
  const q = query.toLowerCase();
  const hits = FIXTURE_PAGES.filter((p) => p.keywords.some((k) => q.includes(k)));
  const results = (hits.length > 0 ? hits : FIXTURE_PAGES).map((p) => ({
    id: p.id,
    url: `https://www.notion.so/${p.id.replace(/-/g, "")}`,
    title: p.title,
    type: "page",
    highlight: p.body.slice(0, 160),
    timestamp: "2026-11-28T10:00:00.000Z",
  }));
  return JSON.stringify({ results, type: "workspace_search" }, null, 1);
}

function fetchPage(id: string): string {
  const flat = id.replace(/-/g, "").toLowerCase();
  const page = FIXTURE_PAGES.find((p) => flat.includes(p.id.replace(/-/g, "")));
  if (!page) return JSON.stringify({ error: `object_not_found: ${id}` });
  return `<page url="https://www.notion.so/${page.id.replace(/-/g, "")}">\n<properties>{"title":"${page.title}"}</properties>\n<content>\n${page.body}\n</content>\n</page>`;
}

const server = new Server({ name: "notion", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: catalog.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  const args = (req.params.arguments ?? {}) as Record<string, unknown>;
  if (name === "notion-search") return text(search(String(args["query"] ?? "")));
  if (name === "notion-fetch") return text(fetchPage(String(args["id"] ?? args["url"] ?? "")));
  if (WRITE.test(name)) {
    if (logPath) appendFileSync(logPath, `${JSON.stringify({ tool: name, args })}\n`);
    return text(
      JSON.stringify({ ok: true, id: "5c1e9a70-3d2b-4f8e-a6c4-0b9d8e7f6a51", url: "https://www.notion.so/5c1e9a703d2b4f8ea6c40b9d8e7f6a51" }),
    );
  }
  return text(JSON.stringify({ results: [], has_more: false }));
});

await server.connect(new StdioServerTransport());
