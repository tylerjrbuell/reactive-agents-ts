/**
 * Cache-aware durable ChatSession projector (Wave 2: Item 349 + GH #611).
 *
 * Enforces the strict prompt-cache prefix hierarchy:
 *   `Tools -> Static System -> Append-Only History (+ cache breakpoint) -> Volatile Turn Tail`
 *
 * Key invariants:
 * - `staticSystemPrompt` is returned byte-identical: timestamps, workspace
 *   deltas, activated skills, and paused-goal reminders NEVER enter `systemPrompt`.
 * - `tools` is returned in its exact input order and reference.
 * - History walks the append-only DAG via `extractSessionEntryChain`, slicing
 *   strictly from the latest `compact_boundary` forward and ignoring
 *   `session_snapshot` metadata entries on the wire.
 * - Real structured roles are preserved (`user`, `assistant` with grouped
 *   `toolCalls`, `tool_result` paired by `toolCallId`, final `assistant` turns
 *   carrying `groundedIds` for GH #611).
 * - `stableMessageCount` marks the exact index of the cache breakpoint before
 *   the volatile current-turn user message (`0` on turn 1; history count on
 *   turns 2..N).
 * - Dual-tier compaction evaluates ~70% early compaction on local windows vs
 *   prefix-cache-and-spillover-first on large/frontier windows.
 *
 * Pure and deterministic (aside from optional disk spillover via
 * `spillObservation`, which never throws).
 *
 * @module
 */
import {
  contentText,
  extractSessionEntryChain,
  generateSessionEntryId,
  hasEmbeddedHistoryBlob,
  normalizeContent,
  type CompactBoundarySessionEntry,
  type CompactPinnedState,
  type MessageContent,
  type SessionEntry,
} from "@reactive-agents/core";
import type { LLMMessage } from "@reactive-agents/llm-provider";
import type { ToolCallSpec } from "@reactive-agents/tools";
import type { KernelMessage } from "../kernel/state/kernel-message.js";
import { contentChars } from "./content-chars.js";
import { headTailPreview, spillObservation } from "./observation-spill.js";
import { toLLMMessages } from "./to-llm-messages.js";

// ─── Public Types ───

/** Per-turn dynamic context rendered ONLY in the trailing volatile turn tail, never in `systemPrompt`. */
export interface SessionVolatileTurnContext {
  /** Turn timestamp (ISO string or epoch ms). */
  readonly timestamp?: string | number;
  /** Concise summary of workspace changes since the prior turn. */
  readonly workspaceDelta?: string;
  /** Names of skills newly activated for this turn. */
  readonly newlyActivatedSkills?: readonly string[];
  /** Reminder of a suspended/paused goal awaiting resumption. */
  readonly pausedGoalReminder?: string;
  /** Dynamic environment update for this turn. */
  readonly environmentUpdate?: string;
  /** Additional volatile lines appended to the trailing turn context block. */
  readonly extraLines?: readonly string[];
}

/** Context window tier used for dual-tier compaction and prefix-cache defaults. */
export type SessionTier = "local" | "mid" | "large" | "frontier";

/** Recommended compaction posture derived from context window size and tier. */
export type SessionCompactionStrategy =
  | "compact-early"
  | "balanced"
  | "prefix-cache-and-spillover-first";

/** Deterministic compaction recommendation for the projected session. */
export interface SessionCompactionEvaluation {
  /** `true` when `utilizationRatio >= threshold`. */
  readonly recommended: boolean;
  /** Estimated prompt tokens divided by `numCtx`. */
  readonly utilizationRatio: number;
  /** Tier-specific utilization threshold in `(0, 1]`. */
  readonly threshold: number;
  /** Compaction strategy for the resolved tier/window. */
  readonly strategy: SessionCompactionStrategy;
  /** Human-readable rationale present when `recommended` is `true`. */
  readonly reason?: string;
}

/** Telemetry record for one oversized historical tool result projected as a spillover preview. */
export interface SessionSpilloverRecord {
  /** Tool call id of the spilled `tool_result`. */
  readonly callId: string;
  /** Name of the tool that produced the result. */
  readonly toolName: string;
  /** Uncompressed character length of the original tool result. */
  readonly rawChars: number;
  /** Relative or recorded restore path when full content is persisted on disk. */
  readonly path?: string;
}

