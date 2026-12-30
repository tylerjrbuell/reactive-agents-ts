import { ParseResult, Schema } from "effect";
import { ulid } from "ulid";
import { MessageContentSchema } from "./content.js";

/**
 * Durable ChatSession DAG, Sticky SessionSnapshot, and Prompt-Cache Telemetry
 * schemas (Wave 2: Item 349 + GH #611).
 *
 * Modality-neutral and dependency-free beyond `effect` and `ulid`. Every turn
 * and tool result carries {@link MessageContentSchema} so text, image, audio,
 * and file parts persist without flattening to strings.
 *
 * @module
 */

// ─── Branded ID & Entry Kind ───

/** Branded identifier for an append-only ChatSession DAG entry. */
export const SessionEntryId = Schema.String.pipe(Schema.brand("SessionEntryId"));
/** Branded identifier for an append-only ChatSession DAG entry. */
export type SessionEntryId = typeof SessionEntryId.Type;

/**
 * Generate a new sortable {@link SessionEntryId} (`se_` prefix + ULID).
 */
export const generateSessionEntryId = (): SessionEntryId =>
  `se_${ulid()}` as SessionEntryId;

/** Discriminator union identifying the seven durable ChatSession DAG entry kinds. */
export const SessionEntryKindSchema = Schema.Literal(
  "turn",
  "tool_call",
  "tool_result",
  "compact_boundary",
  "session_snapshot",
  "read_marker",
  "branch_head",
);
/** Discriminator union identifying the seven durable ChatSession DAG entry kinds. */
export type SessionEntryKind = typeof SessionEntryKindSchema.Type;

// ─── Sticky SessionSnapshot Schemas ───

/** Reference to a skill activated in the session that should survive across turns and compactions. */
export const ActivatedSkillRefSchema = Schema.Struct({
  /** Non-empty canonical skill name. */
  name: Schema.NonEmptyTrimmedString,
  /** Optional content digest of the activated skill body for drift detection. Absent when unhashed. */
  contentHash: Schema.optional(Schema.String),
  /** Epoch milliseconds when the skill was activated. Absent when untracked. */
  activatedAt: Schema.optional(Schema.Finite),
});
/** Reference to a skill activated in the session. */
export type ActivatedSkillRef = typeof ActivatedSkillRefSchema.Type;

/** Reference to an MCP server hydrated into the session's active toolset. */
export const HydratedMcpServerRefSchema = Schema.Struct({
  /** Non-empty unique identifier for the MCP server. */
  serverId: Schema.NonEmptyTrimmedString,
  /** Optional human-readable display name for the MCP server. Absent when identical to `serverId` or unknown. */
  serverName: Schema.optional(Schema.String),
  /** Epoch milliseconds when the server's tool catalog was hydrated. Absent when untracked. */
  hydratedAt: Schema.optional(Schema.Finite),
  /** Zero- or one-based turn index when a tool from this server was last invoked. Absent if unused. */
  lastUsedTurn: Schema.optional(Schema.Int),
  /** Number of tools exposed by this server when hydrated. Absent when unknown. */
  toolCount: Schema.optional(Schema.Int),
});
/** Reference to an MCP server hydrated into the session. */
export type HydratedMcpServerRef = typeof HydratedMcpServerRefSchema.Type;

/** Reference to an active scoped TrustGrant sticky to the session. */
export const ActiveGrantRefSchema = Schema.Struct({
  /** Non-empty TrustGrant identifier. */
  grantId: Schema.NonEmptyTrimmedString,
  /** Optional grant scope (e.g. `"session"`, `"workspace"`). Absent when omitted by the producer. */
  scope: Schema.optional(Schema.String),
  /** Optional canonical grant target pattern. Absent when omitted by the producer. */
  target: Schema.optional(Schema.String),
  /** Remaining authorized tool calls on a call-bounded grant. Absent when unlimited or untracked. */
  remainingCalls: Schema.optional(Schema.Int),
  /** Expiration timestamp in epoch milliseconds. Absent when the grant has no TTL. */
  expiresAt: Schema.optional(Schema.Finite),
});
/** Reference to an active scoped TrustGrant sticky to the session. */
export type ActiveGrantRef = typeof ActiveGrantRefSchema.Type;

