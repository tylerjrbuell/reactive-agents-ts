/**
 * Shared clipboard and export helpers for `ChatPanel.svelte`, plus typed
 * confirmation descriptors for destructive chat history actions.
 */
import { saveTextFile } from "./chat-download.js";
import { fetchExport, type ExportFormat } from "./chat-export.js";

/** Toast callbacks used by chat history utilities. */
export interface ChatActionToast {
  readonly success: (title: string, detail?: string) => void;
  readonly error: (title: string, detail?: string) => void;
}

/** Confirmation prompt copy for rewinding a conversation turn. */
export const REWIND_CONFIRM = {
  title: "Rewind here?",
  message: "This message and everything after it is removed from the chat.",
  confirmLabel: "Rewind",
} as const;

/** Confirmation prompt copy for clearing session context. */
export const CLEAR_CONTEXT_CONFIRM = {
  title: "Clear context?",
  message: "Messages are deleted. The session and its config stay.",
  confirmLabel: "Clear",
} as const;

/** Copy text to the system clipboard and notify via `toast`. */
export async function copyChatText(
  text: string,
  what: string,
  toast: ChatActionToast,
): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success("Copied", `${what} copied to clipboard`);
    return true;
  } catch {
    toast.error("Copy failed");
    return false;
  }
}

/** Download a formatted export of the active chat session. */
export async function exportChatConversation(
  baseUrl: string,
  sessionId: string,
  format: ExportFormat,
  toast: ChatActionToast,
): Promise<boolean> {
  const out = await fetchExport(baseUrl, sessionId, format);
  if (!out.ok) {
    toast.error("Export failed");
    return false;
  }
  saveTextFile(out.text, out.filename, out.mime);
  toast.success("Conversation exported", out.filename);
  return true;
}
