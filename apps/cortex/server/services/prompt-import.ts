/**
 * Importing saved prompts from a parsed {@link PromptFile}: ONE pure plan (`planPromptImport`) that both the
 * preview and the apply step use, and `applyPromptImport`, which executes that plan in a single transaction
 * (all or nothing).
 *
 * Collisions are by prompt name (trimmed, case-insensitive; an empty name never collides):
 * - `skip`: a prompt whose name exists is not imported.
 * - `rename`: it is imported as `name (2)`, `name (3)`, ... (the first free).
 * - `overwrite`: the existing prompt is replaced; its id, usage counters and created time stay.
 * Two prompts with the same name inside one file never overwrite each other: the later one is skipped
 * (`skip`) or renamed (`rename`, `overwrite`).
 *
 * Attachments the machine cannot satisfy (a toolset or tool that is not here, an MCP server that is not
 * saved, a strategy or provider this Cortex does not offer) are KEPT on the prompt as data and reported in
 * `unsatisfied`, so a prompt picked later reads the same. An MCP server is matched by NAME when the file
 * names it (ids are local to a machine); a match re-points the prompt at the local server's id.
 */
import type { CortexDb } from "../db/toolset-queries.js";
import { BUILTIN_SHELL_PRESETS, BUILTIN_TOOLSET_ALIASES, BUILTIN_TOOL_NAMES, metaToolDefinitions, shellExecuteTool } from "@reactive-agents/tools";
import { insertPrompt, updatePrompt, type PromptAttachments, type PromptType } from "../db/prompt-queries.js";
import { listMcpServers, listCachedToolsForServers } from "../db/mcp-queries.js";
import { listToolsets } from "../db/toolset-queries.js";
import { listLabCustomTools } from "../db/lab-custom-tools-queries.js";
import type { PromptFileEntry } from "./prompt-file.js";
import { checkVariablesPlan, writeVariablesPlan, type VariablesPlan } from "./variable-transfer.js";

/** What to do with a prompt whose name already exists. */
export type CollisionStrategy = "skip" | "rename" | "overwrite";
export const COLLISION_STRATEGIES: readonly CollisionStrategy[] = ["skip", "rename", "overwrite"];

/** What the plan does with one prompt. */
export type ImportAction = "create" | "skip" | "rename" | "overwrite";

/** One attachment this machine cannot satisfy. */
export interface UnsatisfiedAttachment {
  readonly kind: "tool" | "mcp-tool" | "mcp-server" | "strategy" | "provider";
  readonly name: string;
}

/** What one prompt of the file becomes. */
export interface PlannedPrompt {
  readonly action: ImportAction;
  /** The name in the file. */
  readonly name: string;
  /** The name it is saved under (differs from `name` on `rename`). */
  readonly finalName: string;
  /** The existing prompt an `overwrite` replaces. */
  readonly targetId?: number;
  readonly body: string;
  readonly type: PromptType;
  readonly tags: readonly string[];
  /** As it will be saved (MCP server ids re-pointed at local servers). */
  readonly attachments: PromptAttachments;
  readonly unsatisfied: readonly UnsatisfiedAttachment[];
  /** Names of local MCP servers the prompt was attached to by name. */
  readonly attachedByName: readonly string[];
}

/** The plan for a whole file. */
export interface PromptImportPlan {
  readonly collision: CollisionStrategy;
  readonly items: readonly PlannedPrompt[];
  readonly counts: Readonly<Record<ImportAction, number>>;
}

/** What this machine offers, for the attachment check. A set left out is not checked. */
export interface ImportAvailability {
  /** Every name a prompt's `tools` may hold here: built-in tools, toolset aliases, custom toolsets and tools, MCP tool names. */
  readonly tools: ReadonlySet<string>;
  readonly mcpServers: readonly { readonly id: string; readonly name: string }[];
  readonly strategies?: ReadonlySet<string>;
  readonly providers?: ReadonlySet<string>;
}