/** Lifecycle status of a child sub-agent run tracked inside a {@link SessionSnapshot}. */
export const ActiveChildStatusSchema = Schema.Literal(
  "running",
  "paused",
  "completed",
  "failed",
  "stopped",
);
/** Lifecycle status of a child sub-agent run tracked inside a {@link SessionSnapshot}. */
export type ActiveChildStatus = typeof ActiveChildStatusSchema.Type;

/** Reference to a child sub-agent run associated with the session. */
export const ActiveChildRefSchema = Schema.Struct({
  /** Non-empty run identifier of the child agent execution. */
  runId: Schema.NonEmptyTrimmedString,
  /** Optional role or persona label assigned to the child run. Absent when unnamed. */
  role: Schema.optional(Schema.String),
  /** Current lifecycle status of the child run. */
  status: ActiveChildStatusSchema,
  /** Epoch milliseconds when the child run started. Absent when untracked. */
  startedAt: Schema.optional(Schema.Finite),
});
/** Reference to a child sub-agent run associated with the session. */
export type ActiveChildRef = typeof ActiveChildRefSchema.Type;

/** Structured reason why a session's active goal was suspended before completion. */
export const SuspendedGoalReasonSchema = Schema.Literal(
  "stop_requested",
  "max_iterations",
  "pending_decision_gate",
  "paused",
  "loop_stop",
);
/** Structured reason why a session's active goal was suspended before completion. */
export type SuspendedGoalReason = typeof SuspendedGoalReasonSchema.Type;

/** Durable record of a suspended user goal that can be resumed in a subsequent turn. */
export const SuspendedGoalSchema = Schema.Struct({
  /** Non-empty description of the suspended goal. */
  goal: Schema.NonEmptyTrimmedString,
  /** Run identifier in which the goal was suspended. Absent when suspended outside a run. */
  runId: Schema.optional(Schema.String),
  /** Structured reason the goal paused or stopped before completion. */
  reason: SuspendedGoalReasonSchema,
  /** Pending approval or user-input gate id blocking resumption. Absent unless `reason` involves a gate. */
  gateId: Schema.optional(Schema.String),
  /** Optional concise summary of pending work remaining for resumption. Absent when unavailable. */
  pendingSummary: Schema.optional(Schema.String),
  /** Epoch milliseconds when the goal entered the suspended state. */
  suspendedAt: Schema.Finite,
});
/** Durable record of a suspended user goal. */
export type SuspendedGoal = typeof SuspendedGoalSchema.Type;

/**
 * Sticky session-level state that persists independently of prompt compaction
 * and process restarts (activated skills, hydrated MCP servers, active grants,
 * child runs, and any suspended goal).
 */
export const SessionSnapshotSchema = Schema.Struct({
  /** Non-empty session identifier owning this snapshot. */
  sessionId: Schema.NonEmptyTrimmedString,
  /** Skills currently activated for this session. */
  activatedSkills: Schema.Array(ActivatedSkillRefSchema),
  /** MCP servers currently hydrated into this session's toolset. */
  hydratedMcpServers: Schema.Array(HydratedMcpServerRefSchema),
  /** Active scoped TrustGrants attached to this session. */
  activeGrants: Schema.Array(ActiveGrantRefSchema),
  /** Child sub-agent runs tracked by this session. */
  activeChildren: Schema.Array(ActiveChildRefSchema),
  /** Currently suspended goal awaiting resumption or gate resolution. Absent when idle or completed. */
  suspendedGoal: Schema.optional(SuspendedGoalSchema),
  /** Epoch milliseconds when this snapshot was last updated. */
  updatedAt: Schema.Finite,
});
/** Sticky session-level state persisted across turns and compactions. */
export type SessionSnapshot = typeof SessionSnapshotSchema.Type;

// ─── Compaction Pinned State & History-Blob Guard ───

/**
 * Compact structured working state pinned across a `compact_boundary` so
 * essential identifiers, touched files, and unresolved items survive history
 * summarization without embedding raw prior turns.
 */
