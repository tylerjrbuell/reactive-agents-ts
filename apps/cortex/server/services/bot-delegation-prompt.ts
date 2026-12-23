/**
 * Proactive delegation prompt guidance for Orchestrator and dynamic-subagent Bots.
 *
 * Kept concise and local-model-friendly so Bots with `role === "orchestrator"`
 * coordinate multi-part work via parallel workers/subagents by default without
 * over-spawning on trivial single-step questions.
 */

/** Options for {@link buildBotDelegationSystemLines}. */
export interface BotDelegationPromptOptions {
  readonly role?: string | undefined;
  readonly dynamicSubAgents?: boolean | undefined;
  readonly botId?: string | undefined;
  readonly hasWorkerTools?: boolean | undefined;
}

/**
 * Build concise system prompt lines for a Bot's delegation behavior.
 * Returns an empty array for regular specialist bots without `dynamicSubAgents`.
 */
export function buildBotDelegationSystemLines(
  opts: BotDelegationPromptOptions,
): readonly string[] {
  const isOrchestrator = opts.role === "orchestrator";
  const hasDynamic = opts.dynamicSubAgents === true;
  const botRef = opts.botId ? ` (parentBotId: "${opts.botId}")` : "";

  if (isOrchestrator) {
    const disambiguation =
      opts.hasWorkerTools && hasDynamic
        ? " Ephemeral in-run subagents use spawn-agent/spawn-agents/manage-agents; persistent sidebar Bot workers use cortex ops worker.spawn, worker.list, worker.message, and worker.stop."
        : "";
    const workerNote = opts.hasWorkerTools
      ? ` You also have governed fleet & worker operations via the cortex tool (team.list, team.get, team.update, worker.spawn, worker.list, worker.message, worker.stop, worker.clear)${botRef}.${disambiguation}`
      : "";
    return [
      "Orchestrator Operating Rule (MANDATORY): You are a Coordinator by default. " +
        "When a user request involves 2 or more independent topics, entities, or parallelizable research/analysis subtasks, " +
        "DO NOT run per-topic research or lookup tools inline yourself. " +
        "1) On your VERY FIRST tool call, immediately fan out in parallel using spawn-agents or spawn-agent (one focused subagent per topic/subtask, e.g. research-topic-a, research-topic-b) — or cortex op worker.spawn for persistent workers. " +
        "2) Wait for the subagents to return, then synthesize their findings concisely. " +
        "3) Only answer directly without spawning for trivial single-step questions (e.g. a greeting or single fact). " +
        "Every spawned subagent appears live under this Bot in the sidebar so the user can inspect its transcript and follow up with it directly." +
        workerNote,
    ];
  }

  if (hasDynamic) {
    return [
      "Subagent Delegation: Whenever a task splits into 2 or more independent parallel lookups or research subtasks, " +
        "you can spin up parallel subagents with spawn-agent / spawn-agents" +
        (opts.hasWorkerTools ? ` or cortex op worker.spawn${botRef}` : "") +
        " and synthesize their results. Spawned workers appear under this Bot in the sidebar for inspection and direct follow-up.",
    ];
  }

  return [];
}
