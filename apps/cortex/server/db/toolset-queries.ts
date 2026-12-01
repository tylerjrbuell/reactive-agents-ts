import { BUILTIN_SHELL_PRESETS, BUILTIN_TOOLSET_ALIASES, BUILTIN_TOOL_NAMES } from "@reactive-agents/tools";
import { mcpSelectionOf, mcpServerNameOf, staleMcpTools, type McpServerInfo } from "../services/mcp-selection.js";
import type { openDatabase } from "./schema.js";

/** The Cortex database handle, typed from the module that opens it (no new `bun:sqlite` import; see check-cortex-compliance.sh). */
export type CortexDb = ReturnType<typeof openDatabase>;
type Database = CortexDb;

/**
 * A named, reusable tool selection a user saves in Cortex. `tools` holds what an agent config's own
 * `tools` holds: tool names, framework toolset aliases (`git`) and `server/tool` MCP names;
 * `mcpServerIds` are saved MCP servers. Selecting the toolset by name anywhere a toolset is chosen
 * expands to these when a run or chat session is built (`services/custom-toolsets.ts`).
 */
export interface ToolsetRow {
  id: number;
  name: string;
  tools: string[];
  mcpServerIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface ToolsetInput {
  name: string;
  tools?: readonly string[] | undefined;
  mcpServerIds?: readonly string[] | undefined;
}

export type ToolsetValidation =
  | { ok: true; name: string; tools: string[]; mcpServerIds: string[]; warnings: string[] }
  | { ok: false; error: string };

const MAX_NAME = 40;
/** Room for a few built-ins plus a granular pick from a large MCP server (Notion lists 77 tools). */
const MAX_MEMBERS = 250;
const MAX_MEMBER_LENGTH = 200;
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** Names a custom toolset may never take: it would shadow what the framework resolves for them. */
function reservedReason(name: string): string | undefined {
  if (name === "all") return `"${name}" is reserved for the framework's select-everything token`;
  if (Object.hasOwn(BUILTIN_TOOLSET_ALIASES, name) || Object.hasOwn(BUILTIN_SHELL_PRESETS, name)) {
    return `"${name}" is a built-in toolset and cannot be redefined`;
  }
  if (BUILTIN_TOOL_NAMES.has(name)) return `"${name}" is a built-in tool name`;
  return undefined;
}

function cleanMembers(v: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const x of v ?? []) {
    const s = typeof x === "string" ? x.trim() : "";
    if (s !== "" && s.length <= MAX_MEMBER_LENGTH && !out.includes(s)) out.push(s);
    if (out.length >= MAX_MEMBERS) break;
  }
  return out;
}

/**
 * Validate a toolset from a request body into its canonical shape (never throws).
 *
 * @param otherNames - Names of the other saved custom toolsets. A member may not be one of them or
 *   the toolset itself: toolsets do not nest, so expansion is one pass and cannot cycle.
 * @param servers - Saved MCP servers with their cached tools. A `server/tool` member whose server is
 *   known but whose cache lacks the tool is kept and reported in `warnings` (the cache may be stale),
 *   never rejected; an empty cache reports nothing.
 */
export function validateToolsetInput(
  input: ToolsetInput,
  otherNames: readonly string[],
  servers: readonly McpServerInfo[] = [],
): ToolsetValidation {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name === "") return { ok: false, error: "name is required" };
  if (name.length > MAX_NAME || !NAME_PATTERN.test(name)) {
    return { ok: false, error: `name must be kebab-case (lowercase letters, numbers, hyphens), at most ${MAX_NAME} characters` };
  }
  const reserved = reservedReason(name);
  if (reserved) return { ok: false, error: reserved };
  if (otherNames.includes(name)) return { ok: false, error: `a toolset named "${name}" already exists` };
  const tools = cleanMembers(input.tools);
  const nested = tools.find((t) => t === name || otherNames.includes(t));
  if (nested !== undefined) return { ok: false, error: `"${nested}" is a custom toolset; toolsets cannot contain toolsets` };
  for (const list of [input.tools, input.mcpServerIds]) {
    if (new Set((list ?? []).map((x) => (typeof x === "string" ? x.trim() : ""))).size > MAX_MEMBERS) {
      return { ok: false, error: `a toolset holds at most ${MAX_MEMBERS} entries` };
    }
  }
  const malformed = tools.find((t) => t.startsWith("/") || t.endsWith("/"));
  if (malformed !== undefined) return { ok: false, error: `"${malformed}" is not a tool name (an MCP tool is server/tool)` };
  const mcpServerIds = cleanMembers(input.mcpServerIds);
  const warnings = staleMcpTools(mcpSelectionOf(tools, mcpServerIds, servers), servers).map(
    (t) => `${t} is not in ${mcpServerNameOf(t)}'s tool list (refresh the server in Lab > Tools > Servers)`,
  );
  return { ok: true, name, tools, mcpServerIds, warnings };
}

type RawRow = {
  id: number;
  name: string;
  tools_json: string;
  mcp_server_ids_json: string;
  created_at: number;
  updated_at: number;
};

function parseList(json: string): string[] {
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? cleanMembers(v.filter((x): x is string => typeof x === "string")) : [];
  } catch {
    return [];
  }
}

function mapRow(r: RawRow): ToolsetRow {
  return {
    id: r.id,
    name: r.name,
    tools: parseList(r.tools_json),
    mcpServerIds: parseList(r.mcp_server_ids_json),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const COLUMNS = "id, name, tools_json, mcp_server_ids_json, created_at, updated_at";

export function listToolsets(db: Database): ToolsetRow[] {
  return (db.prepare(`SELECT ${COLUMNS} FROM cortex_toolsets ORDER BY name ASC`).all() as RawRow[]).map(mapRow);
}

export function getToolset(db: Database, id: number): ToolsetRow | null {
  const row = db.prepare(`SELECT ${COLUMNS} FROM cortex_toolsets WHERE id = ?`).get(id) as RawRow | undefined;
  return row ? mapRow(row) : null;
}

/** Insert an already-validated toolset; a duplicate name throws (UNIQUE). */
export function insertToolset(db: Database, input: ToolsetInput): number {
  const now = Date.now();
  const r = db
    .prepare("INSERT INTO cortex_toolsets (name, tools_json, mcp_server_ids_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run(input.name, JSON.stringify(cleanMembers(input.tools)), JSON.stringify(cleanMembers(input.mcpServerIds)), now, now);
  return Number(r.lastInsertRowid);
}

/** Update a toolset; `tools` / `mcpServerIds` left out keep their stored value. False when the id does not exist. */
export function updateToolset(db: Database, id: number, input: ToolsetInput): boolean {
  const current = getToolset(db, id);
  if (!current) return false;
  db.prepare("UPDATE cortex_toolsets SET name = ?, tools_json = ?, mcp_server_ids_json = ?, updated_at = ? WHERE id = ?").run(
    input.name,
    JSON.stringify(input.tools === undefined ? current.tools : cleanMembers(input.tools)),
    JSON.stringify(input.mcpServerIds === undefined ? current.mcpServerIds : cleanMembers(input.mcpServerIds)),
    Date.now(),
    id,
  );
  return true;
}

export function deleteToolset(db: Database, id: number): boolean {
  return db.prepare("DELETE FROM cortex_toolsets WHERE id = ?").run(id).changes > 0;
}
