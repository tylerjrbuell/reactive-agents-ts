/**
 * Section registry of the saved-prompt editor: the collapsible parts under the core fields (name,
 * type, body, tags, which are always open). Each entry says what its collapsed header shows (a
 * one-line summary and a count badge); the drawer renders them in this order. A new section
 * (versioning, examples) is one entry here plus one component mapped in
 * `components/prompt-editor/sections.ts`, whose exhaustive `Record<EditorSectionId, ...>` makes the
 * compiler demand the component. Pure: no Svelte.
 */
import { attachmentSummary, runHintWords } from "./prompt-attachments.js";
import type { PromptDraft } from "./prompt-editor-state.js";

/** Every section id the editor knows. Extend this union and the registry together. */
export type EditorSectionId = "tools" | "run";

/** One collapsible editor section. */
export interface EditorSection {
  readonly id: EditorSectionId;
  readonly title: string;
  /** Open when the editor first shows. */
  readonly defaultOpen: boolean;
  /** One short line for the collapsed header; `label` words a saved server (its name, not its id). */
  readonly summary: (d: PromptDraft, label: (id: string) => string) => string;
  /** How many things the section brings; 0 shows no badge. */
  readonly badge: (d: PromptDraft) => number;
}

/** The registry, in display order. */
export const EDITOR_SECTIONS: readonly EditorSection[] = [
  {
    id: "tools",
    title: "Tools",
    defaultOpen: false,
    summary: (d, label) => attachmentSummary({ tools: d.attachments.tools, mcpServerIds: d.attachments.mcpServerIds }, label),
    badge: (d) => d.attachments.tools.length + d.attachments.mcpServerIds.length,
  },
  {
    id: "run",
    title: "Run settings",
    defaultOpen: false,
    summary: (d) => {
      const words = runHintWords(d.attachments);
      return words.length === 0 ? "Keeps the current settings" : words.join(", ");
    },
    badge: (d) => runHintWords(d.attachments).length,
  },
];

/** A section's header, resolved for one draft. */
export interface SectionSummary {
  readonly id: EditorSectionId;
  readonly title: string;
  readonly defaultOpen: boolean;
  readonly summary: string;
  readonly badge: number;
}

/** Every section's title, summary and badge for `d`, in display order. */
export function sectionSummaries(d: PromptDraft, label: (id: string) => string = (id) => id): SectionSummary[] {
  return EDITOR_SECTIONS.map((s) => ({ id: s.id, title: s.title, defaultOpen: s.defaultOpen, summary: s.summary(d, label), badge: s.badge(d) }));
}