export const CompactPinnedStateSchema = Schema.Struct({
  /** Active session goal preserved across compaction. Absent when none is active. */
  goal: Schema.optional(Schema.String),
  /** Workspace file paths touched during the compacted span. Absent when none were touched. */
  touchedPaths: Schema.optional(Schema.Array(Schema.String)),
  /** Tool-grounded identifier strings pinned across compaction. Absent when none are pinned. */
  pinnedIds: Schema.optional(Schema.Array(Schema.String)),
  /** Pending approval gate ids still unresolved at the compaction boundary. Absent when none are pending. */
  unresolvedApprovals: Schema.optional(Schema.Array(Schema.String)),
  /** Concise unresolved error summaries carried past compaction. Absent when no errors remain. */
  unresolvedErrors: Schema.optional(Schema.Array(Schema.String)),
});
/** Compact structured working state pinned across a compaction boundary. */
export type CompactPinnedState = typeof CompactPinnedStateSchema.Type;

const FORBIDDEN_COMPACT_HISTORY_KEYS: ReadonlySet<string> = new Set([
  "replacement_history",
  "replacementHistory",
  "rawHistory",
  "raw_history",
  "priorEntries",
  "prior_entries",
  "fullHistory",
  "full_history",
  "history",
  "entries",
  "messages",
]);

const SESSION_ENTRY_KIND_SET: ReadonlySet<string> = new Set([
  "turn",
  "tool_call",
  "tool_result",
  "compact_boundary",
  "session_snapshot",
  "read_marker",
  "branch_head",
]);

const isEmbeddedEntryLike = (value: unknown): boolean => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.entryId === "string" &&
    typeof obj.kind === "string" &&
    SESSION_ENTRY_KIND_SET.has(obj.kind)
  ) {
    return true;
  }
  if (
    (obj.role === "user" ||
      obj.role === "assistant" ||
      obj.role === "system" ||
      obj.role === "tool") &&
    "content" in obj &&
    obj.content !== undefined
  ) {
    return true;
  }
  return false;
};

/**
 * Returns `true` if `record` embeds a full prior history blob that must never
 * appear on a `compact_boundary` entry — either via forbidden keys
 * (`replacement_history`, `replacementHistory`, `rawHistory`, `priorEntries`,
 * `entries`, `messages`, etc.) or an embedded array of `SessionEntry`- /
 * message-like objects.
 *
 * Compact boundaries must store only a summary plus optional structured
 * {@link CompactPinnedState}; prior entries remain in the append-only DAG.
 */
export const hasEmbeddedHistoryBlob = (record: unknown): boolean => {
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    return false;
  }
  const obj = record as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    const value = obj[key];
    if (value === undefined) continue;
    if (FORBIDDEN_COMPACT_HISTORY_KEYS.has(key)) {
      return true;
    }
    if (Array.isArray(value) && value.some(isEmbeddedEntryLike)) {
      return true;
    }
    if (
      key === "pinnedState" &&
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      hasEmbeddedHistoryBlob(value)
    ) {
      return true;
    }
  }
  return false;
};

// ─── SessionEntry DAG Variants ───

const baseSessionEntryFields = {
  /** Non-empty unique identifier for this DAG entry. */
  entryId: Schema.NonEmptyTrimmedString,
  /** Parent entry id in the session DAG, or `null` for a root entry. */
  parentEntryId: Schema.NullOr(Schema.NonEmptyTrimmedString),
  /** Non-empty session identifier owning this entry. */
  sessionId: Schema.NonEmptyTrimmedString,
  /** Run identifier that produced this entry. Absent for entries created outside a run. */
  runId: Schema.optional(Schema.String),
  /** Creation timestamp in epoch milliseconds. */
  timestamp: Schema.Finite,
} as const;

/**
 * Precise lossless metadata record for session entries (turns and compaction
 * boundaries): string, finite number, or boolean values keyed by string.
 */
export const SessionEntryMetaSchema = Schema.Record({
  key: Schema.String,
  value: Schema.Union(Schema.String, Schema.Finite, Schema.Boolean),
});
/** Precise lossless metadata record for session entries. */
export type SessionEntryMeta = typeof SessionEntryMetaSchema.Type;

