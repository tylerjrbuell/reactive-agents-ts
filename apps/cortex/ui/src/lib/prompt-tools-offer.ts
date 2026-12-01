/**
 * What happens when a saved prompt that brings tools or run settings is picked: union the tools and
 * apply the settings (strategy, model + provider, workspace, skills) to the current agent config
 * (rules: `prompt-attachments.ts`, `prompt-run-hints.ts`), say what changed, and offer Undo. The three
 * pick sites (Beacon bar, Lab task field, chat composer) differ only in how they read and write their
 * config, so they pass `getCfg` / `apply` and share the rest.
 */
import { loadQuickbarCatalog, type QuickbarCatalog } from "./chat-quickbar-data.js";
import { loadProviderBlocks, type ProviderBlocks } from "./chat-provider-pick.js";
import {
  applyPromptAttachments,
  attachmentAvailability,
  attachmentNote,
  hasAttachments,
  undoPromptAttachments,
  type PromptAttachments,
  type PromptConfigPatch,
  type RunHintAvailability,
  type ToolSelectionFields,
} from "./prompt-attachments.js";
import { toast } from "./stores/toast-store.js";
import { checkWorkspace, type WorkspaceCheck } from "./workspace-api.js";

/** The caller's side: read the config as it is now, write a patch to it. */
export interface OfferTarget {
  getCfg: () => ToolSelectionFields;
  apply: (patch: PromptConfigPatch) => void | Promise<void>;
}

/** Injectable for tests; the defaults are the real catalog, lookups and toasts. */
export interface OfferDeps {
  loadCatalog: () => Promise<QuickbarCatalog>;
  /** Providers that cannot be used now; asked only when the prompt names a provider. */
  loadProviderBlocks?: () => Promise<ProviderBlocks>;
  /** The server's verdict on a directory; asked only when the prompt names a workspace. */
  checkWorkspace?: (path: string) => Promise<WorkspaceCheck>;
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

/**
 * What can be used now, looked up only for the hints the prompt carries. A lookup that fails leaves its
 * part out, so the hint applies (the server still refuses an unusable value when the agent is built).
 */
async function runAvailability(a: PromptAttachments, catalog: QuickbarCatalog | null, deps: OfferDeps): Promise<RunHintAvailability> {
  const blocks = a.provider ? await (deps.loadProviderBlocks ?? loadProviderBlocks)().catch(() => null) : null;
  const ws = a.workspace ? await (deps.checkWorkspace ?? checkWorkspace)(a.workspace).catch(() => null) : null;
  return {
    ...(a.strategy && catalog && catalog.strategies.length > 0 ? { strategies: new Set(catalog.strategies.map((s) => s.value)) } : {}),
    ...(blocks ? { providerBlocks: blocks } : {}),
    ...(a.workspace && ws && !ws.ok ? { workspaceProblems: { [a.workspace]: ws.error } } : {}),
  };
}

/** Apply a picked prompt's tools and run settings to `target`. A prompt that brings none does nothing. */
export async function offerPromptTools(
  prompt: { attachments: PromptAttachments },
  target: OfferTarget,
  deps: OfferDeps = defaultDeps,
): Promise<void> {
  if (!hasAttachments(prompt.attachments)) return;
  const catalog = await deps.loadCatalog().catch(() => null);
  const labels = new Map([...(catalog?.mcpServers ?? []), ...(catalog?.disabledMcpServers ?? [])].map((s) => [s.serverId, s.name]));
  const run = await runAvailability(prompt.attachments, catalog, deps);
  const r = applyPromptAttachments(target.getCfg(), prompt.attachments, catalog ? attachmentAvailability(catalog) : undefined, run);
  const note = attachmentNote(r, (n) => labels.get(n) ?? n);
  if (!r.patch) {
    if (note) deps.notify.info(note.title, note.message);
    return;
  }
  try {
    await target.apply(r.patch);
  } catch (e) {
    deps.notify.error("Could not apply the prompt", e instanceof Error ? e.message : String(e));
    return;
  }
  deps.notify.withUndo(note?.title ?? "Applied the prompt", note?.message, async () => {
    try {
      await target.apply(undoPromptAttachments(target.getCfg(), r));
    } catch (e) {
      deps.notify.error("Could not undo", e instanceof Error ? e.message : String(e));
    }
  });
}