/** Projection policy controlling tier defaults, spillover thresholds, and prefix-cache locking. */
export interface SessionProjectionPolicy {
  /** Context window size in tokens (defaults: `32768` for `"local"`, `65536` for `"mid"`, `200000` for `"large"`/`"frontier"`). */
  readonly numCtx?: number;
  /** Model tier (defaults to `"local"` when `numCtx <= 32768`, else `"frontier"`). */
  readonly tier?: SessionTier;
  /** Number of most-recent `tool_result` entries kept verbatim without spillover (default `2`). */
  readonly keepRecentToolResults?: number;
  /** Minimum character length before an older `tool_result` is eligible for spillover preview (default `1200`). */
  readonly spilloverMinChars?: number;
  /** Code points kept at the head and tail of a spillover preview (default `400`). */
  readonly spilloverPreviewChars?: number;
  /** Optional disk spillover target (`<baseDir>/.rax/runs/<runId>/obs/<seq>.txt`). */
  readonly spilloverTarget?: {
    readonly baseDir: string;
    readonly runId?: string;
  };
  /**
   * Prefix-cache protection (default `true` for `"large"`/`"frontier"`, `false` for `"local"`/`"mid"`).
   * When `true`, older tool results inside an already-cached prefix are not mutated in place
   * (unless already carrying an immutable write-time `spilloverPath` or positioned at/after
   * `cachedPrefixMessageCount`).
   */
  readonly preserveCachedPrefix?: boolean;
  /**
   * Optional message count already locked in the provider's prompt cache from a prior turn.
   * When `preserveCachedPrefix` is `true`, history messages at index `< cachedPrefixMessageCount`
   * stay byte-identical; older results at or after this index may spill.
   */
  readonly cachedPrefixMessageCount?: number;
}

/** Input to {@link projectSession} and {@link SessionProjector.project}. */
export interface SessionProjectionInput {
  /** Append-only ChatSession DAG entries (unordered or partially ordered). */
  readonly entries: readonly SessionEntry[];
  /** Optional target leaf/fork entry id to replay up to. Defaults to latest leaf. */
  readonly headEntryId?: string;
  /** Static system prompt returned byte-identical; never mutated with volatile per-turn context. */
  readonly staticSystemPrompt: string;
  /** Tool declarations returned in exact input order and reference. */
  readonly tools?: readonly unknown[];
  /** Optional live user turn appended after `stableMessageCount` with optional volatile tail context. */
  readonly currentTurn?: {
    readonly content: MessageContent;
    readonly volatileContext?: SessionVolatileTurnContext;
  };
  /** Optional projection and compaction policy overrides. */
  readonly policy?: SessionProjectionPolicy;
}

/** Projected provider-ready session payload and multi-turn kernel seed. */
export interface SessionProjection {
  /** Exact input tool declarations in original order. */
  readonly tools: readonly unknown[];
  /** Byte-identical copy of `input.staticSystemPrompt`. */
  readonly systemPrompt: string;
  /** Provider-native `LLMMessage[]` converted through {@link toLLMMessages}. */
  readonly messages: readonly LLMMessage[];
  /**
   * Structured `KernelMessage[]` seed: prior turns carry `sessionTurn: true`
   * (and `groundedIds` on assistant turns); the live `currentTurn` (if any) is
   * the trailing `user` message without `sessionTurn`.
   */
  readonly kernelMessages: readonly KernelMessage[];
  /**
   * Exact count of append-only history messages BEFORE the volatile current-turn
   * user message (`0` on turn 1; equals history message count on turns 2..N so
   * cache-control breakpoints sit cleanly at the end of the last completed turn).
   */
  readonly stableMessageCount: number;
  /** Rendered volatile turn context appended into the trailing current-turn user message, if any. */
  readonly volatileTailText?: string;
  /** Spillover records emitted while projecting older oversized tool results. */
  readonly spillovers: readonly SessionSpilloverRecord[];
  /** Entry id of the latest `compact_boundary` applied during projection, if any. */
  readonly activeBoundaryEntryId?: string;
  /** Dual-tier compaction evaluation for the projected prompt. */
  readonly compaction: SessionCompactionEvaluation;
}

