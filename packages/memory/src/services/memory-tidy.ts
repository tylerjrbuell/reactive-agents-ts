/**
 * Tier-0 Zero-Token Deterministic Memory Tidy Engine.
 *
 * Performs SQLite-backed maintenance for an agent's memory without invoking any LLM:
 * - Retroactively scrubs poisoned unpinned semantic entries (self-capability claims
 *   and blocked empty-argument tool-gate refusals).
 * - Deduplicates semantic entries by normalized whitespace/case, keeping the pinned
 *   or highest-importance + newest copy.
 * - Prunes stale, low-importance, unaccessed unpinned semantic entries.
 * - Enforces semantic and episodic row caps while strictly preserving pinned entries.
 * - Expires episodic log entries past the retention window.
 * - Removes dangling Zettelkasten links whose source or target no longer exists.
 *
 * Supports `dryRun: true` to compute exact counts without mutating SQLite rows.
 */

import { Effect, Schema } from "effect";
import { MemoryDatabase } from "../database.js";
import type { DatabaseError } from "../errors.js";
import { safeJsonParse } from "../json-utils.js";
import { containsSelfCapabilityClaim } from "../self-capability-claim.js";
import { containsToolGateRefusal } from "../tool-gate-error.js";

const MS_PER_DAY = 86_400_000;

/** Policy schema controlling deterministic Tier-0 memory maintenance. */
export const MemoryTidyPolicySchema = Schema.Struct({
  /** Maximum total semantic entries to keep for the agent (pinned entries are never pruned). Default: 500. */
  maxSemanticEntries: Schema.optional(Schema.Number),
  /** Maximum episodic log entries to keep for the agent. Default: 1000. */
  maxEpisodicEntries: Schema.optional(Schema.Number),
  /** Delete episodic log entries older than this many days. Default: 30. */
  episodicRetentionDays: Schema.optional(Schema.Number),
  /** Delete unpinned semantic entries with importance < 0.4 and access_count === 0 older than this many days. Default: 90. */
  staleSemanticDays: Schema.optional(Schema.Number),
  /** Collapse normalized whitespace/case duplicate semantic entries, keeping pinned or highest-importance + newest. Default: true. */
  deduplicate: Schema.optional(Schema.Boolean),
  /** Retroactively purge unpinned semantic entries matching self-capability-claim or tool-gate-refusal filters. Default: true. */
  scrubPoison: Schema.optional(Schema.Boolean),
  /** Remove Zettelkasten links whose source or target entry no longer exists. Default: true. */
  cleanOrphanLinks: Schema.optional(Schema.Boolean),
  /** Compute exact report counts without deleting any SQLite rows. Default: false. */
  dryRun: Schema.optional(Schema.Boolean),
});

export type MemoryTidyPolicy = typeof MemoryTidyPolicySchema.Type;

/** Structured summary returned by {@link tidyMemory}. */
export const MemoryTidyReportSchema = Schema.Struct({
  agentId: Schema.String,
  dryRun: Schema.Boolean,
  deduped: Schema.Number,
  expiredEpisodic: Schema.Number,
  prunedStaleSemantic: Schema.Number,
  cappedSemantic: Schema.Number,
  cappedEpisodic: Schema.Number,
  poisonPurged: Schema.Number,
  orphanLinksRemoved: Schema.Number,
  keptSemantic: Schema.Number,
  keptEpisodic: Schema.Number,
  keptPinned: Schema.Number,
  estimatedCharsFreed: Schema.Number,
  durationMs: Schema.Number,
});

export type MemoryTidyReport = typeof MemoryTidyReportSchema.Type;

/** Default maintenance policy applied when fields are omitted. */
export const DEFAULT_MEMORY_TIDY_POLICY: Required<MemoryTidyPolicy> = {
  maxSemanticEntries: 500,
  maxEpisodicEntries: 1000,
  episodicRetentionDays: 30,
  staleSemanticDays: 90,
  deduplicate: true,
  scrubPoison: true,
  cleanOrphanLinks: true,
  dryRun: false,
};

interface SemanticTidyRow {
  readonly id: string;
  readonly content: string;
  readonly summary: string;
  readonly importance: number;
  readonly pinned: number;
  readonly tags: string;
  readonly access_count: number;
  readonly updated_at: string;
  readonly last_accessed_at: string;
}

interface EpisodicTidyRow {
  readonly id: string;
  readonly content: string;
  readonly created_at: string;
}

interface LinkTidyRow {
  readonly source_id: string;
  readonly target_id: string;
}

const normalizeContentKey = (content: string): string =>
  content.trim().replace(/\s+/g, " ").toLowerCase();

const parseTimestampMs = (iso: string): number => {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
};

