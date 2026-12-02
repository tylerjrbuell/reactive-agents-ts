/**
 * The chat side of "a picked prompt brings tools": the composer's prompt library calls this, which
 * reads the ACTIVE session's stored agent config and PATCHes it (`chatStore.patchSessionConfig`,
 * the same path the slash commands use), so `ChatPanel` needs no wiring of its own.
 */
import { get } from "svelte/store";
import { chatStore } from "./stores/chat-store.js";
import { offerPromptTools, type OfferTarget } from "./prompt-tools-offer.js";
import type { PromptAttachments } from "./prompt-attachments.js";
import { applyPromptSnapshot, defaultSnapshotDeps, type SnapshotDeps } from "./prompt-snapshot-apply.js";
import type { PromptSnapshot } from "./prompt-snapshot.js";

interface SessionsState {
  readonly activeSessionId: string | null;
  readonly sessions: readonly { readonly sessionId: string; readonly agentConfig: Record<string, unknown> }[];
}

/** A target bound to the session active now, or null when there is none. `read` is called on every `getCfg`. */
export function activeSessionTarget(
  read: () => SessionsState,
  patch: (sessionId: string, patch: Record<string, unknown>) => void | Promise<void>,
): OfferTarget | null {
  const id = read().activeSessionId;
  if (id === null || !read().sessions.some((s) => s.sessionId === id)) return null;
  return {
    getCfg: () => read().sessions.find((s) => s.sessionId === id)?.agentConfig ?? {},
    apply: (p) => patch(id, { ...p }),
  };
}

/** Apply a picked prompt's tools to the active chat session (no-op without one). */
export function offerPromptToolsToChat(prompt: { attachments: PromptAttachments }): void {
  const target = activeSessionTarget(() => get(chatStore), (id, p) => chatStore.patchSessionConfig(id, p));
  if (target) void offerPromptTools(prompt, target);
}

/**
 * The chat composer's pick: restore the prompt's snapshot (config, then a /loop or goal, each
 * confirmed and undoable: `prompt-snapshot-apply.ts`), insert the text unless a loop or goal took
 * it, then offer its tools. A prompt without a snapshot only inserts the text and offers tools.
 */
export async function usePromptInChat(
  text: string,
  prompt: { name: string; attachments: PromptAttachments; snapshot?: PromptSnapshot | null },
  insert: (text: string) => void | Promise<void>,
  deps: SnapshotDeps = defaultSnapshotDeps,
): Promise<void> {
  const outcome = await applyPromptSnapshot(prompt, text, deps);
  if (outcome.insertText) await insert(text);
  offerPromptToolsToChat(prompt);
}