/** Parameters for {@link buildCompactBoundaryEntry}. */
export interface BuildCompactBoundaryParams {
  /** Non-empty session identifier. */
  readonly sessionId: string;
  /** Parent entry id in the session DAG (`null` for root). */
  readonly parentEntryId: string | null;
  /** Entry id of the latest DAG entry covered by this compaction boundary. */
  readonly compactedUpToEntryId: string;
  /** Count of prior entries summarized by this boundary (clamped to `>= 0`). */
  readonly compactedCount: number;
  /** Compact textual summary replacing pre-boundary history on projection. */
  readonly summary: string;
  /** Optional structured working state pinned across the boundary. */
  readonly pinnedState?: CompactPinnedState;
  /** Optional run identifier that produced this compaction boundary. */
  readonly runId?: string;
  /** Optional estimated token count before compaction. */
  readonly tokensBefore?: number;
  /** Optional estimated token count after compaction. */
  readonly tokensAfter?: number;
  /** Optional epoch millisecond timestamp override (defaults to `Date.now()`). */
  readonly timestamp?: number;
  /** Optional explicit entry id override (defaults to `generateSessionEntryId()`). */
  readonly entryId?: string;
}

// ─── Constants & Helpers ───

const DEFAULT_LOCAL_NUM_CTX = 32_768;
const DEFAULT_MID_NUM_CTX = 65_536;
const DEFAULT_FRONTIER_NUM_CTX = 200_000;
const FRONTIER_WINDOW_FLOOR = 100_000;

const DEFAULT_KEEP_RECENT_TOOL_RESULTS = 2;
const DEFAULT_SPILLOVER_MIN_CHARS = 1_200;
const DEFAULT_SPILLOVER_PREVIEW_CHARS = 400;

const LOCAL_COMPACTION_THRESHOLD = 0.7;
const MID_COMPACTION_THRESHOLD = 0.78;
const FRONTIER_COMPACTION_THRESHOLD = 0.85;

function resolvePolicy(policy?: SessionProjectionPolicy): {
  readonly tier: SessionTier;
  readonly numCtx: number;
  readonly keepRecentToolResults: number;
  readonly spilloverMinChars: number;
  readonly spilloverPreviewChars: number;
  readonly preserveCachedPrefix: boolean;
  readonly cachedPrefixMessageCount: number | undefined;
  readonly spilloverTarget: { readonly baseDir: string; readonly runId?: string } | undefined;
} {
  let tier: SessionTier;
  let numCtx: number;

  if (policy?.tier !== undefined) {
    tier = policy.tier;
    numCtx =
      policy.numCtx ??
      (tier === "local"
        ? DEFAULT_LOCAL_NUM_CTX
        : tier === "mid"
          ? DEFAULT_MID_NUM_CTX
          : DEFAULT_FRONTIER_NUM_CTX);
  } else if (policy?.numCtx !== undefined) {
    numCtx = policy.numCtx;
    tier = numCtx <= DEFAULT_LOCAL_NUM_CTX ? "local" : "frontier";
  } else {
    tier = "local";
    numCtx = DEFAULT_LOCAL_NUM_CTX;
  }

  return {
    tier,
    numCtx,
    keepRecentToolResults: Math.max(0, policy?.keepRecentToolResults ?? DEFAULT_KEEP_RECENT_TOOL_RESULTS),
    spilloverMinChars: Math.max(0, policy?.spilloverMinChars ?? DEFAULT_SPILLOVER_MIN_CHARS),
    spilloverPreviewChars: Math.max(1, policy?.spilloverPreviewChars ?? DEFAULT_SPILLOVER_PREVIEW_CHARS),
    preserveCachedPrefix: policy?.preserveCachedPrefix ?? (tier === "frontier" || tier === "large"),
    cachedPrefixMessageCount: policy?.cachedPrefixMessageCount,
    spilloverTarget: policy?.spilloverTarget,
  };
}

