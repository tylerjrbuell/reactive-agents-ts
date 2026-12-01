/**
 * Tools a saved prompt brings (`cortex_prompts.attachments_json`). Picking the prompt prefills them
 * into the agent config in hand; this module is the pure rule for that. It adds to the model the
 * pickers already use, never a second one: `tools` holds tool names, framework toolset aliases
 * (`git`) and `server/tool` MCP names exactly as `AgentConfig.tools` does, and `mcpServerIds` are
 * saved MCP servers (`AgentConfig.mcpServerIds`; selection rules in `tool-selection.ts`).
 *
 * A pick only ever adds (union): a tool the user already selected is never removed. Names the agent
 * could not use right now (a switched-off MCP server) are reported, not added.
 *
 * The same blob also carries optional run hints (strategy, model + provider, workspace, skills):
 * their rules live in `prompt-run-hints.ts`; this module folds them into the one pick, patch, Undo and toast.
 */
import type { QuickbarCatalog } from "./chat-quickbar-data.js";
import {
  applyRunHints,
  hasRunHints,
  normalizeRunHints,
  undoRunHints,
  type PromptRunHints,
  type RunHintAvailability,
  type RunHintFields,
  type RunHintPatch,
  type RunHintResult,
} from "./prompt-run-hints.js";

export type { RunHintAvailability } from "./prompt-run-hints.js";

