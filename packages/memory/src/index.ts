// ─── Types ───
export type {
  MemoryId,
  MemoryType,
  MemoryEntry,
  MemorySource,
  MemoryProvenance,
  SemanticEntry,
  DailyLogEntry,
  SessionSnapshot,
  ProceduralEntry,
  WorkingMemoryItem,
  ZettelLink,
  LinkType,
  CompactionStrategy,
  CompactionConfig,
  SearchOptions,
  MemoryBootstrapResult,
  EvictionPolicy,
  MemoryConfig,
  MemoryLLM,
} from "./types.js";

// ─── Schemas ───
export {
  MemoryId as MemoryIdSchema,
  MemoryType as MemoryTypeSchema,
  MemoryEntrySchema,
  MemorySourceSchema,
  MemoryProvenanceSchema,
  provenanceFromSource,
  SemanticEntrySchema,
  DailyLogEntrySchema,
  SessionSnapshotSchema,
  ProceduralEntrySchema,
  WorkingMemoryItemSchema,
  ZettelLinkSchema,
  LinkType as LinkTypeSchema,
  CompactionStrategySchema,
  CompactionConfigSchema,
  SearchOptionsSchema,
  MemoryBootstrapResultSchema,
  EvictionPolicy as EvictionPolicySchema,
  MemoryConfigSchema,
  defaultMemoryConfig,
  defaultUserMemoryPath,
} from "./types.js";

// ─── Errors ───
export {
  MemoryError,
  MemoryNotFoundError,
  DatabaseError,
  CapacityExceededError,
  ContextError,
  CompactionError,
  SearchError,
  ExtractionError,
} from "./errors.js";

// ─── Database ───
export { MemoryDatabase, MemoryDatabaseLive } from "./database.js";
export type { MemoryDatabaseService } from "./database.js";

// ─── Search ───
export { MemorySearchService, MemorySearchServiceLive } from "./search.js";

// ─── Services ───
export { MemoryService, MemoryServiceLive } from "./services/memory-service.js";
// AgentMemory port adapter (NS §3.1, FIX-34) — fulfills the narrow
// `AgentMemory` Tag in @reactive-agents/core from a `MemoryService` provider.
export { AgentMemoryFromMemoryService } from "./services/agent-memory-adapter.js";
export {
  WorkingMemoryService,
  WorkingMemoryServiceLive,
} from "./services/working-memory.js";
export {
  SemanticMemoryService,
  SemanticMemoryServiceLive,
} from "./services/semantic-memory.js";
export {
  EpisodicMemoryService,
  EpisodicMemoryServiceLive,
} from "./services/episodic-memory.js";
export {
  ProceduralMemoryService,
  ProceduralMemoryServiceLive,
} from "./services/procedural-memory.js";
export {
  PlanStoreService,
  PlanStoreServiceLive,
} from "./services/plan-store.js";
export {
  ExperienceStore,
  ExperienceStoreLive,
} from "./services/experience-store.js";
export type {
  ExperienceRecord,
  ToolCallObservation,
  ToolPattern,
  ErrorRecovery,
  ExperienceQueryResult,
} from "./services/experience-store.js";
export {
  MemoryConsolidatorService,
  MemoryConsolidatorServiceLive,
} from "./services/memory-consolidator.js";
export type {
  ConsolidationResult,
  ConsolidatorConfig,
} from "./services/memory-consolidator.js";

// ─── File System ───
export {
  MemoryFileSystem,
  MemoryFileSystemLive,
} from "./fs/memory-file-system.js";

// ─── Compaction ───
export {
  CompactionService,
  CompactionServiceLive,
} from "./compaction/compaction-service.js";

// ─── Extraction ───
export {
  MemoryExtractor,
  MemoryExtractorLive,
  MemoryExtractorTier2Live,
} from "./extraction/memory-extractor.js";

// ─── Indexing ───
export {
  ZettelkastenService,
  ZettelkastenServiceLive,
} from "./indexing/zettelkasten.js";

// ─── Runtime ───
export { createMemoryLayer } from "./runtime.js";

export {
  DebriefStoreService,
  DebriefStoreLive,
  type DebriefRecord,
  type SaveDebriefInput,
  type AgentDebriefShape,
} from "./services/debrief-store.js";

export {
  SessionStoreService,
  SessionStoreLive,
  type SessionRecord,
  type SaveSessionInput,
  type ChatMessageShape,
} from "./services/session-store.js";

export { SkillStoreService, SkillStoreServiceLive, useCountAtRefinementOf } from "./services/skill-store.js";
export type { StoredSkillVersion } from "./services/skill-store.js";
/**
 * Skill lifecycle service: LLM refinement into candidate versions, regression
 * rollback, and confidence promotion (tentative → trusted → expert).
 * `makeSkillEvolutionService(llm?)` builds the Layer; it requires SkillStoreService.
 */
export {
  SkillEvolutionService,
  makeSkillEvolutionService,
  DEFAULT_REGRESSION_MIN_USES,
} from "./services/skill-evolution.js";
export type { SkillEvolutionOptions } from "./services/skill-evolution.js";
export {
  exportSkillToMarkdown,
  importSkillFromMarkdown,
  type SkillImportOverrides,
} from "./services/index.js";
/**
 * Self-capability-claim classifier: memory never stores, and never recalls,
 * statements about the agent's own tools/access/abilities (availability comes
 * from each turn's live tool surface). Recall filtering publishes a `Custom`
 * event of type `CAPABILITY_CLAIMS_FILTERED_EVENT`.
 */
export {
  isSelfCapabilityClaim,
  containsSelfCapabilityClaim,
  stripSelfCapabilityClaims,
} from "./self-capability-claim.js";
export { CAPABILITY_CLAIMS_FILTERED_EVENT } from "./services/recall-event.js";