/** A user or assistant conversational turn in the durable ChatSession DAG. */
export const TurnSessionEntrySchema = Schema.Struct({
  ...baseSessionEntryFields,
  /** Entry discriminator for conversational turns. */
  kind: Schema.Literal("turn"),
  /** Speaker role (`"user"` or `"assistant"`). */
  role: Schema.Literal("user", "assistant"),
  /** Modality-neutral message content (canonical string for text-only, or typed content parts). */
  content: MessageContentSchema,
  /**
   * Identifier-shaped values grounded by tool results in this turn (GH #611).
   * An empty array on an assistant turn explicitly denotes zero tool-grounded
   * ids; absent when grounding extraction was not performed.
   */
  groundedIds: Schema.optional(Schema.Array(Schema.String)),
  /** `true` when the turn terminated in failure. Absent or `false` on normal completion. */
  failed: Schema.optional(Schema.Boolean),
  /** Error message recorded when `failed` is `true`. Absent on successful turns. */
  error: Schema.optional(Schema.String),
  /** Total prompt input tokens consumed during this turn. Absent when unreported or on user turns. */
  inputTokens: Schema.optional(Schema.Int),
  /** Total completion output tokens generated during this turn. Absent when unreported or on user turns. */
  outputTokens: Schema.optional(Schema.Int),
  /** Prompt tokens served from provider prompt cache. Absent when unreported or unsupported. */
  cacheReadTokens: Schema.optional(Schema.Int),
  /** Prompt tokens written into provider prompt cache. Absent when unreported or unsupported. */
  cacheCreationTokens: Schema.optional(Schema.Int),
  /** Provider that served this turn. Absent when unrecorded. */
  provider: Schema.optional(Schema.String),
  /** Model that served this turn. Absent when unrecorded. */
  model: Schema.optional(Schema.String),
  /** Cost of this turn in USD. Absent when unrecorded; see `costKnown`. */
  costUsd: Schema.optional(Schema.Finite),
  /** `true` when `costUsd` is a real priced figure, `false` when pricing was unknown. Absent when unrecorded. */
  costKnown: Schema.optional(Schema.Boolean),
  /** Lossless run context captured for this turn (string/number/boolean values). Absent when unrecorded. */
  context: Schema.optional(SessionEntryMetaSchema),
  /** Lossless trace metadata captured for this turn (string/number/boolean values). Absent when unrecorded. */
  traceMeta: Schema.optional(SessionEntryMetaSchema),
  /** Names of tools invoked during this turn. Absent when unrecorded. */
  toolsUsed: Schema.optional(Schema.Array(Schema.String)),
});
/** A user or assistant conversational turn in the durable ChatSession DAG. */
export type TurnSessionEntry = typeof TurnSessionEntrySchema.Type;

/** A tool invocation requested during a ChatSession turn. */
export const ToolCallSessionEntrySchema = Schema.Struct({
  ...baseSessionEntryFields,
  /** Entry discriminator for tool calls. */
  kind: Schema.Literal("tool_call"),
  /** Correlation identifier matching the corresponding {@link ToolResultSessionEntry}. */
  toolCallId: Schema.NonEmptyTrimmedString,
  /** Name of the invoked tool. */
  toolName: Schema.NonEmptyTrimmedString,
  /** Structured arguments object passed to the tool. */
  arguments: Schema.Record({ key: Schema.String, value: Schema.Unknown }),
  /** Optional reasoning thought accompanying the tool call. Absent when not emitted. */
  thought: Schema.optional(Schema.String),
});
/** A tool invocation requested during a ChatSession turn. */
export type ToolCallSessionEntry = typeof ToolCallSessionEntrySchema.Type;

