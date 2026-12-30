/**
 * Dedicated thin route for marking a chat session read:
 * `POST /api/chat/sessions/:sessionId/read`.
 */
import { Elysia } from "elysia";
import type { ChatSessionService } from "../services/chat-session-service.js";

/** Mount `POST /api/chat/sessions/:sessionId/read` without growing `api/chat.ts`. */
export const chatReadRouter = (svc: ChatSessionService) =>
  new Elysia().post("/sessions/:sessionId/read", ({ params, set }) => {
    if (!svc.getSession(params.sessionId)) {
      set.status = 404;
      return { error: "Session not found" };
    }
    svc.markRead(params.sessionId);
    return { ok: true };
  });