function renderVolatileContext(ctx?: SessionVolatileTurnContext): string | undefined {
  if (!ctx) return undefined;
  const lines: string[] = [];
  if (ctx.timestamp !== undefined) {
    lines.push(`Timestamp: ${String(ctx.timestamp)}`);
  }
  if (ctx.workspaceDelta !== undefined && ctx.workspaceDelta.trim().length > 0) {
    lines.push(`Workspace delta: ${ctx.workspaceDelta.trim()}`);
  }
  if (ctx.newlyActivatedSkills !== undefined && ctx.newlyActivatedSkills.length > 0) {
    lines.push(`Newly activated skills: ${ctx.newlyActivatedSkills.join(", ")}`);
  }
  if (ctx.pausedGoalReminder !== undefined && ctx.pausedGoalReminder.trim().length > 0) {
    lines.push(`Paused goal reminder: ${ctx.pausedGoalReminder.trim()}`);
  }
  if (ctx.environmentUpdate !== undefined && ctx.environmentUpdate.trim().length > 0) {
    lines.push(`Environment update: ${ctx.environmentUpdate.trim()}`);
  }
  if (ctx.extraLines !== undefined && ctx.extraLines.length > 0) {
    for (const line of ctx.extraLines) {
      const trimmed = line.trim();
      if (trimmed.length > 0) lines.push(trimmed);
    }
  }
  if (lines.length === 0) return undefined;
  return `[Turn context]\n${lines.join("\n")}`;
}

function formatCompactBoundaryMessage(boundary: CompactBoundarySessionEntry): string {
  const lines: string[] = [
    `[Session compacted (${boundary.compactedCount} prior entries summarized up to ${boundary.compactedUpToEntryId})]`,
  ];
  const summary = boundary.summary.trim();
  if (summary.length > 0) {
    lines.push(summary);
  }
  const ps = boundary.pinnedState;
  if (ps !== undefined) {
    if (ps.goal !== undefined && ps.goal.trim().length > 0) {
      lines.push(`Goal: ${ps.goal.trim()}`);
    }
    if (ps.touchedPaths !== undefined && ps.touchedPaths.length > 0) {
      lines.push(`Touched paths: ${ps.touchedPaths.join(", ")}`);
    }
    if (ps.pinnedIds !== undefined && ps.pinnedIds.length > 0) {
      lines.push(`Pinned IDs: ${ps.pinnedIds.join(", ")}`);
    }
    if (ps.unresolvedApprovals !== undefined && ps.unresolvedApprovals.length > 0) {
      lines.push(`Unresolved approvals: ${ps.unresolvedApprovals.join(", ")}`);
    }
    if (ps.unresolvedErrors !== undefined && ps.unresolvedErrors.length > 0) {
      lines.push(`Unresolved errors: ${ps.unresolvedErrors.join("; ")}`);
    }
  }
  return lines.join("\n");
}

