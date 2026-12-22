/**
 * Async UI actions for live steering (regular Chat + Autonomic Home Chat) and
 * worker drill-in steer / continue (`ChatPanel.svelte` stays a thin wiring file).
 */
import { continueBotWorkerApi, steerBotWorkerApi } from "../bot-workers.js";
import type { ChatWorkerContext } from "../chat-live-steer.js";
import { autonomicsStore } from "./autonomics-store.js";
import { chatSteering } from "./chat-steering.js";
import { chatStore } from "./chat-store.js";
import { toast } from "./toast-store.js";

/** Steer a running worker drill-in or active chat / background-work session directly. */
export async function runLiveSteer(params: {
  readonly sessionId: string;
  readonly text: string;
  readonly sending: boolean;
  readonly backgroundActiveCount: number;
  readonly workerContext?: ChatWorkerContext | null;
}): Promise<boolean> {
  const { sessionId, text, sending, backgroundActiveCount, workerContext } = params;
  const trimmed = text.trim();
  if (!trimmed) return false;

  if (workerContext && workerContext.status === "running") {
    const res = await steerBotWorkerApi(workerContext.botId, workerContext.workerId, trimmed);
    if (!res.ok) {
      toast.error("Could not steer subagent", res.error);
      return false;
    }
    chatSteering.recordQueuedChip(sessionId, res.data.id, trimmed);
    return true;
  }

  const answer = await chatSteering.steerLive(sessionId, trimmed, {
    allowWake: !sending && backgroundActiveCount > 0,
  });
  if (!answer.ok) {
    toast.error("Could not steer running work", answer.message);
    return false;
  }
  if (answer.mode === "wake-continuation") {
    // Server started a detached continuation turn; attach immediately so the user sees it stream live.
    await chatStore.selectSession(sessionId);
  }
  return true;
}

/** Continue a finished subagent worker with preserved context via `/workers/:workerId/continue`. */
export async function runWorkerContinue(params: {
  readonly workerContext: ChatWorkerContext;
  readonly text: string;
}): Promise<boolean> {
  const { workerContext, text } = params;
  const trimmed = text.trim();
  if (!trimmed) return false;

  const res = await continueBotWorkerApi(workerContext.botId, workerContext.workerId, trimmed);
  if (!res.ok) {
    toast.error("Could not continue subagent", res.error);
    return false;
  }
  void autonomicsStore.refresh();
  await chatStore.selectSession(res.data.sessionId);
  return true;
}
