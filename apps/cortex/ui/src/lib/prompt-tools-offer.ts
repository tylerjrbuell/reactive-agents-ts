/**
 * What happens when a saved prompt that brings tools is picked: union them into the current agent
 * config (rules: `prompt-attachments.ts`), say what was added, and offer Undo. The three pick
 * sites (Beacon bar, Lab task field, chat composer) differ only in how they read and write their
 * config, so they pass `getCfg` / `apply` and share the rest.
 */
import { loadQuickbarCatalog, type QuickbarCatalog } from "./chat-quickbar-data.js";
import {
  applyPromptAttachments,
  attachmentAvailability,
  attachmentNote,
  hasAttachments,
  undoPromptAttachments,
  type PromptAttachments,
  type ToolSelectionFields,
  type ToolSelectionPatch,
} from "./prompt-attachments.js";
import { toast } from "./stores/toast-store.js";

/** The caller's side: read the config as it is now, write a tool-selection patch to it. */
export interface OfferTarget {
  getCfg: () => ToolSelectionFields;
  apply: (patch: ToolSelectionPatch) => void | Promise<void>;
}

/** Injectable for tests; the defaults are the real catalog and toasts. */
export interface OfferDeps {
  loadCatalog: () => Promise<QuickbarCatalog>;
  notify: {
    info: (title: string, message?: string) => void;
    withUndo: (title: string, message: string | undefined, onUndo: () => void | Promise<void>) => void;
    error: (title: string, message?: string) => void;
  };
}

const UNDO_KEY = "prompt-attachments";

const defaultDeps: OfferDeps = {
  loadCatalog: loadQuickbarCatalog,
  notify: {
    info: (title, message) => void toast.info(title, message, undefined, UNDO_KEY),
    withUndo: (title, message, onUndo) =>
      void toast.prompt({ kind: "info", title, message, durationMs: 10000, key: UNDO_KEY, buttons: [{ label: "Undo", variant: "ghost", onClick: onUndo }] }),
    error: (title, message) => void toast.error(title, message),
  },
};

/** Apply a picked prompt's tools to `target`. A prompt that brings none does nothing. */
export async function offerPromptTools(
  prompt: { attachments: PromptAttachments },
  target: OfferTarget,
  deps: OfferDeps = defaultDeps,
): Promise<void> {
  if (!hasAttachments(prompt.attachments)) return;
  const catalog = await deps.loadCatalog().catch(() => null);
  const labels = new Map([...(catalog?.mcpServers ?? []), ...(catalog?.disabledMcpServers ?? [])].map((s) => [s.serverId, s.name]));
  const r = applyPromptAttachments(target.getCfg(), prompt.attachments, catalog ? attachmentAvailability(catalog) : undefined);
  const note = attachmentNote(r, (n) => labels.get(n) ?? n);
  if (!r.patch) {
    if (note) deps.notify.info(note.title, note.message);
    return;
  }
  try {
    await target.apply(r.patch);
  } catch (e) {
    deps.notify.error("Could not add the prompt's tools", e instanceof Error ? e.message : String(e));
    return;
  }
  deps.notify.withUndo(note?.title ?? "Added tools", note?.message, async () => {
    try {
      await target.apply(undoPromptAttachments(target.getCfg(), r));
    } catch (e) {
      deps.notify.error("Could not undo", e instanceof Error ? e.message : String(e));
    }
  });
}