/** The observation produced by a tool invocation in a ChatSession turn. */
export const ToolResultSessionEntrySchema = Schema.Struct({
  ...baseSessionEntryFields,
  /** Entry discriminator for tool results. */
  kind: Schema.Literal("tool_result"),
  /** Correlation identifier matching the originating {@link ToolCallSessionEntry}. */
  toolCallId: Schema.NonEmptyTrimmedString,
  /** Name of the tool that produced this result. */
  toolName: Schema.NonEmptyTrimmedString,
  /** Modality-neutral tool observation content (string or typed content parts). */
  content: MessageContentSchema,
  /** `true` when the tool returned an error observation. Absent or `false` on success. */
  isError: Schema.optional(Schema.Boolean),
  /** Artifact or scratchpad storage key if the full output was offloaded. Absent when inline. */
  storedKey: Schema.optional(Schema.String),
  /** Filesystem or URI spillover path for oversized outputs. Absent when inline. */
  spilloverPath: Schema.optional(Schema.String),
  /** Original uncompressed character length before truncation or spillover. Absent when unmeasured. */
  rawChars: Schema.optional(Schema.Int),
  /** Identifier-shaped values extracted from this tool result (GH #611). Absent when none extracted. */
  groundedIds: Schema.optional(Schema.Array(Schema.String)),
});
/** The observation produced by a tool invocation in a ChatSession turn. */
export type ToolResultSessionEntry = typeof ToolResultSessionEntrySchema.Type;

const CompactBoundarySessionEntryStruct = Schema.Struct({
  ...baseSessionEntryFields,
  /** Entry discriminator for compaction boundaries. */
  kind: Schema.Literal("compact_boundary"),
  /** Compact textual summary replacing the compacted prefix during prompt projection. */
  summary: Schema.String,
  /** Entry id of the latest DAG entry covered by this compaction boundary. */
  compactedUpToEntryId: Schema.NonEmptyTrimmedString,
  /** Count of prior entries summarized into this boundary (non-negative integer). */
  compactedCount: Schema.Int.pipe(Schema.greaterThanOrEqualTo(0)),
  /** Structured working state pinned across the compaction boundary. Absent when unpinned. */
  pinnedState: Schema.optional(CompactPinnedStateSchema),
  /** Estimated prompt tokens of the compacted span before compaction. Absent when unmeasured. */
  tokensBefore: Schema.optional(Schema.Int),
  /** Estimated prompt tokens of the summary after compaction. Absent when unmeasured. */
  tokensAfter: Schema.optional(Schema.Int),
  /** Lossless compaction metadata (spend, context, or compaction stats with string/number/boolean values). Absent when unrecorded. */
  meta: Schema.optional(SessionEntryMetaSchema),
});

const CompactBoundaryRawRecordSchema = Schema.Struct(
  { kind: Schema.Literal("compact_boundary") },
  { key: Schema.String, value: Schema.Unknown },
);

/**
 * A compaction boundary entry in the ChatSession DAG.
 *
 * Structurally rejects payloads that embed full prior history blobs
 * (checked via {@link hasEmbeddedHistoryBlob}) before decoding the canonical
 * struct fields, preventing multi-GB OOM failures during session replay.
 */
export const CompactBoundarySessionEntrySchema = Schema.transformOrFail(
  CompactBoundaryRawRecordSchema,
  Schema.typeSchema(CompactBoundarySessionEntryStruct),
  {
    strict: true,
    decode: (raw, options, ast) => {
      if (hasEmbeddedHistoryBlob(raw)) {
        return ParseResult.fail(
          new ParseResult.Type(
            ast,
            raw,
            "compact_boundary entries must not embed full prior history blobs (forbidden keys such as replacement_history, rawHistory, priorEntries, entries, messages, or embedded SessionEntry[] payloads)",
          ),
        );
      }
      return ParseResult.decodeUnknown(CompactBoundarySessionEntryStruct)(
        raw,
        options,
      );
    },
    encode: (entry) =>
      ParseResult.encode(CompactBoundarySessionEntryStruct)(entry),
  },
);
/** A compaction boundary entry in the ChatSession DAG. */
export type CompactBoundarySessionEntry =
  typeof CompactBoundarySessionEntrySchema.Type;

/** A durable sticky-state checkpoint entry in the ChatSession DAG. */
export const SessionSnapshotEntrySchema = Schema.Struct({
  ...baseSessionEntryFields,
  /** Entry discriminator for session snapshot entries. */
  kind: Schema.Literal("session_snapshot"),
  /** Sticky session snapshot captured at this DAG point. */
  snapshot: SessionSnapshotSchema,
});
/** A durable sticky-state checkpoint entry in the ChatSession DAG. */
export type SessionSnapshotEntry = typeof SessionSnapshotEntrySchema.Type;

