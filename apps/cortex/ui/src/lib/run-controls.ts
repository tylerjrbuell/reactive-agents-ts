/**
 * Cortex's wording of what Pause and Stop tell the person. The rules (`interruptToast`, `controlAckOf`)
 * live in `@reactive-agents/ui-core`; this file only fixes where Continue shows up in Cortex and how to
 * turn on Durable runs. Requests: `stores/chat-stream.ts` (chat) and `stores/run-store.ts` (desk runs).
 */
import { interruptToast, type InterruptAnswer, type InterruptToast } from "@reactive-agents/ui-core";

/** The chat Pause toast: Continue appears under the reply. */
export const pauseToast = (answer: InterruptAnswer): InterruptToast => interruptToast("pause", answer, "under the reply", "Turn on Durable runs with /durable");

/** The desk-run Pause / Stop toast: Continue shows on the Runs page. */
export const deskInterruptToast = (kind: "pause" | "stop", answer: InterruptAnswer): InterruptToast =>
  interruptToast(kind, answer, "from the Runs page", "Turn on Durable runs (Lab · Execution)");
