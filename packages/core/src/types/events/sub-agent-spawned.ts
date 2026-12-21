/**
 * A sub-agent was spawned by a parent run (`spawn-agent`, `spawn-agents`,
 * or `.withAgentTool()`). Carries structured parent/worker correlation
 * metadata so downstream consumers never need to scrape tool arguments or
 * parse hex-suffixed IDs.
 */
export interface SubAgentSpawnedEvent {
  readonly _tag: "SubAgentSpawned";
  /** Unique task identifier of the child run. */
  readonly taskId: string;
  /** Unique sub-agent identifier (matches `childContext.runId`). */
  readonly subAgentId: string;
  /** Human-readable display name for this sub-agent (e.g. `"researcher"`). Absent when unset. */
  readonly displayName?: string;
  /** Task prompt assigned to the sub-agent. Absent when unset. */
  readonly taskPrompt?: string;
  /** Run ID of the parent run that spawned this sub-agent. Absent at root. */
  readonly parentRunId?: string;
  /** Unique per-spawn correlation ID (e.g. `sub-<name>-<8 hex>`). Absent when unset. */
  readonly correlationId?: string;
  /** Unix timestamp in milliseconds when the sub-agent was spawned. */
  readonly timestamp: number;
}
