/**
 * Cortex's toast store: the framework's toast queue (`createToaster`, ui-core `createToastQueue`),
 * one instance for the whole app. `<ToastContainer />` in the root layout draws it.
 *
 * Usage:
 *   import { toast } from "$lib/stores/toast-store.js";
 *   toast.success("Agent completed");
 *   toast.error("Run failed: timeout");
 *   toast.info("Connected to cortex");
 *   toast.prompt({ title, buttons, key });   // sticky, de-duped by key
 */
import { createToastQueue } from "@reactive-agents/ui-core";

export type { Toast, ToastButton, ToastKind } from "@reactive-agents/ui-core";

/** The app's toasts (imported from ui-core directly so plain-TS stores/tests never load the Svelte component barrel before SSR loader registration). */
export const toast = createToastQueue();

/** Key shared by every "Copied" toast, so repeated copies replace one another instead of stacking. */
export const COPIED_TOAST_KEY = "copied";

/** Success toast for a copy to the clipboard; a later copy replaces an earlier one still showing. */
export function toastCopied(message: string): string {
  return toast.success("Copied", message, undefined, COPIED_TOAST_KEY);
}