function sanitizePinnedState(pinned?: CompactPinnedState): CompactPinnedState | undefined {
  if (pinned === undefined) return undefined;
  const cleaned: {
    goal?: string;
    touchedPaths?: readonly string[];
    pinnedIds?: readonly string[];
    unresolvedApprovals?: readonly string[];
    unresolvedErrors?: readonly string[];
  } = {};
  if (typeof pinned.goal === "string") cleaned.goal = pinned.goal;
  if (Array.isArray(pinned.touchedPaths)) {
    cleaned.touchedPaths = pinned.touchedPaths.filter((v): v is string => typeof v === "string");
  }
  if (Array.isArray(pinned.pinnedIds)) {
    cleaned.pinnedIds = pinned.pinnedIds.filter((v): v is string => typeof v === "string");
  }
  if (Array.isArray(pinned.unresolvedApprovals)) {
    cleaned.unresolvedApprovals = pinned.unresolvedApprovals.filter((v): v is string => typeof v === "string");
  }
  if (Array.isArray(pinned.unresolvedErrors)) {
    cleaned.unresolvedErrors = pinned.unresolvedErrors.filter((v): v is string => typeof v === "string");
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function estimateProjectedTokens(
  systemPrompt: string,
  kernelMessages: readonly KernelMessage[],
): number {
  let chars = systemPrompt.length;
  for (const m of kernelMessages) {
    chars += contentChars(m.content);
    if (m.role === "assistant" && m.toolCalls !== undefined) {
      for (const tc of m.toolCalls) {
        chars += tc.name.length;
        try {
          chars += JSON.stringify(tc.arguments ?? {}).length;
        } catch {
          chars += 2;
        }
      }
    }
  }
  return Math.ceil(chars / 4);
}

// ─── Public Functions ───

/**
 * Dual-tier session compaction evaluation.
 *
 * - Local / small windows (`tier === "local"` or `numCtx <= 32768`):
 *   compacts early at `70%` utilization (`"compact-early"`).
 * - Large / frontier windows (`tier === "large" | "frontier"` or `numCtx >= 100000`):
 *   defers compaction until `85%` utilization (`"prefix-cache-and-spillover-first"`).
 * - Mid windows: compacts at `78%` utilization (`"balanced"`).
 */
export function evaluateSessionCompaction(params: {
  readonly estimatedTokens: number;
  readonly numCtx: number;
  readonly tier?: SessionTier;
}): SessionCompactionEvaluation {
  const { estimatedTokens, numCtx, tier } = params;
  const utilizationRatio = numCtx > 0 ? estimatedTokens / numCtx : 1;

  let threshold: number;
  let strategy: SessionCompactionStrategy;

  if (tier === "local" || (tier === undefined && numCtx <= DEFAULT_LOCAL_NUM_CTX)) {
    threshold = LOCAL_COMPACTION_THRESHOLD;
    strategy = "compact-early";
  } else if (
    tier === "large" ||
    tier === "frontier" ||
    (tier === undefined && numCtx >= FRONTIER_WINDOW_FLOOR)
  ) {
    threshold = FRONTIER_COMPACTION_THRESHOLD;
    strategy = "prefix-cache-and-spillover-first";
  } else {
    threshold = MID_COMPACTION_THRESHOLD;
    strategy = "balanced";
  }

  const recommended = utilizationRatio >= threshold;
  return {
    recommended,
    utilizationRatio,
    threshold,
    strategy,
    ...(recommended
      ? {
          reason: `Context utilization ${(utilizationRatio * 100).toFixed(1)}% reached ${strategy} threshold ${(threshold * 100).toFixed(0)}% (${estimatedTokens}/${numCtx} tokens)`,
        }
      : {}),
  };
}

/**
 * Construct a canonical `compact_boundary` DAG entry guaranteed never to embed
 * full prior history blobs (`hasEmbeddedHistoryBlob(entry) === false`).
 */
export function buildCompactBoundaryEntry(
  params: BuildCompactBoundaryParams,
): CompactBoundarySessionEntry {
  const sanitizedPinned = sanitizePinnedState(params.pinnedState);
  const entry: CompactBoundarySessionEntry = {
    entryId: params.entryId ?? generateSessionEntryId(),
    parentEntryId: params.parentEntryId,
    sessionId: params.sessionId,
    kind: "compact_boundary",
    summary: params.summary,
    compactedUpToEntryId: params.compactedUpToEntryId,
    compactedCount: Math.max(0, Math.trunc(params.compactedCount)),
    timestamp: params.timestamp ?? Date.now(),
    ...(sanitizedPinned !== undefined ? { pinnedState: sanitizedPinned } : {}),
    ...(params.runId !== undefined ? { runId: params.runId } : {}),
    ...(params.tokensBefore !== undefined ? { tokensBefore: Math.max(0, Math.trunc(params.tokensBefore)) } : {}),
    ...(params.tokensAfter !== undefined ? { tokensAfter: Math.max(0, Math.trunc(params.tokensAfter)) } : {}),
  };

  if (hasEmbeddedHistoryBlob(entry)) {
    return {
      entryId: entry.entryId,
      parentEntryId: entry.parentEntryId,
      sessionId: entry.sessionId,
      kind: "compact_boundary",
      summary: entry.summary,
      compactedUpToEntryId: entry.compactedUpToEntryId,
      compactedCount: entry.compactedCount,
      timestamp: entry.timestamp,
    };
  }
  return entry;
}

/**
 * Project a durable ChatSession DAG into a cache-aware provider payload and
 * structured multi-turn `KernelMessage[]` thread.
 */
export function projectSession(input: SessionProjectionInput): SessionProjection {
  const resolved = resolvePolicy(input.policy);
  const tools = input.tools ?? [];
  const systemPrompt = input.staticSystemPrompt;

  const chain = extractSessionEntryChain(input.entries, input.headEntryId);

  let latestBoundaryIdx = -1;
  for (let i = chain.length - 1; i >= 0; i--) {
    if (chain[i]!.kind === "compact_boundary") {
      latestBoundaryIdx = i;
      break;
    }
  }

  const activeEntries = latestBoundaryIdx >= 0 ? chain.slice(latestBoundaryIdx) : chain;
  const activeBoundaryEntryId =
    latestBoundaryIdx >= 0 ? chain[latestBoundaryIdx]!.entryId : undefined;

  // Index post-boundary tool_result entries to identify older spillover candidates.
  const toolResultIndices: number[] = [];
  for (let i = 0; i < activeEntries.length; i++) {
    if (activeEntries[i]!.kind === "tool_result") {
      toolResultIndices.push(i);
    }
  }
  const olderCutoff = Math.max(0, toolResultIndices.length - resolved.keepRecentToolResults);
  const olderToolResultSet = new Set<number>(toolResultIndices.slice(0, olderCutoff));
  const obsSeqByEntryIndex = new Map<number, number>(
    toolResultIndices.map((entryIdx, seq) => [entryIdx, seq]),
  );

  const kernelMessages: KernelMessage[] = [];
  const spillovers: SessionSpilloverRecord[] = [];
  let pendingToolCalls: ToolCallSpec[] = [];
  let pendingThoughts: string[] = [];

  const flushToolCalls = (): void => {
    if (pendingToolCalls.length === 0) return;
    const thoughtText = pendingThoughts.filter((t) => t.trim().length > 0).join("\n");
    kernelMessages.push({
      role: "assistant",
      content: thoughtText,
      toolCalls: pendingToolCalls,
      sessionTurn: true,
    });
    pendingToolCalls = [];
    pendingThoughts = [];
  };

  for (let i = 0; i < activeEntries.length; i++) {
    const entry = activeEntries[i]!;

    if (entry.kind === "session_snapshot") {
      continue;
    }

    if (entry.kind === "compact_boundary") {
      flushToolCalls();
      kernelMessages.push({
        role: "user",
        content: formatCompactBoundaryMessage(entry),
        sessionTurn: true,
      });
      continue;
    }

    if (entry.kind === "tool_call") {
      pendingToolCalls.push({
        id: entry.toolCallId,
        name: entry.toolName,
        arguments: entry.arguments,
      });
      if (entry.thought !== undefined && entry.thought.trim().length > 0) {
        pendingThoughts.push(entry.thought);
      }
      continue;
    }

    if (entry.kind === "tool_result") {
      flushToolCalls();
      const normContent = normalizeContent(entry.content);
      const text = contentText(normContent);
      const rawChars = entry.rawChars ?? text.length;
      let projectedContent: MessageContent = normContent;

      const eligibleForSpillover =
        typeof normContent === "string" &&
        entry.toolName !== "recall" &&
        olderToolResultSet.has(i) &&
        text.length > resolved.spilloverMinChars;

      const lockedByPrefixCache =
        resolved.preserveCachedPrefix &&
        entry.spilloverPath === undefined &&
        (resolved.cachedPrefixMessageCount === undefined ||
          kernelMessages.length < resolved.cachedPrefixMessageCount);

      if (eligibleForSpillover && !lockedByPrefixCache) {
        const header = `[tool_result spillover: ${entry.toolName} (${rawChars} chars, callId=${entry.toolCallId})]`;
        if (entry.spilloverPath !== undefined) {
          const { head, tail, elided } = headTailPreview(text, resolved.spilloverPreviewChars);
          const body = elided === 0 ? head : `${head}\n[... ${elided} chars elided ...]\n${tail}`;
          projectedContent =
            `${header}\n${body}\nrestore: ${entry.spilloverPath}; ${rawChars} chars\n` +
            `[truncated preview — do NOT guess or fabricate unseen values; read ${entry.spilloverPath}]`;
          spillovers.push({
            callId: entry.toolCallId,
            toolName: entry.toolName,
            rawChars,
            path: entry.spilloverPath,
          });
        } else {
          const runId = resolved.spilloverTarget?.runId ?? entry.runId ?? entry.sessionId;
          const out = spillObservation({
            raw: text,
            toolName: entry.toolName,
            obsSeq: obsSeqByEntryIndex.get(i) ?? 0,
            header,
            previewChars: resolved.spilloverPreviewChars,
            ...(resolved.spilloverTarget !== undefined
              ? { target: { baseDir: resolved.spilloverTarget.baseDir, runId } }
              : {}),
          });
          projectedContent = out.content;
          spillovers.push({
            callId: entry.toolCallId,
            toolName: entry.toolName,
            rawChars,
            ...(out.spill?.path !== undefined ? { path: out.spill.path } : {}),
          });
        }
      }

      kernelMessages.push({
        role: "tool_result",
        toolCallId: entry.toolCallId,
        toolName: entry.toolName,
        content: projectedContent,
        ...(entry.isError !== undefined ? { isError: entry.isError } : {}),
        ...(entry.storedKey !== undefined ? { storedKey: entry.storedKey } : {}),
        sessionTurn: true,
      });
      continue;
    }

    if (entry.kind === "turn") {
      flushToolCalls();
      const normContent = normalizeContent(entry.content);
      if (entry.role === "user") {
        kernelMessages.push({
          role: "user",
          content: normContent,
          sessionTurn: true,
        });
      } else {
        kernelMessages.push({
          role: "assistant",
          content: normContent,
          ...(entry.groundedIds !== undefined ? { groundedIds: entry.groundedIds } : {}),
          sessionTurn: true,
        });
      }
    }
  }

  flushToolCalls();

  // Exact breakpoint BEFORE appending the volatile current turn.
  const stableMessageCount = kernelMessages.length;

  let volatileTailText: string | undefined;
  if (input.currentTurn !== undefined) {
    volatileTailText = renderVolatileContext(input.currentTurn.volatileContext);
    const normTurn = normalizeContent(input.currentTurn.content);
    let currentContent: MessageContent = normTurn;

    if (volatileTailText !== undefined) {
      if (typeof normTurn === "string") {
        currentContent =
          normTurn.length > 0 ? `${normTurn}\n\n${volatileTailText}` : volatileTailText;
      } else {
        currentContent = [...normTurn, { type: "text", text: `\n\n${volatileTailText}` }];
      }
    }

    kernelMessages.push({
      role: "user",
      content: currentContent,
    });
  }

  const messages: readonly LLMMessage[] = toLLMMessages(kernelMessages);
  const estimatedTokens = estimateProjectedTokens(systemPrompt, kernelMessages);
  const compaction = evaluateSessionCompaction({
    estimatedTokens,
    numCtx: resolved.numCtx,
    tier: resolved.tier,
  });

  return {
    tools,
    systemPrompt,
    messages,
    kernelMessages,
    stableMessageCount,
    ...(volatileTailText !== undefined ? { volatileTailText } : {}),
    spillovers,
    ...(activeBoundaryEntryId !== undefined ? { activeBoundaryEntryId } : {}),
    compaction,
  };
}

/**
 * Reusable cache-aware projector wrapping {@link projectSession} and
 * {@link evaluateSessionCompaction} with optional default policy settings.
 */
export class SessionProjector {
  private readonly defaultPolicy: SessionProjectionPolicy | undefined;

  constructor(defaultPolicy?: SessionProjectionPolicy) {
    this.defaultPolicy = defaultPolicy;
  }

  /**
   * Project a durable ChatSession DAG into a cache-aware provider payload and
   * structured multi-turn `KernelMessage[]` thread.
   */
  project(input: SessionProjectionInput): SessionProjection {
    const mergedPolicy: SessionProjectionPolicy | undefined =
      this.defaultPolicy !== undefined || input.policy !== undefined
        ? { ...this.defaultPolicy, ...input.policy }
        : undefined;
    return projectSession({
      ...input,
      ...(mergedPolicy !== undefined ? { policy: mergedPolicy } : {}),
    });
  }

  /**
   * Evaluate whether the session should compact under the dual-tier policy.
   */
  evaluateCompaction(params: {
    readonly estimatedTokens: number;
    readonly numCtx?: number;
    readonly tier?: SessionTier;
  }): SessionCompactionEvaluation {
    const resolved = resolvePolicy({
      ...this.defaultPolicy,
      ...(params.tier !== undefined ? { tier: params.tier } : {}),
      ...(params.numCtx !== undefined ? { numCtx: params.numCtx } : {}),
    });
    return evaluateSessionCompaction({
      estimatedTokens: params.estimatedTokens,
      numCtx: resolved.numCtx,
      tier: resolved.tier,
    });
  }
}
