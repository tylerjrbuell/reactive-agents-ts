/**
 * Tools a saved prompt brings (`cortex_prompts.attachments_json`). Picking the prompt prefills them
 * into the agent config in hand; this module is the pure rule for that. It adds to the model the
 * pickers already use, never a second one: `tools` holds tool names, framework toolset aliases
 * (`git`) and `server/tool` MCP names exactly as `AgentConfig.tools` does, and `mcpServerIds` are
 * saved MCP servers (`AgentConfig.mcpServerIds`; selection rules in `tool-selection.ts`).
 *
 * A pick only ever adds (union): a tool the user already selected is never removed. Names the agent
 * could not use right now (a switched-off MCP server) are reported, not added.
 */
import type { QuickbarCatalog } from "./chat-quickbar-data.js";

/** What a prompt brings; the server's `PromptAttachments`. */
export interface PromptAttachments {
  tools: string[];
  mcpServerIds: string[];
}

/** What exists right now, from the quick-bar catalog. */
export interface AttachmentAvailability {
  /** Saved MCP servers that are enabled. */
  readonly mcpServerIds: ReadonlySet<string>;
  /** Tool names (`server/tool`) of enabled servers. */
  readonly mcpTools: ReadonlySet<string>;
  /** Tool names of every saved server, enabled or not: a name here and not in `mcpTools` is on a switched-off server. */
  readonly knownMcpTools: ReadonlySet<string>;
}

/** Config fields this rule reads; a desk `AgentConfig` and a chat session's stored config both fit. */
export interface ToolSelectionFields {
  tools?: unknown;
  mcpServerIds?: unknown;
  enableTools?: unknown;
}

/** The fields a pick changes; the chat panel PATCHes it, the desk spreads it into its config. */
export interface ToolSelectionPatch {
  tools: string[];
  mcpServerIds: string[];
  /** Present only when tools had been switched off on purpose: the prompt needs them, so they come back on. */
  enableTools?: boolean;
}

export interface AttachmentResult<C extends ToolSelectionFields> {
  /** The config with the prompt's tools unioned in (the input itself when nothing was added). */
  config: C;
  /** What to change; null when nothing was added. */
  patch: ToolSelectionPatch | null;
  /** Whether the pick switched tools back on (they had been switched off on purpose). */
  reenabledTools: boolean;
  /** Newly added names (tools, then servers) in prompt order. */
  added: string[];
  /** Names left out because they cannot run now. */
  unavailable: string[];
}

const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Read an `attachments` value from the wire into the canonical shape; anything malformed reads as none. */
export function normalizeAttachments(raw: unknown): PromptAttachments {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const clean = (v: unknown): string[] => [...new Set(names(v).map((s) => s.trim()).filter((s) => s !== ""))];
  return { tools: clean(o.tools), mcpServerIds: clean(o.mcpServerIds) };
}

/** True when the prompt brings anything. */
export function hasAttachments(a: PromptAttachments): boolean {
  return a.tools.length > 0 || a.mcpServerIds.length > 0;
}

/**
 * Editor toggle for one pick: a single tool, or a toolset's tokens (`toolsetChoice(...).tokens`).
 * All tokens present = on, so toggling removes them all; otherwise it adds the missing ones.
 */
export function toggleAttachedTools(a: PromptAttachments, tokens: readonly string[]): PromptAttachments {
  const on = tokens.length > 0 && tokens.every((t) => a.tools.includes(t));
  return { ...a, tools: on ? a.tools.filter((t) => !tokens.includes(t)) : [...a.tools, ...tokens.filter((t) => !a.tools.includes(t))] };
}

/** Editor toggle for a saved MCP server. */
export function toggleAttachedServer(a: PromptAttachments, serverId: string): PromptAttachments {
  return { ...a, mcpServerIds: a.mcpServerIds.includes(serverId) ? a.mcpServerIds.filter((s) => s !== serverId) : [...a.mcpServerIds, serverId] };
}

/** How many tools and servers the prompt brings (the badge in the library list). */
export function attachmentCount(a: PromptAttachments): number {
  return a.tools.length + a.mcpServerIds.length;
}

