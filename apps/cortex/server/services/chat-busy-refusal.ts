/**
 * Recognise a chat turn refused because the session is busy (`ChatSessionBusyError`, or its subclass
 * `ChatApprovalPendingError` while a turn waits on an approval).
 *
 * Matched by `name`, not `instanceof`: `chat-turn-executor.ts` pulls in the whole op registry, and the
 * wake services that need this check are imported by that registry's graph (an import cycle otherwise).
 */
export function isChatBusyRefusal(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("name" in err)) return false;
  return err.name === "ChatSessionBusyError" || err.name === "ChatApprovalPendingError";
}