/** A saved prompt as the plan needs it. */
export interface ExistingPrompt {
  readonly id: number;
  readonly name: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

const nameKey =(name: string): string => name.trim().toLowerCase();

/** The first free `name (n)` (n from 2) among `taken` keys. */
function freeName(name: string, taken: ReadonlySet<string>): string {
  for (let n = 2; ; n++) {
    const candidate = `${name} (${n})`;
    if (!taken.has(nameKey(candidate))) return candidate;
  }
}

/** Attachments with MCP servers matched to local ones, plus what could not be satisfied. */
function checkAttachments(
  entry: PromptFileEntry,
  have: ImportAvailability,
): { attachments: PromptAttachments; unsatisfied: UnsatisfiedAttachment[]; attachedByName: string[] } {
  const a = entry.attachments;
  const unsatisfied: UnsatisfiedAttachment[] = [];
  const attachedByName: string[] = [];
  const serverNames = new Set(have.mcpServers.map((s) => s.name));

  for (const tool of a.tools) {
    if (have.tools.has(tool)) continue;
    const slash = tool.indexOf("/");
    if (slash > 0 && serverNames.has(tool.slice(0, slash))) continue;
    unsatisfied.push({ kind: slash > 0 ? "mcp-tool" : "tool", name: tool });
  }

  const ids: string[] = [];
  for (const id of a.mcpServerIds) {
    const fileName = entry.mcpServerNames?.[id];
    const local = fileName !== undefined ? have.mcpServers.find((s) => s.name === fileName) : have.mcpServers.find((s) => s.id === id);
    if (!local) {
      unsatisfied.push({ kind: "mcp-server", name: fileName ?? id });
      if (!ids.includes(id)) ids.push(id);
      continue;
    }
    if (local.id !== id) attachedByName.push(local.name);
    if (!ids.includes(local.id)) ids.push(local.id);
  }

  if (a.strategy !== undefined && have.strategies && !have.strategies.has(a.strategy)) unsatisfied.push({ kind: "strategy", name: a.strategy });
  if (a.provider !== undefined && have.providers && !have.providers.has(a.provider)) unsatisfied.push({ kind: "provider", name: a.provider });

  return { attachments: { ...a, mcpServerIds: ids }, unsatisfied, attachedByName };
}

/** Plan an import of `entries` over the `existing` prompts. Pure; the preview and the apply step share it. */
export function planPromptImport(
  existing: readonly ExistingPrompt[],
  entries: readonly PromptFileEntry[],
  collision: CollisionStrategy,
  have: ImportAvailability,
): PromptImportPlan {
  // First listed wins when two saved prompts share a name.
  const existingByKey = new Map<string, number>();
  for (const e of existing) if (!existingByKey.has(nameKey(e.name))) existingByKey.set(nameKey(e.name), e.id);
  /** Every name in use after the import so far (saved names, plus each name the plan saves under). */
  const used = new Set<string>(existingByKey.keys());
  /** Names this plan already wrote to (an earlier prompt of the file). */
  const written = new Set<string>();

  const items: PlannedPrompt[] = entries.map((entry): PlannedPrompt => {
    const checked = checkAttachments(entry, have);
    const base = {
      name: entry.name,
      body: entry.body,
      type: entry.type,
      tags: entry.tags,
      attachments: checked.attachments,
      unsatisfied: checked.unsatisfied,
      attachedByName: checked.attachedByName,
    };
    const key = nameKey(entry.name);
    if (key === "" || !used.has(key)) {
      if (key !== "") {
        used.add(key);
        written.add(key);
      }
      return { ...base, action: "create", finalName: entry.name };
    }
    if (collision === "skip") return { ...base, action: "skip", finalName: entry.name };
    const targetId = existingByKey.get(key);
    if (collision === "overwrite" && targetId !== undefined && !written.has(key)) {
      written.add(key);
      return { ...base, action: "overwrite", finalName: entry.name, targetId };
    }
    const finalName = freeName(entry.name, used);
    used.add(nameKey(finalName));
    written.add(nameKey(finalName));
    return { ...base, action: "rename", finalName };
  });

  const counts: Record<ImportAction, number> = { create: 0, skip: 0, rename: 0, overwrite: 0 };
  for (const i of items) counts[i.action]++;
  return { collision, items, counts };
}

/** What an applied plan did. `variables` is what the variables plan wrote, when one was applied with it. */
export type ImportOutcome =
  | {
      readonly ok: true;
      readonly created: number;
      readonly renamed: number;
      readonly overwritten: number;
      readonly skipped: number;
      readonly variables?: { readonly created: number; readonly overwritten: number };
    }
  | { readonly ok: false; readonly error: string };

/**
 * Execute `plan` in one transaction: any failing prompt rolls the whole import back. A `variables` plan
 * (`variable-transfer.ts`) is written in the SAME transaction, so the prompts and the globals they
 * reference arrive together or not at all.
 */
export function applyPromptImport(db: CortexDb, plan: PromptImportPlan, variables?: VariablesPlan): ImportOutcome {
  const problem = variables ? checkVariablesPlan(db, variables) : undefined;
  if (problem !== undefined) return { ok: false, error: problem };
  let wroteVariables: { created: number; overwritten: number } | undefined;
  try {
    db.transaction(() => {
      if (variables) wroteVariables = writeVariablesPlan(db, variables);
      for (const p of plan.items) {
        if (p.action === "skip") continue;
        const input = { name: p.finalName, body: p.body, type: p.type, tags: [...p.tags], attachments: p.attachments };
        if (p.action === "overwrite" && p.targetId !== undefined) updatePrompt(db, p.targetId, input);
        else insertPrompt(db, input);
      }
    })();
  } catch (e) {
    return { ok: false, error: isRecord(e) && typeof e.message === "string" ? e.message : String(e) };
  }
  return {
    ok: true,
    created: plan.counts.create,
    renamed: plan.counts.rename,
    overwritten: plan.counts.overwrite,
    skipped: plan.counts.skip,
    ...(wroteVariables ? { variables: wroteVariables } : {}),
  };
}

/**
 * What this Cortex offers, read from its database and the framework's built-ins. `strategies` and
 * `providers` come from the caller (the framework manifest and the provider list); one left out is not checked.
 */
export function importAvailability(
  db: CortexDb,
  extra: { readonly strategies?: ReadonlySet<string>; readonly providers?: ReadonlySet<string> } = {},
): ImportAvailability {
  const servers = listMcpServers(db);
  const tools = new Set<string>([
    "all",
    ...BUILTIN_TOOL_NAMES,
    shellExecuteTool.name,
    ...Object.keys(BUILTIN_TOOLSET_ALIASES),
    ...Object.keys(BUILTIN_SHELL_PRESETS),
    ...metaToolDefinitions.map((d) => d.name),
    ...listToolsets(db).map((t) => t.name),
    ...listLabCustomTools(db).map((t) => t.name),
    ...listCachedToolsForServers(db, servers.map((s) => s.server_id)).map((t) => t.tool_name),
  ]);
  return {
    tools,
    mcpServers: servers.map((s) => ({ id: s.server_id, name: s.name })),
    ...(extra.strategies ? { strategies: extra.strategies } : {}),
    ...(extra.providers ? { providers: extra.providers } : {}),
  };
}