/**
 * Append-only read-state marker: the reader has read the log up to `lastReadSeq`.
 * Never part of a conversation chain.
 */
export const ReadMarkerSessionEntrySchema = Schema.Struct({
  ...baseSessionEntryFields,
  /** Entry discriminator for read markers. */
  kind: Schema.Literal("read_marker"),
  /** Highest log sequence number the reader has read (non-negative integer). */
  lastReadSeq: Schema.Int.pipe(Schema.greaterThanOrEqualTo(0)),
});
/** Append-only read-state marker entry. */
export type ReadMarkerSessionEntry = typeof ReadMarkerSessionEntrySchema.Type;

/**
 * Append-only rewind marker. Its `parentEntryId` is the surviving turn the
 * session rewinds to; `null` means rewind to empty (reset). Never part of a
 * conversation chain.
 */
export const BranchHeadSessionEntrySchema = Schema.Struct({
  ...baseSessionEntryFields,
  /** Entry discriminator for branch-head (rewind) markers. */
  kind: Schema.Literal("branch_head"),
});
/** Append-only rewind marker entry. */
export type BranchHeadSessionEntry = typeof BranchHeadSessionEntrySchema.Type;

/** Discriminated union of all durable ChatSession DAG entry kinds (keyed on `kind`). */
export const SessionEntrySchema = Schema.Union(
  TurnSessionEntrySchema,
  ToolCallSessionEntrySchema,
  ToolResultSessionEntrySchema,
  CompactBoundarySessionEntrySchema,
  SessionSnapshotEntrySchema,
  ReadMarkerSessionEntrySchema,
  BranchHeadSessionEntrySchema,
);
/** Discriminated union of all durable ChatSession DAG entry kinds. */
export type SessionEntry = typeof SessionEntrySchema.Type;

// ─── Prompt-Cache Telemetry ───

/** Aggregated prompt-cache telemetry computed deterministically over a session's assistant turns. */
export const SessionCacheTelemetrySchema = Schema.Struct({
  /** Total prompt tokens read from provider cache across assistant turns. */
  totalCacheReadTokens: Schema.Int,
  /** Total prompt tokens written to provider cache across assistant turns. */
  totalCacheCreationTokens: Schema.Int,
  /** Total input tokens across assistant turns. */
  totalInputTokens: Schema.Int,
  /** Number of assistant turns with at least one cache read token (`cacheReadTokens > 0`). */
  turnsWithCacheHit: Schema.Int,
  /** Total number of assistant turns inspected. */
  totalTurns: Schema.Int,
  /** Fraction of assistant turns with a cache hit (`turnsWithCacheHit / totalTurns`, or `0` when `totalTurns === 0`). */
  hitRate: Schema.Finite,
});
/** Aggregated prompt-cache telemetry for a ChatSession. */
export type SessionCacheTelemetry = typeof SessionCacheTelemetrySchema.Type;

// ─── Pure Helpers ───

/**
 * Create an empty {@link SessionSnapshot} with empty sticky collections and no
 * suspended goal.
 *
 * @param sessionId - Non-empty session identifier.
 * @param now - Optional epoch milliseconds override for deterministic timestamps (defaults to `Date.now()`).
 */
export const emptySessionSnapshot = (
  sessionId: string,
  now?: number,
): SessionSnapshot => ({
  sessionId,
  activatedSkills: [],
  hydratedMcpServers: [],
  activeGrants: [],
  activeChildren: [],
  updatedAt: now ?? Date.now(),
});

/**
 * Deterministically aggregate prompt-cache telemetry across assistant
 * {@link TurnSessionEntry} records in `entries`.
 */
