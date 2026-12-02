import type { Database } from "bun:sqlite";
import { cleanSnapshot, type PromptSnapshot } from "../services/prompt-snapshot.js";

export const PROMPT_TYPES = ["system", "persona", "task", "snippet"] as const;
export type PromptType = (typeof PROMPT_TYPES)[number];

export function isPromptType(v: unknown): v is PromptType {
  return typeof v === "string" && (PROMPT_TYPES as readonly string[]).includes(v);
}

/**
 * What a saved prompt brings with it. Same vocabulary as an agent config's own tool selection:
 * `tools` holds tool names, framework toolset aliases (`git`) and `server/tool` MCP names exactly as
 * `AgentConfig.tools` does; `mcpServerIds` are saved MCP servers (`AgentConfig.mcpServerIds`).
 */
export interface PromptAttachments {
  tools: string[];
  mcpServerIds: string[];
  /**
   * Optional run hints: settings picking the prompt applies to the agent config in hand. Each is
   * absent when unset ("change nothing"). Same names as `AgentConfig` (`strategy`, `provider`,
   * `model`, `workspace`, `skills.paths` / `skills.activate`); Cortex adds no vocabulary here.
   */
  strategy?: string;
  provider?: string;
  model?: string;
  workspace?: string;
  skills?: { paths: string[]; activate: string[] };
}

const MAX_ATTACHMENT_ITEMS = 100;
const MAX_ATTACHMENT_NAME = 200;
/** Paths (workspace, skill folders) run longer than names. */
const MAX_ATTACHMENT_PATH = 1000;

function cleanNames(v: unknown, maxLength: number = MAX_ATTACHMENT_NAME): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== "string") continue;
    const s = x.trim();
    if (s !== "" && s.length <= maxLength && !out.includes(s)) out.push(s);
    if (out.length >= MAX_ATTACHMENT_ITEMS) break;
  }
  return out;
}

/** A trimmed, non-empty string within `maxLength`, else undefined (the hint is then unset). */
function cleanText(v: unknown, maxLength: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s !== "" && s.length <= maxLength ? s : undefined;
}

function cleanSkills(v: unknown): PromptAttachments["skills"] {
  const o = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const paths = cleanNames(o.paths, MAX_ATTACHMENT_PATH);
  const activate = cleanNames(o.activate);
  return paths.length > 0 || activate.length > 0 ? { paths, activate } : undefined;
}

