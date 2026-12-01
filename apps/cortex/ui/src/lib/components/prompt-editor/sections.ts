import type { Component } from "svelte";
import type { EditorSectionId } from "$lib/prompt-editor-sections.js";
import type { PromptAttachments } from "$lib/prompt-attachments.js";
import PromptToolsField from "$lib/components/PromptToolsField.svelte";
import PromptRunSettingsField from "$lib/components/PromptRunSettingsField.svelte";

/** Props every editor section body takes: the attachments being edited (bindable) and a DOM id prefix. */
export interface SectionBodyProps {
  value: PromptAttachments;
  id?: string;
}

/**
 * The body for each registry id (`lib/prompt-editor-sections.ts`). Exhaustive on purpose: adding an
 * `EditorSectionId` without a component here fails the type check.
 */
export const SECTION_COMPONENTS: Record<EditorSectionId, Component<SectionBodyProps, Record<string, never>, "value">> = {
  tools: PromptToolsField,
  run: PromptRunSettingsField,
};
