/**
 * mock-notion-mcp.ts: a local stdio MCP server that serves the REAL Notion MCP
 * tool schemas (recorded in Cortex's MCP tool cache, exported to
 * ../fixtures/notion-tools.json) with no network and no external writes.
 *
 * - tools/list: the recorded tools (all 77, or the subset in MOCK_NOTION_TOOLS,
 *   comma-separated bare names such as "notion-create-pages").
 * - tools/call: validates the arguments against the recorded JSON Schema with
 *   Zod-style messages like the real server ("pages.0: Unrecognized key:
 *   \"title\""), returned as JSON-RPC error -32602; valid calls get a canned
 *   success with a fake page id and URL.
 * - Every call is appended to MOCK_LOG (JSONL) when set.
 *
 * Usage: bun mock-notion-mcp.ts   (spoken to over stdin/stdout, newline-delimited JSON-RPC)
 */
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Schema = { [k: string]: Json };

interface RecordedTool {
  readonly tool_name: string;
  readonly description: string;
  readonly input_schema_json: string;
}

const here = dirname(fileURLToPath(import.meta.url));
const recorded = JSON.parse(readFileSync(join(here, "..", "fixtures", "notion-tools.json"), "utf8")) as RecordedTool[];
const only = process.env.MOCK_NOTION_TOOLS?.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
const tools = recorded
  .map((t) => ({
    name: t.tool_name.replace(/^notion\//, ""),
    description: t.description,
    inputSchema: JSON.parse(t.input_schema_json) as Schema,
  }))
  .filter((t) => only === undefined || only.includes(t.name));
const byName = new Map(tools.map((t) => [t.name, t] as const));
const logPath = process.env.MOCK_LOG;

const typeOf = (v: unknown): string =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "number" && Number.isInteger(v) ? "integer" : typeof v;

const matchesType = (want: string, v: unknown): boolean => {
  const got = typeOf(v);
  if (want === got) return true;
  if (want === "number" && got === "integer") return true;
  return false;
};

const fmt = (path: readonly (string | number)[]): string => (path.length === 0 ? "(root)" : path.join("."));

const isSchema = (v: Json | undefined): v is Schema => typeof v === "object" && v !== null && !Array.isArray(v);

/** Validate `v` against `s`; push Zod-style issue strings. */
function validate(s: Schema, v: unknown, path: (string | number)[], issues: string[]): void {
  const anyOf = s.anyOf ?? s.oneOf;
  if (Array.isArray(anyOf)) {
    const ok = anyOf.some((branch) => {
      if (!isSchema(branch)) return false;
      const sub: string[] = [];
      validate(branch, v, path, sub);
      return sub.length === 0;
    });
    if (!ok) issues.push(`${fmt(path)}: Invalid input`);
    return;
  }
  const type = s.type;
  if (typeof type === "string" && !matchesType(type, v)) {
    issues.push(`${fmt(path)}: Invalid input: expected ${type}, received ${v === undefined ? "undefined" : typeOf(v)}`);
    return;
  }
  if (Array.isArray(s.enum) && !s.enum.some((e) => e === v)) {
    issues.push(`${fmt(path)}: Invalid option: expected one of ${s.enum.map((e) => JSON.stringify(e)).join("|")}`);
    return;
  }
  if (typeOf(v) === "object") {
    const obj = v as Record<string, unknown>;
    const props = isSchema(s.properties) ? s.properties : {};
    const required = Array.isArray(s.required) ? s.required.filter((r): r is string => typeof r === "string") : [];
    for (const r of required) {
      if (obj[r] === undefined) issues.push(`${fmt([...path, r])}: Invalid input: expected ${isSchema(props[r]) && typeof props[r].type === "string" ? props[r].type : "value"}, received undefined`);
    }
    for (const [k, val] of Object.entries(obj)) {
      const ps = props[k];
      if (isSchema(ps)) validate(ps, val, [...path, k], issues);
      else if (s.additionalProperties === false) issues.push(`${fmt(path)}: Unrecognized key: "${k}"`);
      else if (isSchema(s.additionalProperties)) validate(s.additionalProperties, val, [...path, k], issues);
    }
  }
  if (Array.isArray(v) && isSchema(s.items)) {
    const items = s.items;
    v.forEach((item, i) => validate(items, item, [...path, i], issues));
  }
}

let pageCounter = 0;

function callTool(name: string, args: Record<string, unknown>): { ok: true; text: string } | { ok: false; message: string } {
  const tool = byName.get(name);
  if (tool === undefined) return { ok: false, message: `Tool ${name} not found` };
  const issues: string[] = [];
  validate(tool.inputSchema, args, [], issues);
  if (issues.length > 0) {
    return { ok: false, message: `Input validation error: Invalid arguments for tool ${name}: ${issues.slice(0, 4).join(", ")}` };
  }
  if (name === "notion-create-pages") {
    const pages = (args.pages as unknown[]).map(() => {
      pageCounter += 1;
      const id = `mock-page-${process.pid}-${pageCounter}`;
      return { id, url: `https://www.notion.so/${id}`, properties: {} };
    });
    return { ok: true, text: JSON.stringify({ pages }) };
  }
  if (name === "notion-search") {
    return { ok: true, text: JSON.stringify({ results: [], type: "workspace_search" }) };
  }
  return { ok: true, text: JSON.stringify({ ok: true, tool: name, note: "mock success" }) };
}

const send = (msg: unknown): void => {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
};

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (line.trim().length === 0) return;
  let req: { id?: number | string; method?: string; params?: Record<string, unknown> };
  try {
    req = JSON.parse(line) as typeof req;
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: (params?.protocolVersion as string | undefined) ?? "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "mock-notion", version: "0.0.1" },
      },
    });
    return;
  }
  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools } });
    return;
  }
  if (method === "tools/call") {
    const name = String(params?.name ?? "");
    const args = (params?.arguments ?? {}) as Record<string, unknown>;
    const r = callTool(name, args);
    if (logPath) appendFileSync(logPath, `${JSON.stringify({ ts: Date.now(), name, args, ok: r.ok, message: r.ok ? undefined : r.message })}\n`);
    if (r.ok) send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: r.text }] } });
    else send({ jsonrpc: "2.0", id, error: { code: -32602, message: r.message } });
    return;
  }
  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (id !== undefined && method !== undefined && !method.startsWith("notifications/")) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
