/**
 * Dedicated thin route for Chat Inspector `Tool Surface` inspection (`#653`):
 * `GET /api/chat/sessions/:sessionId/tool-surface?runId=...`.
 */
import { Elysia, t } from "elysia";
import type { ChatSessionService } from "../services/chat-session-service.js";
import type { CortexDb } from "../db/toolset-queries.js";
import { resolveChatToolSurface } from "../services/chat-tool-surface.js";

/** Mount `GET /api/chat/sessions/:sessionId/tool-surface` without growing `api/chat.ts`. */
export const chatToolSurfaceRouter = (svc: ChatSessionService, db: CortexDb) =>
  new Elysia().get(
    "/sessions/:sessionId/tool-surface",
    ({ params, query, set }) => {
      const session = svc.getSession(params.sessionId);
      if (!session) {
        set.status = 404;
        return { error: `Chat session not found: ${params.sessionId}` };
      }
      return resolveChatToolSurface(
        db,
        {
          sessionId: session.sessionId,
          agentConfig: session.agentConfig as Record<string, unknown>,
          mode: session.mode,
        },
        { ...(query.runId ? { runId: query.runId } : {}) },
      );
    },
    { query: t.Object({ runId: t.Optional(t.String()) }) },
  );
