/**
 * Bidirectional sync from Bot Home Chat `PATCH /api/chat/sessions/:id/config`
 * back to the bound Bot's `cortex_agents` record.
 *
 * Kept separate from `bot-home-chat.ts` so `autonomics.ts` <-> `bot-home-chat.ts`
 * remains strictly acyclic.
 */
import { updateAutonomic, type AutonomicsDb, type AutonomicsGateway } from "./autonomics.js";
import { extractBotPatchFromHomeChatPatch, findBotIdForHomeSession } from "./bot-home-chat.js";
import { emitResourceChanged } from "./resource-events.js";

/** Result of syncing a Home Chat config patch back to its bound Bot. */
export type HomeChatBotSyncResult =
  | { readonly synced: false }
  | { readonly synced: true; readonly botId: string; readonly ok: boolean };

/**
 * If `sessionId` is a Bot's Home Chat session and `patch` modifies any
 * Bot-managed field (`toolPosture`, `provider`, `model`, `maxIterations`,
 * `strategy`, `systemPrompt`, `askBeforeRiskyTools`, `budget`, `mcpServerIds`),
 * persist the change to the Bot record via {@link updateAutonomic} and broadcast
 * an `autonomics` resource change event so all panes stay in sync across reload.
 */
export async function syncHomeChatPatchToBot(
  db: AutonomicsDb,
  gateway: AutonomicsGateway,
  sessionId: string,
  patch: Record<string, unknown>,
): Promise<HomeChatBotSyncResult> {
  const botId = findBotIdForHomeSession(db, sessionId);
  if (!botId) return { synced: false };

  const botPatch = extractBotPatchFromHomeChatPatch(patch);
  if (!botPatch) return { synced: false };

  const res = await updateAutonomic(db, gateway, botId, botPatch);
  if (res.ok) {
    emitResourceChanged("autonomics", "update", botId);
  }
  return { synced: true, botId, ok: res.ok };
}