/** One line naming what the prompt brings, for a tooltip. `label` words a server (its name, not its id). */
export function attachmentSummary(a: PromptAttachments, label: (id: string) => string = (id) => id): string {
  const parts = [...a.tools, ...a.mcpServerIds.map(label)];
  return parts.length === 0 ? "No tools attached" : `Brings: ${parts.join(", ")}`;
}

/**
 * What the catalog says exists, or undefined when it did not load (no built-in tools listed), so a
 * failed fetch never makes every attached name look unavailable.
 */
export function attachmentAvailability(catalog: QuickbarCatalog): AttachmentAvailability | undefined {
  if (catalog.builtinTools.length === 0) return undefined;
  const disabled = catalog.disabledMcpServers ?? [];
  return {
    mcpServerIds: new Set(catalog.mcpServers.map((s) => s.serverId)),
    mcpTools: new Set(catalog.mcpServers.flatMap((s) => s.tools)),
    knownMcpTools: new Set([...catalog.mcpServers, ...disabled].flatMap((s) => s.tools)),
  };
}

/** Union the prompt's tools and servers into `cfg`. Pure; see the module note for the rules. */
export function applyPromptAttachments<C extends ToolSelectionFields>(
  cfg: C,
  attachments: PromptAttachments,
  availability?: AttachmentAvailability,
): AttachmentResult<C> {
  const tools = names(cfg.tools);
  const servers = names(cfg.mcpServerIds);
  const unavailable: string[] = [];
  const addedTools: string[] = [];
  const addedServers: string[] = [];

  for (const t of attachments.tools) {
    if (availability && availability.knownMcpTools.has(t) && !availability.mcpTools.has(t)) {
      unavailable.push(t);
    } else if (!tools.includes(t) && !addedTools.includes(t)) {
      addedTools.push(t);
    }
  }
  for (const s of attachments.mcpServerIds) {
    if (availability && !availability.mcpServerIds.has(s)) {
      unavailable.push(s);
    } else if (!servers.includes(s) && !addedServers.includes(s)) {
      addedServers.push(s);
    }
  }

  const added = [...addedTools, ...addedServers];
  if (added.length === 0) return { config: cfg, patch: null, reenabledTools: false, added, unavailable };

  const wasOff = cfg.enableTools === false;
  const patch: ToolSelectionPatch = {
    tools: [...tools, ...addedTools],
    mcpServerIds: [...servers, ...addedServers],
    ...(wasOff ? { enableTools: true } : {}),
  };
  return { config: { ...cfg, ...patch }, patch, reenabledTools: wasOff, added, unavailable };
}

/**
 * The patch that takes a pick back: removes exactly what it added from the config as it is NOW
 * (tools the user changed since stay), and switches tools off again when the pick had switched them on.
 */
export function undoPromptAttachments(
  cfg: ToolSelectionFields,
  r: Pick<AttachmentResult<ToolSelectionFields>, "added" | "reenabledTools">,
): ToolSelectionPatch {
  return {
    tools: names(cfg.tools).filter((t) => !r.added.includes(t)),
    mcpServerIds: names(cfg.mcpServerIds).filter((s) => !r.added.includes(s)),
    ...(r.reenabledTools ? { enableTools: false } : {}),
  };
}

/**
 * The toast words for a pick: what was added, and what was skipped. Null when there is nothing to say.
 * `label` words a saved server (its name instead of its id).
 */
export function attachmentNote(
  r: Pick<AttachmentResult<ToolSelectionFields>, "added" | "unavailable">,
  label: (name: string) => string = (n) => n,
): { title: string; message?: string } | null {
  const skipped = r.unavailable.length > 0 ? r.unavailable.map(label).join(", ") : "";
  if (r.added.length > 0) {
    return { title: `Added tools: ${r.added.map(label).join(", ")}`, ...(skipped ? { message: `Not available, skipped: ${skipped}` } : {}) };
  }
  return skipped ? { title: "Prompt tools not available", message: `Skipped: ${skipped}` } : null;
}
