/**
 * The chat side of "a picked prompt brings tools": the composer's prompt library calls this, which
 * reads the ACTIVE session's stored agent config and PATCHes it (`chatStore.patchSessionConfig`,
 * the same path the slash commands use), so `ChatPanel` needs no wiring of its own.
 */
import { get } from "svelte/store";
import { chatStore } from "./stores/chat-store.js";
import { offerPromptTools, type OfferTarget } from "./prompt-tools-offer.js";
import type { PromptAttachments } from "./prompt-attachments.js";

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