/** What a prompt brings; the server's `PromptAttachments`. */
export interface PromptAttachments extends PromptRunHints {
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
export interface ToolSelectionFields extends RunHintFields {
  tools?: unknown;
  mcpServerIds?: unknown;
  enableTools?: unknown;
}

/** The fields a pick changes; the chat panel PATCHes it, the desk spreads it into its config. Only what changed is present. */
export interface PromptConfigPatch extends RunHintPatch {
  tools?: string[];
  mcpServerIds?: string[];
  /** Present only when tools had been switched off on purpose: the prompt needs them, so they come back on. */
  enableTools?: boolean;
}

export interface AttachmentResult<C extends ToolSelectionFields> {
  /** The config with the prompt's tools and run settings applied (the input itself when nothing changed). */
  config: C;
  /** What to change; null when nothing changed. */
  patch: PromptConfigPatch | null;
  /** Whether the pick switched tools back on (they had been switched off on purpose). */
  reenabledTools: boolean;
  /** Newly added names (tools, then servers) in prompt order. */
  added: string[];
  /** Names left out because they cannot run now. */
  unavailable: string[];
  /** The run hints' side of the pick: what changed (for Undo and the toast) and what was skipped. */
  run: RunHintResult;
}

const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Read an `attachments` value from the wire into the canonical shape; anything malformed reads as none. */
export function normalizeAttachments(raw: unknown): PromptAttachments {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const clean = (v: unknown): string[] => [...new Set(names(v).map((s) => s.trim()).filter((s) => s !== ""))];
  return { tools: clean(o.tools), mcpServerIds: clean(o.mcpServerIds), ...normalizeRunHints(o) };
}

/** True when the prompt brings anything: tools, servers or run settings. */
export function hasAttachments(a: PromptAttachments): boolean {
  return a.tools.length > 0 || a.mcpServerIds.length > 0 || hasRunHints(a);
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

/** The run hints in words (`strategy x`, `model m`, `skills a, b`), in the order a pick applies them. */
export function runHintWords(a: PromptRunHints): string[] {
  const skills = a.skills ? [...a.skills.activate, ...a.skills.paths] : [];
  return [
    ...(a.strategy ? [`strategy ${a.strategy}`] : []),
    ...(a.provider ? [`provider ${a.provider}`] : []),
    ...(a.model ? [`model ${a.model}`] : []),
    ...(a.workspace ? [`workspace ${a.workspace}`] : []),
    ...(skills.length > 0 ? [`skills ${skills.join(", ")}`] : []),
  ];
}

/** How many things the prompt brings: tools, servers and run settings (the badge in the library list). */
export function attachmentCount(a: PromptAttachments): number {
  return a.tools.length + a.mcpServerIds.length + runHintWords(a).length;
}

/** One line naming what the prompt brings, for a tooltip. `label` words a server (its name, not its id). */
export function attachmentSummary(a: PromptAttachments, label: (id: string) => string = (id) => id): string {
  const parts = [...a.tools, ...a.mcpServerIds.map(label), ...runHintWords(a)];
  return parts.length === 0 ? "No tools attached" : `Brings: ${parts.join(", ")}`;
}

/** How many names the list-card badge spells out before it says "+N more" (the full list is its tooltip). */
export const ATTACHMENT_BRIEF_NAMES = 3;

/**
 * The same line, kept short for a badge: the first few names, then "+N more". A prompt that brings a
 * whole MCP server's tools (dozens of names) would otherwise run the badge past the card.
 */
export function attachmentBrief(a: PromptAttachments, label: (id: string) => string = (id) => id, max: number = ATTACHMENT_BRIEF_NAMES): string {
  const parts = [...a.tools, ...a.mcpServerIds.map(label), ...runHintWords(a)];
  if (parts.length === 0) return "No tools attached";
  const shown = parts.slice(0, Math.max(1, max));
  const rest = parts.length - shown.length;
  return `Brings: ${shown.join(", ")}${rest > 0 ? ` +${rest} more` : ""}`;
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

/**
 * Union the prompt's tools and servers into `cfg` and apply its run hints (`runAvailability` says which
 * strategies, providers and workspaces can be used). Pure; see the module note for the rules.
 */
export function applyPromptAttachments<C extends ToolSelectionFields>(
  cfg: C,
  attachments: PromptAttachments,
  availability?: AttachmentAvailability,
  runAvailability?: RunHintAvailability,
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

  const run = applyRunHints(cfg, attachments, runAvailability);
  const added = [...addedTools, ...addedServers];
  if (added.length === 0 && !run.patch) return { config: cfg, patch: null, reenabledTools: false, added, unavailable, run };

  const wasOff = added.length > 0 && cfg.enableTools === false;
  const patch: PromptConfigPatch = {
    ...(added.length > 0 ? { tools: [...tools, ...addedTools], mcpServerIds: [...servers, ...addedServers] } : {}),
    ...(wasOff ? { enableTools: true } : {}),
    ...run.patch,
  };
  return { config: { ...cfg, ...patch }, patch, reenabledTools: wasOff, added, unavailable, run };
}

/**
 * The patch that takes a pick back: removes exactly what it added from the config as it is NOW
 * (tools the user changed since stay), switches tools off again when the pick had switched them on,
 * and puts back the run settings it changed unless the user changed them since.
 */
export function undoPromptAttachments(
  cfg: ToolSelectionFields,
  r: Pick<AttachmentResult<ToolSelectionFields>, "added" | "reenabledTools"> & { run?: Pick<RunHintResult, "changes" | "addedSkills"> },
): PromptConfigPatch {
  return {
    ...(r.added.length > 0 || r.reenabledTools
      ? { tools: names(cfg.tools).filter((t) => !r.added.includes(t)), mcpServerIds: names(cfg.mcpServerIds).filter((s) => !r.added.includes(s)) }
      : {}),
    ...(r.reenabledTools ? { enableTools: false } : {}),
    ...(r.run ? undoRunHints(cfg, r.run) : {}),
  };
}

/**
 * The toast words for a pick: what was added or set, and what was skipped. Null when there is nothing to
 * say. `label` words a saved server (its name instead of its id).
 */
export function attachmentNote(
  r: Pick<AttachmentResult<ToolSelectionFields>, "added" | "unavailable"> & { run?: Pick<RunHintResult, "summary" | "skipped"> },
  label: (name: string) => string = (n) => n,
): { title: string; message?: string } | null {
  const runSkipped = r.run?.skipped ?? [];
  const skipped = [...r.unavailable.map(label), ...runSkipped].join(", ");
  const done = [
    ...(r.added.length > 0 ? [`Added tools: ${r.added.map(label).join(", ")}`] : []),
    ...(r.run && r.run.summary.length > 0 ? [`Set ${r.run.summary.join(", ")}`] : []),
  ];
  if (done.length > 0) return { title: done.join(". "), ...(skipped ? { message: `Not available, skipped: ${skipped}` } : {}) };
  if (!skipped) return null;
  return { title: runSkipped.length > 0 ? "Prompt settings not available" : "Prompt tools not available", message: `Skipped: ${skipped}` };
}