export const computeSessionCacheTelemetry = (
  entries: readonly SessionEntry[],
): SessionCacheTelemetry => {
  let totalCacheReadTokens = 0;
  let totalCacheCreationTokens = 0;
  let totalInputTokens = 0;
  let turnsWithCacheHit = 0;
  let totalTurns = 0;

  for (const entry of entries) {
    if (entry.kind !== "turn" || entry.role !== "assistant") {
      continue;
    }
    totalTurns += 1;
    const cacheRead = entry.cacheReadTokens ?? 0;
    const cacheCreation = entry.cacheCreationTokens ?? 0;
    const input = entry.inputTokens ?? 0;
    totalCacheReadTokens += cacheRead;
    totalCacheCreationTokens += cacheCreation;
    totalInputTokens += input;
    if (cacheRead > 0) {
      turnsWithCacheHit += 1;
    }
  }

  return {
    totalCacheReadTokens,
    totalCacheCreationTokens,
    totalInputTokens,
    turnsWithCacheHit,
    totalTurns,
    hitRate: totalTurns > 0 ? turnsWithCacheHit / totalTurns : 0,
  };
};

/**
 * Walk the `parentEntryId` lineage of a ChatSession DAG from `headEntryId`
 * (or the latest leaf when `headEntryId` is omitted) back to the root, then
 * return the chain in chronological (root → head) order.
 *
 * Handles forks cleanly, stops gracefully on missing parent references, and
 * guards against malformed parent cycles with a visited set.
 *
 * @param entries - Unordered or partially ordered DAG entries.
 * `read_marker` and `branch_head` entries never appear in the result. When
 * `headEntryId` is omitted and the log contains a `branch_head`, the LAST one
 * (in array/log order) defines the head: its `parentEntryId` is the surviving
 * turn (`null` = rewound to empty), advanced by any later entries that continue
 * directly from it. With no `branch_head`, behavior is unchanged.
 *
 * @param entries - DAG entries in log order (the order they were appended).
 * @param headEntryId - Optional target leaf or fork-point entry id. When omitted, selects the leaf with the highest `timestamp` (breaking ties by later position in `entries`), unless a `branch_head` defines the head.
 */
export const extractSessionEntryChain = (
  entries: readonly SessionEntry[],
  headEntryId?: string,
): readonly SessionEntry[] => {
  if (entries.length === 0) {
    return [];
  }

  let lastBranchHeadIdx = -1;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]!.kind === "branch_head") lastBranchHeadIdx = i;
  }

  // Marker entries (read_marker, branch_head) are never part of a chain.
  const isChainEntry = (entry: SessionEntry): boolean =>
    entry.kind !== "read_marker" && entry.kind !== "branch_head";
  const all = entries;
  entries = entries.filter(isChainEntry);
  if (entries.length === 0) {
    return [];
  }

  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) {
    byId.set(entry.entryId, entry);
  }

  let head: SessionEntry | undefined;
  if (headEntryId === undefined && lastBranchHeadIdx >= 0) {
    // Rewind: start at the surviving turn, then follow entries appended after
    // the rewind that continue directly from the current head.
    let currentId: string | null = all[lastBranchHeadIdx]!.parentEntryId;
    for (let i = lastBranchHeadIdx + 1; i < all.length; i++) {
      const later = all[i]!;
      if (isChainEntry(later) && later.parentEntryId === currentId) {
        currentId = later.entryId;
      }
    }
    if (currentId === null) {
      return [];
    }
    head = byId.get(currentId);
    if (head === undefined) {
      return [];
    }
  } else if (headEntryId !== undefined) {
    head = byId.get(headEntryId);
    if (head === undefined) {
      return [];
    }
  } else {
    const parentIds = new Set<string>();
    for (const entry of entries) {
      if (entry.parentEntryId !== null) {
        parentIds.add(entry.parentEntryId);
      }
    }

    const pickLatest = (candidates: readonly SessionEntry[]): SessionEntry | undefined => {
      let best: SessionEntry | undefined;
      for (const candidate of candidates) {
        if (best === undefined || candidate.timestamp >= best.timestamp) {
          best = candidate;
        }
      }
      return best;
    };

    const leaves = entries.filter((entry) => !parentIds.has(entry.entryId));
    head = pickLatest(leaves.length > 0 ? leaves : entries);
  }

  const reversed: SessionEntry[] = [];
  const visited = new Set<string>();
  let current: SessionEntry | undefined = head;

  while (current !== undefined && !visited.has(current.entryId)) {
    visited.add(current.entryId);
    reversed.push(current);
    if (current.parentEntryId === null) {
      break;
    }
    current = byId.get(current.parentEntryId);
  }

  reversed.reverse();
  return reversed;
};
