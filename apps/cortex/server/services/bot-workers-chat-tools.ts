/**
 * Cortex Chat parity tools for Dynamic Subagent Workers (Item 179).
 *
 * Calls the exact same `services/bot-workers.ts` functions as the REST API
 * and UI (`AutonomicsSidebarList` + `BotWorkersSection`). Fail-closed policy
 * validation enforces `child ⊆ parent` tool posture narrowing.
 */
import { Schema } from "effect";
import { defineTool, type DefinedTool } from "@reactive-agents/tools";
import {
  clearCompletedBotWorkers,
  listBotWorkers,
  messageBotWorker,
  spawnBotWorker,
  stopBotWorker,
  type BotWorkersDb,
} from "./bot-workers.js";
import { getBotWorkerWakeupService } from "./bot-worker-wakeup.js";

/** Tool names registered for dynamic subagent worker chat parity. */
export const BOT_WORKER_CHAT_TOOL_NAMES = [
  "spawn_worker",
  "list_workers",
  "message_worker",
  "stop_worker",
  "clear_completed_workers",
] as const;

/** Dependencies for {@link makeBotWorkersChatTools}. */
export interface BotWorkersChatToolsDeps {
  readonly db: BotWorkersDb;
  readonly onMutated?: ((event: { readonly action: "update"; readonly id: string }) => void) | undefined;
  /** True when `spawn-agent`/`manage-agents` are active on the same surface so descriptions disambiguate persistent Bot workers from ephemeral in-run subagents. */
  readonly hasDynamicSubAgents?: boolean | undefined;
}

const optStr = (description: string) => Schema.optional(Schema.String.annotations({ description }));

const SpawnWorkerInput = Schema.Struct({
  parentBotId: Schema.String.annotations({ description: "Parent Bot id under which to spawn this worker." }),
  name: Schema.String.annotations({ description: "Display name for the subagent worker." }),
  slug: optStr("Optional lowercase slug (1-64 chars, auto-generated from name when omitted)."),
  provider: optStr("Optional LLM provider id (inherits parent Bot provider when omitted)."),
  model: optStr("Optional model id (inherits parent Bot model when omitted)."),
  toolPosture: Schema.optional(
    Schema.Literal("read-only", "explicit", "auto").annotations({
      description: 'Tool posture narrowed to child <= parent: "read-only" (default), "explicit", or "auto".',
    }),
  ),
  budgetCapUsd: Schema.optional(
    Schema.Number.annotations({ description: "Optional per-worker spend cap in USD (positive number)." }),
  ),
  systemPrompt: optStr("Optional custom system instructions for this worker."),
  wakeParentOnDone: Schema.optional(
    Schema.Boolean.annotations({
      description:
        "Register a reactive WaitService wait so the parent Bot wakes automatically when this worker completes or asks a question (default true).",
    }),
  ),
});

const ListWorkersInput = Schema.Struct({
  parentBotId: Schema.String.annotations({ description: "Parent Bot id whose subagent workers to list." }),
});

const MessageWorkerInput = Schema.Struct({
  parentBotId: Schema.String.annotations({ description: "Parent Bot id owning the worker." }),
  workerId: Schema.String.annotations({ description: "Worker id or slug to message." }),
  message: Schema.String.annotations({ description: "Directive message to append to the worker's dedicated chat session." }),
});

const StopWorkerInput = Schema.Struct({
  parentBotId: Schema.String.annotations({ description: "Parent Bot id owning the worker." }),
  workerId: Schema.String.annotations({ description: "Worker id or slug to stop." }),
});

const ClearCompletedWorkersInput = Schema.Struct({
  parentBotId: Schema.String.annotations({ description: "Parent Bot id whose non-running workers to archive/clear." }),
});

