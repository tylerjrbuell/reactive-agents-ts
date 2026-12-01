/**
 * Pure state of the saved-prompt editor (`components/prompt-editor/PromptEditorDrawer.svelte`): the
 * draft model, dirty detection, validation, the save payload, body statistics and the close/save
 * key rules. The drawer and its sections only render and wire this. The data model is the stored
 * prompt's (`stores/prompt-store.ts`); nothing here changes it.
 */
import type { PromptSaveInput, PromptType, StoredPrompt } from "./stores/prompt-store.js";
import { normalizeAttachments, type PromptAttachments } from "./prompt-attachments.js";
import { promptVariables } from "./prompt-variables.js";
import { estimateTokens } from "./context-attribution.js";

/** What the editor holds while a prompt is being written. Tags are the comma-separated text the field shows. */
export interface PromptDraft {
  name: string;
  type: PromptType;
  body: string;
  tags: string;
  attachments: PromptAttachments;
}

/** A blank draft of `type` (the New prompt button passes the active type filter). */
export function emptyDraft(type: PromptType = "snippet"): PromptDraft {
  return { name: "", type, body: "", tags: "", attachments: { tools: [], mcpServerIds: [] } };
}

/** The tags of a stored prompt (a JSON array of strings); anything else reads as none. */
export function tagsOf(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** The draft an Edit starts from. */
export function draftFromPrompt(p: StoredPrompt): PromptDraft {
  return { name: p.name, type: p.type, body: p.body, tags: tagsOf(p.tags).join(", "), attachments: normalizeAttachments(p.attachments) };
}

/** The save payload: trimmed name and body, tags split on commas, attachments as edited. */
export function draftToInput(d: PromptDraft): PromptSaveInput {
  return {
    name: d.name.trim(),
    body: d.body.trim(),
    type: d.type,
    tags: d.tags.split(",").map((t) => t.trim()).filter(Boolean),
    attachments: d.attachments,
  };
}

const fingerprint = (d: PromptDraft): string =>
  JSON.stringify([d.name, d.type, d.body, d.tags, normalizeAttachments(d.attachments)]);

/** True when `draft` differs from the `baseline` the editor opened with (a change put back is clean). */
export function isDirty(draft: PromptDraft, baseline: PromptDraft): boolean {
  return fingerprint(draft) !== fingerprint(baseline);
}

/** Field errors, one sentence each at its field; empty when the draft can be saved. */
export interface DraftErrors {
  name?: string;
  body?: string;
}

/** What blocks a save. */
export function validateDraft(d: PromptDraft): DraftErrors {
  return {
    ...(d.name.trim() === "" ? { name: "Give the prompt a name." } : {}),
    ...(d.body.trim() === "" ? { body: "Write the prompt text." } : {}),
  };
}

/** The numbers under the body field. Tokens are the shared chars/4 estimate, never a model count. */
export interface BodyStats {
  chars: number;
  tokens: number;
  /** `{{name}}` placeholders, once each, in order of first use (`prompt-variables.ts`). */
  variables: string[];
}

/** Statistics of a prompt body. */
export function bodyStats(body: string): BodyStats {
  return { chars: body.length, tokens: estimateTokens(body), variables: promptVariables(body) };
}

/**
 * What closing the editor does: close at once, ask first (unsaved changes), or nothing (a save is in
 * flight, so the draft must not vanish under it).
 */
export function closeAction(dirty: boolean, saving: boolean): "close" | "confirm" | "ignore" {
  if (saving) return "ignore";
  return dirty ? "confirm" : "close";
}

/** Cmd+Enter or Ctrl+Enter saves from anywhere in the editor. */
export function isSaveShortcut(e: { key: string; metaKey: boolean; ctrlKey: boolean }): boolean {
  return e.key === "Enter" && (e.metaKey || e.ctrlKey);
}
