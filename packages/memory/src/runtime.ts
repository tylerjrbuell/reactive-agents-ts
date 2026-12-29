import { Layer } from "effect";
import { WorkingMemoryServiceLive } from "./services/working-memory.js";
import { makeSemanticMemoryServiceLive } from "./services/semantic-memory.js";
import { EpisodicMemoryServiceLive } from "./services/episodic-memory.js";
import { ProceduralMemoryServiceLive } from "./services/procedural-memory.js";
import { MemoryFileSystemLive } from "./fs/memory-file-system.js";
import { makeMemorySearchServiceLive } from "./search.js";
import { ZettelkastenServiceLive } from "./indexing/zettelkasten.js";
import { PlanStoreServiceLive } from "./services/plan-store.js";
import { MemoryServiceLive } from "./services/memory-service.js";
import { AgentMemoryFromMemoryService } from "./services/agent-memory-adapter.js";
import { MemoryDatabaseLive } from "./database.js";
import { makeMemoryExtractorLive, MemoryExtractorTier2Live } from "./extraction/memory-extractor.js";
import { CompactionServiceLive } from "./compaction/compaction-service.js";
import type { MemoryConfig, MemoryLLM } from "./types.js";
import { defaultMemoryConfig } from "./types.js";

/**
 * Create the complete memory layer.
 *
 * Tier 1 (zero deps): FTS5 full-text search only.
 * Tier 2 (sqlite-vec): FTS5 + KNN vector search.
 *
 * Usage:
 *   const MemoryLive = createMemoryLayer("1", { agentId: "my-agent" });
 *   myProgram.pipe(Effect.provide(MemoryLive));
 */
export const createMemoryLayer = (
  tier: "1" | "2",
  configOverrides?: Partial<MemoryConfig> & { agentId: string },
  memoryLLM?: MemoryLLM,
) => {
  const agentId = configOverrides?.agentId ?? "default";
  const config: MemoryConfig = {
    ...defaultMemoryConfig(agentId),
    ...configOverrides,
    tier,
  };

  // Flat 3-stage boot pipeline (1 Layer.mergeAll + 3 Layer.provideMerge):
  // 1. Foundation DB + all DB-backed and leaf services (inlining single-consumer
  //    WorkingMemoryService and MemoryFileSystem instead of separate fan-out layers).
  //    `config.selfNames` reaches every self-capability-claim boundary: extraction,
  //    semantic search, the memory.md projection, and bootstrap recall.
  const baseServices = Layer.mergeAll(
    makeSemanticMemoryServiceLive(config.selfNames),
    EpisodicMemoryServiceLive,
    ProceduralMemoryServiceLive,
    PlanStoreServiceLive,
    makeMemorySearchServiceLive(config.selfNames),
    ZettelkastenServiceLive,
    CompactionServiceLive,
    WorkingMemoryServiceLive(
      config.working.capacity,
      config.working.evictionPolicy,
    ),
    MemoryFileSystemLive,
    memoryLLM
      ? MemoryExtractorTier2Live(memoryLLM, config.selfNames)
      : makeMemoryExtractorLive(config.selfNames),
  ).pipe(Layer.provideMerge(MemoryDatabaseLive(config)));

  // 2. Orchestrator (MemoryService) + 3. AgentMemory port adapter (FIX-34 / W11)
  //    bridging MemoryService and Zettelkasten/Semantic/Search to @reactive-agents/core.
  return AgentMemoryFromMemoryService(agentId).pipe(
    Layer.provideMerge(
      MemoryServiceLive(config, memoryLLM).pipe(
        Layer.provideMerge(baseServices),
      ),
    ),
  );
};
