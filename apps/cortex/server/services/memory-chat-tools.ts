/**
 * Cortex Chat parity tools for Bot Pinned Core, Tier-0 `tidyMemory`, and
 * Zettelkasten Graph (`pin_memory`, `tidy_memory`, `memory_graph`).
 *
 * Delegates 100% to the shared `MemoryInspector` + `memory-tidy-service.ts`
 * (backed directly by `@reactive-agents/memory`), emitting `cortex.resource.changed`
 * (`resource: "memory"`) on mutations so UI and Chat stay live-synced.
 */
import { Schema } from "effect";
import { defineTool, type DefinedTool } from "@reactive-agents/tools";
import type { MemoryTidyPolicy } from "@reactive-agents/memory";
import type { CortexDb } from "../db/toolset-queries.js";
import type { MemoryInspector } from "./memory-inspector.js";
import { getTidySchedule, recordTidyScheduleRun } from "./memory-tidy-service.js";
import { emitResourceChanged } from "./resource-events.js";

/** Chat tool names for Bot memory pin/tidy/graph parity. */
export const MEMORY_CHAT_TOOL_NAMES = [
  "pin_memory",
  "tidy_memory",
  "memory_graph",
] as const;

const optStr = (description: string) => Schema.optional(Schema.String.annotations({ description }));
const optNum = (description: string) => Schema.optional(Schema.Number.annotations({ description }));
const optBool = (description: string) => Schema.optional(Schema.Boolean.annotations({ description }));

const PinMemoryInput = Schema.Struct({
  agentId: Schema.String.annotations({ description: "Target bot or agent id." }),
  entryId: Schema.String.annotations({ description: "Semantic memory entry id to pin or unpin." }),
  pinned: Schema.Boolean.annotations({ description: "True to pin into core memory, false to unpin." }),
});

const TidyMemoryInput = Schema.Struct({
  agentId: Schema.String.annotations({ description: "Target bot or agent id." }),
  dryRun: optBool("When true, preview counts with zero mutations (default false)."),
  maxSemanticEntries: optNum("Optional cap on total semantic entries (pinned entries are never pruned)."),
  episodicRetentionDays: optNum("Optional episodic retention window in days."),
  scrubPoison: optBool("Whether to retroactively scrub poisoned unpinned semantic entries (default true)."),
  deduplicate: optBool("Whether to collapse duplicate semantic entries (default true)."),
});

const MemoryGraphInput = Schema.Struct({
  agentId: Schema.String.annotations({ description: "Target bot or agent id." }),
  startId: optStr("Optional semantic entry id to traverse from."),
  depth: optNum("Traversal depth from startId (1 to 4, default 2)."),
});

/** Build the 3 Cortex Chat memory parity tools backed by `MemoryInspector`. */
export function makeMemoryChatTools(deps: {
  readonly inspector: MemoryInspector;
  readonly db?: CortexDb | undefined;
}): readonly DefinedTool[] {
  const { inspector, db } = deps;

  const pinTool = defineTool({
    name: "pin_memory",
    description:
      "Pin or unpin a semantic memory entry in a bot's Pinned Core so tidyMemory never prunes or expires it.",
    input: PinMemoryInput,
    riskLevel: "low",
    mutatesExternalState: true,
    handler: async (args) => {
      const res = await inspector.setPinned(args.agentId, args.entryId, args.pinned);
      if (!res.ok) return { error: res.error };
      emitResourceChanged("memory", args.pinned ? "pin" : "unpin", args.entryId);
      return {
        agentId: args.agentId,
        id: res.value.id,
        pinned: res.value.pinned,
        summary: res.value.summary || res.value.content,
      };
    },
  });

  const tidyTool = defineTool({
    name: "tidy_memory",
    description:
      "Run deterministic zero-token Tier-0 tidyMemory maintenance (dedupe, expire episodic, scrub poison, preserve pinned core) in dry-run preview or live mode.",
    input: TidyMemoryInput,
    riskLevel: "low",
    mutatesExternalState: true,
    effectOf: (args) => (args.dryRun === true ? "read" : "write"),
    handler: async (args) => {
      const saved = db ? getTidySchedule(db, args.agentId) : null;
      const policy: MemoryTidyPolicy = {
        maxSemanticEntries: args.maxSemanticEntries ?? saved?.maxSemanticEntries,
        episodicRetentionDays: args.episodicRetentionDays ?? saved?.episodicRetentionDays,
        scrubPoison: args.scrubPoison ?? saved?.scrubPoison,
        ...(args.deduplicate !== undefined ? { deduplicate: args.deduplicate } : {}),
        dryRun: args.dryRun ?? false,
      };
      const res = await inspector.tidy(args.agentId, policy);
      if (!res.ok) return { error: res.error };
      if (!res.value.dryRun) {
        if (db) recordTidyScheduleRun(db, args.agentId, res.value);
        emitResourceChanged("memory", "tidy", args.agentId);
      }
      return res.value;
    },
  });

  const graphTool = defineTool({
    name: "memory_graph",
    description:
      "Inspect an agent's Zettelkasten memory graph (semantic nodes and typed links, optionally traversed from startId).",
    input: MemoryGraphInput,
    riskLevel: "low",
    mutatesExternalState: false,
    handler: async (args) => {
      const res = await inspector.getGraph(args.agentId, {
        ...(args.startId ? { startId: args.startId } : {}),
        ...(args.depth !== undefined ? { depth: args.depth } : {}),
      });
      if (!res.ok) return { error: res.error };
      return res.value;
    },
  });

  return [pinTool, tidyTool, graphTool];
}
