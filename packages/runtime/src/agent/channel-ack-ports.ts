/**
 * Narration port for routed channel sessions (`ack.source: "narration"`): text the agent streams
 * before its first tool call is forwarded to `turn.onProgress`. No ack source runs a completion of
 * its own; the narration is the agent's own turn.
 */
import { makeSessionHistoryStore } from "./session-store.js";
import type { AgentStreamEvent } from "../stream-types.js";
import type { ReactiveAgentBuilder } from "../builder.js";
import type { ChannelAgentHandle } from "./channel-router-resolver.js";

/**
 * Environment line every channel-routed agent gets, so the default narration ack has pre-tool text
 * to forward. Rides the Environment block (`withEnvironment`), which is additive: a custom system
 * prompt would replace the agent's default persona instead.
 */
export const CHANNEL_NARRATION_ENVIRONMENT: Readonly<Record<string, string>> = {
  "Chat replies": "If you need tools, first say in one short sentence what you are about to do.",
};

/** The result of a streamed routed turn. */
export interface StreamedTurn {
  readonly text: string;
  readonly tokens: number;
  readonly cost: number;
}

/**
 * Drain a full-density stream. Text written before the first tool call is forwarded once, when that
 * call starts (so a final answer is never mistaken for narration). A throwing `onProgress` is
 * swallowed: narration must never fail the turn. A stream that errors or ends without a completion
 * rejects.
 */
export const drainWithNarration = async (
  stream: AsyncIterable<AgentStreamEvent>,
  onProgress: ((text: string) => void) | undefined,
): Promise<StreamedTurn> => {
  let pre = "";
  let toolSeen = false;
  for await (const event of stream) {
    if (event._tag === "TextDelta" && !toolSeen) {
      pre += event.text;
    } else if (event._tag === "ToolCallStarted" && !toolSeen) {
      toolSeen = true;
      const narration = pre.trim();
      if (narration.length > 0 && onProgress) {
        try {
          onProgress(narration);
        } catch {
          // narration is best effort
        }
      }
    } else if (event._tag === "StreamError") {
      return Promise.reject(event.cause);
    } else if (event._tag === "StreamCompleted") {
      return { text: event.output, tokens: event.metadata.tokensUsed, cost: event.metadata.cost };
    }
  }
  return Promise.reject("stream ended without a completion");
};

/**
 * Adapt a built agent to a `ChannelAgentHandle`, adding the persisted-history port
 * (`clearSessionHistory`). Use when wiring a custom channel resolver.
 */
export const toChannelHandle = (agent: Awaited<ReturnType<ReactiveAgentBuilder["build"]>>): ChannelAgentHandle => ({
  agentId: agent.agentId,
  dispose: () => agent.dispose(),
  session: (options) => agent.session(options),
  run: (text) => agent.run(text),
  clearSessionHistory: makeSessionHistoryStore(agent.runtime, agent.agentId).clear,
});
