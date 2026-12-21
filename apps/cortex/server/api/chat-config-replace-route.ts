import { Elysia, t } from "elysia";
import type { ChatSessionService } from "../services/chat-session-service.js";
import { boundAgentOf } from "../services/chat-agent-binding.js";
import { withCheckedWorkspace } from "../services/workspace-dir.js";

/** Keys the session itself owns; a replace leaves them as they are. */
const KEPT = new Set(["runId", "boundAgent", "botId", "isBotHomeChat", "parentBotId", "workerId", "workerSlug", "isBotWorkerChat"]);

/**
 * The patch that makes `current` become exactly `next` through the one merge path
 * (`updateSessionConfig`): every key `next` lacks is set to `undefined`, which the stored JSON drops.
 * Session-owned keys (`runId`, `boundAgent`) are never cleared. Pure.
 */
export function replacePatch(current: Readonly<Record<string, unknown>>, next: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const clear: Record<string, unknown> = {};
  for (const k of Object.keys(current)) if (!KEPT.has(k) && !(k in next)) clear[k] = undefined;
  const own: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next)) if (!KEPT.has(k)) own[k] = v;
  return { ...clear, ...own };
}

/**
 * `PUT /api/chat/sessions/:id/config`: replace the session's agent config with a prompt snapshot's
 * (exactly: keys the snapshot lacks are cleared). A session bound to a saved agent refuses (409): its
 * config is that agent's, and a snapshot would silently detach it. The workspace is checked first,
 * like every other config write.
 */
export const chatConfigReplaceRoute = (svc: ChatSessionService) =>
  new Elysia({ prefix: "/api/chat" }).put(
    "/sessions/:sessionId/config",
    async ({ params, body, set }) => {
      const current = svc.sessionConfig(params.sessionId);
      if (!current) {
        set.status = 404;
        return { error: `Chat session ${params.sessionId} not found` };
      }
      const bound = boundAgentOf(current);
      if (bound) {
        set.status = 409;
        return { error: `This chat is bound to the agent "${bound.name}". Detach it before applying a prompt's configuration.` };
      }
      const checked = withCheckedWorkspace(body.config as { workspace?: string; additionalRoots?: unknown });
      if (!checked.ok) {
        set.status = 400;
        return { error: checked.error };
      }
      await svc.updateSessionConfig(params.sessionId, replacePatch(current, checked.patch));
      return { ok: true };
    },
    { body: t.Object({ config: t.Record(t.String(), t.Unknown()) }) },
  );