/** Validate attachments from a request body or a stored JSON string into the canonical shape (never throws). */
export function cleanAttachments(raw: unknown): PromptAttachments {
  let v: unknown = raw;
  if (typeof raw === "string") {
    try {
      v = JSON.parse(raw);
    } catch {
      v = undefined;
    }
  }
  const o = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const strategy = cleanText(o.strategy, MAX_ATTACHMENT_NAME);
  const provider = cleanText(o.provider, MAX_ATTACHMENT_NAME);
  const model = cleanText(o.model, MAX_ATTACHMENT_NAME);
  const workspace = cleanText(o.workspace, MAX_ATTACHMENT_PATH);
  const skills = cleanSkills(o.skills);
  return {
    tools: cleanNames(o.tools),
    mcpServerIds: cleanNames(o.mcpServerIds),
    ...(strategy ? { strategy } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(workspace ? { workspace } : {}),
    ...(skills ? { skills } : {}),
  };
}

export interface PromptRow {
  id: number;
  name: string;
  body: string;
  type: PromptType;
  tags: string;
  /** Tools and MCP servers the prompt prefills when picked. */
  attachments: PromptAttachments;
  /** Chat config (and how to run it) saved with the prompt; null for a plain prompt. */
  snapshot: PromptSnapshot | null;
  /** How many times the prompt was picked (0 for a prompt never used). */
  useCount: number;
  /** Epoch ms of the latest pick, null when never used. */
  lastUsedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface PromptInput {
  name?: string | undefined;
  body: string;
  type?: PromptType | undefined;
  tags?: string[] | undefined;
  /** Omitted on update = keep what is stored. */
  attachments?: (Partial<Omit<PromptAttachments, "skills">> & { skills?: { paths?: string[]; activate?: string[] } }) | undefined;
  /**
   * A snapshot as the client sent it; cleaned (secrets dropped, size checked by the route) on the
   * way in. Omitted on update = keep what is stored; an empty one clears it.
   */
  snapshot?: PromptSnapshot | null | undefined;
}

type RawRow = {
  id: number;
  name: string;
  body: string;
  type: string;
  tags: string;
  attachments_json: string;
  snapshot_json: string | null;
  use_count: number;
  last_used_at: number | null;
  created_at: number;
  updated_at: number;
};

/** The JSON stored for a snapshot, cleaned again on the way in so no write path can skip the secret sweep; null when empty. */
function snapshotJson(s: PromptSnapshot | null | undefined): string | null {
  const r = cleanSnapshot(s);
  return r.ok && r.snapshot ? JSON.stringify(r.snapshot) : null;
}

function storedSnapshot(raw: string | null): PromptSnapshot | null {
  if (raw === null) return null;
  const r = cleanSnapshot(raw);
  return r.ok ? r.snapshot : null;
}

function mapRow(r: RawRow): PromptRow {
  return {
    id: r.id,
    name: r.name,
    body: r.body,
    type: isPromptType(r.type) ? r.type : "snippet",
    tags: r.tags,
    attachments: cleanAttachments(r.attachments_json),
    snapshot: storedSnapshot(r.snapshot_json),
    useCount: r.use_count ?? 0,
    lastUsedAt: r.last_used_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function insertPrompt(db: Database, input: PromptInput): number {
  const result = db
    .prepare("INSERT INTO cortex_prompts (name, body, type, tags, attachments_json, snapshot_json) VALUES (?, ?, ?, ?, ?, ?)")
    .run(
      input.name ?? "",
      input.body,
      input.type ?? "snippet",
      JSON.stringify(input.tags ?? []),
      JSON.stringify(cleanAttachments(input.attachments)),
      snapshotJson(input.snapshot),
    );
  return result.lastInsertRowid as number;
}

export function listPrompts(db: Database): PromptRow[] {
  const rows = db
    .prepare(
      "SELECT id, name, body, type, tags, attachments_json, snapshot_json, use_count, last_used_at, created_at, updated_at FROM cortex_prompts ORDER BY created_at DESC",
    )
    .all() as RawRow[];
  return rows.map(mapRow);
}

export function updatePrompt(db: Database, id: number, input: PromptInput): void {
  const attachments = input.attachments === undefined ? null : JSON.stringify(cleanAttachments(input.attachments));
  // snapshot: undefined keeps the stored one; anything else (even empty) replaces it.
  const keepSnapshot = input.snapshot === undefined ? 1 : 0;
  db.prepare(
    "UPDATE cortex_prompts SET name = ?, body = ?, type = ?, tags = ?, attachments_json = COALESCE(?, attachments_json), snapshot_json = CASE WHEN ? = 1 THEN snapshot_json ELSE ? END, updated_at = (unixepoch('now','subsec') * 1000) WHERE id = ?",
  ).run(input.name ?? "", input.body, input.type ?? "snippet", JSON.stringify(input.tags ?? []), attachments, keepSnapshot, snapshotJson(input.snapshot), id);
}

/**
 * Count one pick of a prompt: one atomic UPDATE bumps `use_count` and stamps `last_used_at`.
 * Leaves `updated_at` alone (a pick is not an edit); an unknown id changes nothing.
 */
export function recordPromptUse(db: Database, id: number): void {
  db.prepare(
    "UPDATE cortex_prompts SET use_count = use_count + 1, last_used_at = (unixepoch('now','subsec') * 1000) WHERE id = ?",
  ).run(id);
}

export function deletePrompt(db: Database, id: number): void {
  db.prepare("DELETE FROM cortex_prompts WHERE id = ?").run(id);
}