const compareSemanticPriorityDesc = (
  a: SemanticTidyRow,
  b: SemanticTidyRow,
): number => {
  const aPinned = Boolean(a.pinned) ? 1 : 0;
  const bPinned = Boolean(b.pinned) ? 1 : 0;
  if (aPinned !== bPinned) return bPinned - aPinned;
  if (a.importance !== b.importance) return b.importance - a.importance;
  const aUpdated = parseTimestampMs(a.updated_at);
  const bUpdated = parseTimestampMs(b.updated_at);
  if (aUpdated !== bUpdated) return bUpdated - aUpdated;
  if (a.access_count !== b.access_count) return b.access_count - a.access_count;
  return a.id.localeCompare(b.id);
};

/**
 * Run deterministic, zero-token maintenance on an agent's SQLite memory store.
 *
 * Pinned semantic entries (`pinned = 1`) are strictly preserved across every
 * phase, including poison scrubbing, deduplication, stale pruning, and
 * `maxSemanticEntries` capping.
 */
export const tidyMemory = (
  agentId: string,
  policy?: MemoryTidyPolicy,
): Effect.Effect<MemoryTidyReport, DatabaseError, MemoryDatabase> =>
  Effect.gen(function* () {
    const startMs = Date.now();
    const db = yield* MemoryDatabase;
    const resolved: Required<MemoryTidyPolicy> = {
      maxSemanticEntries:
        policy?.maxSemanticEntries ?? DEFAULT_MEMORY_TIDY_POLICY.maxSemanticEntries,
      maxEpisodicEntries:
        policy?.maxEpisodicEntries ?? DEFAULT_MEMORY_TIDY_POLICY.maxEpisodicEntries,
      episodicRetentionDays:
        policy?.episodicRetentionDays ??
        DEFAULT_MEMORY_TIDY_POLICY.episodicRetentionDays,
      staleSemanticDays:
        policy?.staleSemanticDays ?? DEFAULT_MEMORY_TIDY_POLICY.staleSemanticDays,
      deduplicate: policy?.deduplicate ?? DEFAULT_MEMORY_TIDY_POLICY.deduplicate,
      scrubPoison: policy?.scrubPoison ?? DEFAULT_MEMORY_TIDY_POLICY.scrubPoison,
      cleanOrphanLinks:
        policy?.cleanOrphanLinks ?? DEFAULT_MEMORY_TIDY_POLICY.cleanOrphanLinks,
      dryRun: policy?.dryRun ?? DEFAULT_MEMORY_TIDY_POLICY.dryRun,
    };

    const nowMs = Date.now();
    const semanticRows = yield* db.query<SemanticTidyRow>(
      `SELECT id, content, summary, importance, pinned, tags, access_count, updated_at, last_accessed_at
       FROM semantic_memory
       WHERE agent_id = ?`,
      [agentId],
    );

    const episodicRows = yield* db.query<EpisodicTidyRow>(
      `SELECT id, content, created_at
       FROM episodic_log
       WHERE agent_id = ?
       ORDER BY created_at DESC, id DESC`,
      [agentId],
    );

    const semanticToDelete = new Set<string>();
    const episodicToDelete = new Set<string>();
    let deduped = 0;
    let expiredEpisodic = 0;
    let prunedStaleSemantic = 0;
    let cappedSemantic = 0;
    let cappedEpisodic = 0;
    let poisonPurged = 0;
    let orphanLinksRemoved = 0;
    let estimatedCharsFreed = 0;

    const markSemanticDelete = (row: SemanticTidyRow): void => {
      if (Boolean(row.pinned) || semanticToDelete.has(row.id)) return;
      semanticToDelete.add(row.id);
      estimatedCharsFreed += row.content.length + row.summary.length;
    };

    const markEpisodicDelete = (row: EpisodicTidyRow): void => {
      if (episodicToDelete.has(row.id)) return;
      episodicToDelete.add(row.id);
      estimatedCharsFreed += row.content.length;
    };

    // 1. Retroactively scrub poisoned unpinned semantic entries
    if (resolved.scrubPoison) {
      for (const row of semanticRows) {
        if (Boolean(row.pinned)) continue;
        const tags = safeJsonParse<string[]>(row.tags, []);
        if (
          containsSelfCapabilityClaim(row.content, undefined, tags) ||
          containsToolGateRefusal(row.content)
        ) {
          markSemanticDelete(row);
          poisonPurged++;
        }
      }
    }

    // 2. Deduplicate remaining semantic entries by normalized whitespace/case
    if (resolved.deduplicate) {
      const groups = new Map<string, SemanticTidyRow[]>();
      for (const row of semanticRows) {
        if (semanticToDelete.has(row.id)) continue;
        const key = normalizeContentKey(row.content);
        const list = groups.get(key);
        if (list) list.push(row);
        else groups.set(key, [row]);
      }

      for (const group of groups.values()) {
        if (group.length <= 1) continue;
        group.sort(compareSemanticPriorityDesc);
        for (let i = 1; i < group.length; i++) {
          const candidate = group[i]!;
          if (Boolean(candidate.pinned)) continue;
          markSemanticDelete(candidate);
          deduped++;
        }
      }
    }

    // 3. Prune stale, low-importance, unaccessed unpinned semantic entries
    const staleCutoffMs = nowMs - resolved.staleSemanticDays * MS_PER_DAY;
    for (const row of semanticRows) {
      if (Boolean(row.pinned) || semanticToDelete.has(row.id)) continue;
      if (row.importance < 0.4 && row.access_count === 0) {
        const lastActivityMs = Math.max(
          parseTimestampMs(row.updated_at),
          parseTimestampMs(row.last_accessed_at),
        );
        if (lastActivityMs < staleCutoffMs) {
          markSemanticDelete(row);
          prunedStaleSemantic++;
        }
      }
    }

    // 4. Cap remaining semantic entries (pinned entries are never pruned)
    const remainingSemantic = semanticRows.filter((r) => !semanticToDelete.has(r.id));
    const keptPinned = remainingSemantic.filter((r) => Boolean(r.pinned)).length;
    const unpinnedRemaining = remainingSemantic.filter((r) => !Boolean(r.pinned));
    const unpinnedBudget = Math.max(0, resolved.maxSemanticEntries - keptPinned);

    if (unpinnedRemaining.length > unpinnedBudget) {
      unpinnedRemaining.sort(compareSemanticPriorityDesc);
      for (let i = unpinnedBudget; i < unpinnedRemaining.length; i++) {
        markSemanticDelete(unpinnedRemaining[i]!);
        cappedSemantic++;
      }
    }

    // 5. Expire old episodic rows and cap remaining episodic rows
    const episodicCutoffMs = nowMs - resolved.episodicRetentionDays * MS_PER_DAY;
    const survivingEpisodic: EpisodicTidyRow[] = [];
    for (const row of episodicRows) {
      if (parseTimestampMs(row.created_at) < episodicCutoffMs) {
        markEpisodicDelete(row);
        expiredEpisodic++;
      } else {
        survivingEpisodic.push(row);
      }
    }

    if (survivingEpisodic.length > resolved.maxEpisodicEntries) {
      for (let i = resolved.maxEpisodicEntries; i < survivingEpisodic.length; i++) {
        markEpisodicDelete(survivingEpisodic[i]!);
        cappedEpisodic++;
      }
    }

    // 6. Identify dangling Zettelkasten links
    const linksToDelete: LinkTidyRow[] = [];
    if (resolved.cleanOrphanLinks) {
      const allSemanticIds = yield* db.query<{ id: string }>(
        `SELECT id FROM semantic_memory`,
      );
      const survivingIds = new Set<string>();
      for (const row of allSemanticIds) {
        if (!semanticToDelete.has(row.id)) survivingIds.add(row.id);
      }

      const allLinks = yield* db.query<LinkTidyRow>(
        `SELECT source_id, target_id FROM zettel_links`,
      );
      for (const link of allLinks) {
        if (!survivingIds.has(link.source_id) || !survivingIds.has(link.target_id)) {
          linksToDelete.push(link);
        }
      }
      orphanLinksRemoved = linksToDelete.length;
    }

    // 7. Apply deletions atomically unless dryRun
    if (
      !resolved.dryRun &&
      (semanticToDelete.size > 0 ||
        episodicToDelete.size > 0 ||
        linksToDelete.length > 0)
    ) {
      yield* db.transaction((tx) =>
        Effect.gen(function* () {
          for (const id of semanticToDelete) {
            yield* tx.exec(`DELETE FROM semantic_memory WHERE id = ?`, [id]);
          }
          for (const id of episodicToDelete) {
            yield* tx.exec(`DELETE FROM episodic_log WHERE id = ?`, [id]);
          }
          for (const link of linksToDelete) {
            yield* tx.exec(
              `DELETE FROM zettel_links WHERE source_id = ? AND target_id = ?`,
              [link.source_id, link.target_id],
            );
          }
        }),
      );
    }

    return {
      agentId,
      dryRun: resolved.dryRun,
      deduped,
      expiredEpisodic,
      prunedStaleSemantic,
      cappedSemantic,
      cappedEpisodic,
      poisonPurged,
      orphanLinksRemoved,
      keptSemantic: semanticRows.length - semanticToDelete.size,
      keptEpisodic: episodicRows.length - episodicToDelete.size,
      keptPinned,
      estimatedCharsFreed,
      durationMs: Math.max(0, Date.now() - startMs),
    };
  });
