/**
 * Pure rules of the inline prompt edit in the picker popup (`components/PromptInlineEdit.svelte`):
 * the two-field draft, dirty detection, validation, the use-once override and the save payload. It
 * reuses the Lab editor's draft model (`prompt-editor-state.ts`) so the rules exist once; the
 * stored prompt's tags and attachments are carried through untouched.
 */
import { draftFromPrompt, draftToInput, emptyDraft, validateDraft, type DraftErrors } from "./prompt-editor-state.js";
import type { PromptOverride } from "./prompt-pick.js";
import type { PromptSaveInput, StoredPrompt } from "./stores/prompt-store.js";

/** What the inline editor holds: the two fields a tweak touches. */
export interface InlineDraft {
  name: string;
  body: string;
}

/** The draft an inline edit starts from. */
export const inlineDraftOf = (p: StoredPrompt): InlineDraft => ({ name: p.name, body: p.body });

/** True when `d` differs from the prompt as stored. */
export const inlineDirty = (d: InlineDraft, p: StoredPrompt): boolean => d.name !== p.name || d.body !== p.body;

/** What blocks the action: Use once needs a body; Save also needs a name (the Lab editor's rule). */
export function inlineErrors(d: InlineDraft, mode: "use-once" | "save"): DraftErrors {
  const { name, body } = validateDraft({ ...emptyDraft(), ...d });
  return { ...(mode === "save" && name !== undefined ? { name } : {}), ...(body !== undefined ? { body } : {}) };
}

/** Use once: the edited text goes through the pick path without saving. */
export const inlineOverride = (d: InlineDraft): PromptOverride => ({ body: d.body.trim(), name: d.name.trim() });

/** Save: the stored prompt's type, tags and attachments with the new name and body (merge rule holds). */
export const inlineSaveInput = (p: StoredPrompt, d: InlineDraft): PromptSaveInput =>
  draftToInput({ ...draftFromPrompt(p), name: d.name, body: d.body });

/** The prompt as it reads once saved, so "Save and use" picks it by its own id (the pick counts as a use). */
export const savedAfterEdit = (p: StoredPrompt, d: InlineDraft): StoredPrompt => ({ ...p, name: d.name.trim(), body: d.body.trim() });

type KeyLike = { key: string; metaKey: boolean; ctrlKey: boolean; altKey?: boolean; shiftKey?: boolean };

/** Cmd/Ctrl+Enter is Use once, the primary action; Escape cancels back to the list. */
export function inlineKey(e: KeyLike): "use-once" | "cancel" | null {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) return "use-once";
  return e.key === "Escape" ? "cancel" : null;
}

/** `E` on a focused row opens its inline editor. */
export const isEditKey = (e: KeyLike): boolean => (e.key === "e" || e.key === "E") && !e.metaKey && !e.ctrlKey && !e.altKey;