/** Build the 5 flat `Effect.Schema` chat parity tools for dynamic subagent workers. */
export function makeBotWorkersChatTools(deps: BotWorkersChatToolsDeps): readonly DefinedTool[] {
  const { db, onMutated, hasDynamicSubAgents = false } = deps;

  const spawnWorkerTool = defineTool({
    name: "spawn_worker",
    description: hasDynamicSubAgents
      ? "Spawn a persistent child Bot worker with its own dedicated sidebar chat session (use spawn-agent/spawn-agents for ephemeral in-run subagents). Enforces fail-closed monotonic child <= parent tool posture narrowing."
      : "Spawn a dynamic subagent worker under a parent Bot with a dedicated chat session. Enforces fail-closed monotonic child <= parent tool posture narrowing.",
    input: SpawnWorkerInput,
    riskLevel: "medium",
    mutatesExternalState: true,
    handler: async (args) => {
      const res = spawnBotWorker(db, args.parentBotId, {
        name: args.name,
        ...(args.slug !== undefined ? { slug: args.slug } : {}),
        ...(args.provider !== undefined ? { provider: args.provider } : {}),
        ...(args.model !== undefined ? { model: args.model } : {}),
        ...(args.toolPosture !== undefined ? { toolPosture: args.toolPosture } : {}),
        ...(args.budgetCapUsd !== undefined ? { budgetCapUsd: args.budgetCapUsd } : {}),
        ...(args.systemPrompt !== undefined ? { systemPrompt: args.systemPrompt } : {}),
        ...(args.wakeParentOnDone !== undefined ? { wakeParentOnDone: args.wakeParentOnDone } : {}),
      });
      if (!res.ok) return `error: [${res.code}] ${res.error}`;
      if (args.wakeParentOnDone !== false) {
        const wakeup = getBotWorkerWakeupService();
        if (wakeup) {
          await wakeup.registerWorkerWaits({
            parentBotId: args.parentBotId,
            workerId: res.worker.id,
          });
        }
      }
      onMutated?.({ action: "update", id: args.parentBotId });
      return JSON.stringify({ ok: true, worker: res.worker, wakeRegistered: args.wakeParentOnDone !== false });
    },
  });

  const listWorkersTool = defineTool({
    name: "list_workers",
    description: hasDynamicSubAgents
      ? "List persistent child Bot workers (separate sidebar chat sessions) for a parent Bot with status, model/provider, posture, and dedicated sessionId. For ephemeral in-run subagents spawned with spawn-agent, use manage-agents instead."
      : "List dynamic subagent workers for a parent Bot with status, model/provider, posture, and dedicated sessionId.",
    input: ListWorkersInput,
    riskLevel: "low",
    mutatesExternalState: false,
    handler: async (args) => {
      const res = listBotWorkers(db, args.parentBotId);
      if (!res.ok) return `error: [${res.code}] ${res.error}`;
      return JSON.stringify({ botId: res.botId, workers: res.workers });
    },
  });

  const messageWorkerTool = defineTool({
    name: "message_worker",
    description: hasDynamicSubAgents
      ? "Send a steering message directly into a persistent child Bot worker's dedicated sidebar chat session (use manage-agents to steer ephemeral in-run subagents)."
      : "Send a steering message directly into a subagent worker's dedicated chat session.",
    input: MessageWorkerInput,
    riskLevel: "medium",
    mutatesExternalState: true,
    handler: async (args) => {
      const res = messageBotWorker(db, args.parentBotId, args.workerId, args.message);
      if (!res.ok) return `error: [${res.code}] ${res.error}`;
      onMutated?.({ action: "update", id: args.parentBotId });
      return JSON.stringify({
        ok: true,
        worker: res.worker,
        sessionId: res.sessionId,
      });
    },
  });

  const stopWorkerTool = defineTool({
    name: "stop_worker",
    description: hasDynamicSubAgents
      ? "Stop a running or idle persistent child Bot worker (use manage-agents to stop ephemeral in-run subagents)."
      : "Stop a running or idle subagent worker under a parent Bot.",
    input: StopWorkerInput,
    riskLevel: "medium",
    mutatesExternalState: true,
    handler: async (args) => {
      const res = stopBotWorker(db, args.parentBotId, args.workerId);
      if (!res.ok) return `error: [${res.code}] ${res.error}`;
      const wakeup = getBotWorkerWakeupService();
      if (wakeup) await wakeup.cancelWorkerWaits(res.worker.id);
      onMutated?.({ action: "update", id: args.parentBotId });
      return JSON.stringify({ ok: true, worker: res.worker });
    },
  });

  const clearCompletedWorkersTool = defineTool({
    name: "clear_completed_workers",
    description: hasDynamicSubAgents
      ? "Archive all completed, failed, stopped, or idle persistent child Bot workers while preserving currently running workers (does not affect ephemeral in-run subagents)."
      : "Archive all completed, failed, stopped, or idle subagent workers under a parent Bot while preserving currently running workers.",
    input: ClearCompletedWorkersInput,
    riskLevel: "low",
    mutatesExternalState: true,
    handler: async (args) => {
      const res = clearCompletedBotWorkers(db, args.parentBotId);
      if (!res.ok) return `error: [${res.code}] ${res.error}`;
      onMutated?.({ action: "update", id: args.parentBotId });
      return JSON.stringify({
        ok: true,
        botId: res.botId,
        clearedCount: res.clearedCount,
        clearedIds: res.clearedIds,
      });
    },
  });

  return [
    spawnWorkerTool,
    listWorkersTool,
    messageWorkerTool,
    stopWorkerTool,
    clearCompletedWorkersTool,
  ];
}
