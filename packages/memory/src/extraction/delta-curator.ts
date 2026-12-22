import type { SkillRecord } from "@reactive-agents/core";
import type { MemoryId, SemanticEntry } from "../types.js";
import { containsSelfCapabilityClaim } from "../self-capability-claim.js";
import { containsToolGateRefusal } from "../tool-gate-error.js";
import { computeSkillSha256, evaluateSkillGuard } from "../skill-guard/index.js";

/**
 * Structured fact observed during a run. The curator consumes these instead of
 * the transcript, so no model call is needed to turn a run into memory deltas.
 */
export type RunFact =
  | {
      readonly kind: "tool-outcome";
      readonly tool: string;
      readonly success: boolean;
      /** Optional short note, e.g. a lesson or the error class. Free text: guarded. */
      readonly note?: string;
    }
  | {
      readonly kind: "exit-gate";
      readonly verdict: "pass" | "fail";
      /** Optional reason the exit gate gave. Free text: guarded. */
      readonly reason?: string;
    }
  | {
      readonly kind: "activity";
      /** Stable activity key, e.g. a skill or strategy name. */
      readonly key: string;
      readonly count?: number;
    };

/** Options for {@link curateMemoryDeltas}. */
export interface CurateOptions {
  /** Agent that owns the produced entries. */
  readonly agentId: string;
  /** Timestamp stamped on every entry. Injected so output is byte-equal across calls. */
  readonly now: Date;
  /** The agent's own names, forwarded to the self-capability noise filter. */
  readonly selfNames?: readonly string[];
  /** Maximum entries returned. Default 8. */
  readonly maxEntries?: number;
  /** Maximum characters per entry content. Default 160. */
  readonly maxContentChars?: number;
  readonly taskId?: string;
  readonly runId?: string;
}

/** A curated entry that the P2 skill guard refused. */
export interface BlockedDelta {
  readonly content: string;
  readonly ruleIds: readonly string[];
}

/** Result of {@link curateMemoryDeltas}. */
export interface CuratedDeltas {
  readonly entries: readonly SemanticEntry[];
  readonly blocked: readonly BlockedDelta[];
}

const DEFAULT_MAX_ENTRIES = 8;
const DEFAULT_MAX_CONTENT_CHARS = 160;

const squash = (s: string): string => s.replace(/\s+/g, " ").trim();

const clip = (s: string, max: number): string =>
  s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`;

interface Candidate {
  readonly content: string;
  readonly tags: readonly string[];
  readonly baseImportance: number;
}

const toCandidate = (fact: RunFact, maxChars: number): Candidate | undefined => {
  switch (fact.kind) {
    case "tool-outcome": {
      const tool = squash(fact.tool);
      if (tool.length === 0) return undefined;
      const note = fact.note === undefined ? "" : squash(fact.note);
      const head = `Tool ${tool} ${fact.success ? "succeeded" : "failed"}`;
      return {
        content: clip(note.length > 0 ? `${head}: ${note}` : head, maxChars),
        tags: ["run-delta", "tool-outcome", tool.toLowerCase()],
        baseImportance: fact.success ? 0.4 : 0.6,
      };
    }
    case "exit-gate": {
      const reason = fact.reason === undefined ? "" : squash(fact.reason);
      const head = `Exit gate ${fact.verdict === "pass" ? "passed" : "failed"}`;
      return {
        content: clip(reason.length > 0 ? `${head}: ${reason}` : head, maxChars),
        tags: ["run-delta", "exit-gate"],
        baseImportance: fact.verdict === "fail" ? 0.7 : 0.5,
      };
    }
    case "activity": {
      const key = squash(fact.key);
      if (key.length === 0) return undefined;
      return {
        content: clip(`Activity ${key}`, maxChars),
        tags: ["run-delta", "activity"],
        baseImportance: 0.3,
      };
    }
  }
};

/** Dedup key: case- and whitespace-insensitive content hash. */
const contentHash = (content: string): string =>
  computeSkillSha256(squash(content).toLowerCase());

/** Minimal skill-shaped wrapper so the P2 guard can evaluate delta text as retrievable instructions. */
const asGuardSkill = (id: string, content: string, agentId: string, now: Date): SkillRecord => ({
  id,
  name: id,
  description: "",
  agentId,
  source: "learned",
  instructions: content,
  version: 1,
  versionHistory: [],
  config: {
    strategy: "reactive",
    temperature: 0,
    maxIterations: 1,
    promptTemplateId: "delta",
    systemPromptTokens: 0,
    compressionEnabled: false,
  },
  evolutionMode: "locked",
  confidence: "tentative",
  successRate: 0,
  useCount: 0,
  refinementCount: 0,
  taskCategories: [],
  modelAffinities: [],
  base: null,
  avgPostActivationEntropyDelta: 0,
  avgConvergenceIteration: 0,
  convergenceSpeedTrend: [],
  conflictsWith: [],
  lastActivatedAt: null,
  lastRefinedAt: null,
  createdAt: now,
  updatedAt: now,
  contentVariants: { full: content, summary: null, condensed: null },
});

/**
 * Deterministically turn structured run facts into compact, deduplicated
 * semantic delta entries. Pure and synchronous: no model call, no clock read,
 * no randomness, so identical input yields byte-equal output.
 *
 * Pipeline: render each fact to one short line, deduplicate by content hash
 * (repeats raise importance), drop self-capability claims and tool-gate
 * refusals (same filters as the memory extractor), run each survivor through
 * the P2 skill guard at the retrieve boundary (blocked ones go to `blocked`),
 * then order by importance desc / id asc and cap at `maxEntries`.
 *
 * Not wired into the memory flush: the default flush path is unchanged.
 */
export const curateMemoryDeltas = (
  facts: readonly RunFact[],
  opts: CurateOptions,
): CuratedDeltas => {
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxChars = opts.maxContentChars ?? DEFAULT_MAX_CONTENT_CHARS;

  const byHash = new Map<string, { candidate: Candidate; count: number }>();
  for (const fact of facts) {
    const candidate = toCandidate(fact, maxChars);
    if (candidate === undefined) continue;
    const hash = contentHash(candidate.content);
    const seen = byHash.get(hash);
    if (seen === undefined) byHash.set(hash, { candidate, count: 1 });
    else seen.count += 1;
  }

  const entries: SemanticEntry[] = [];
  const blocked: BlockedDelta[] = [];

  for (const [hash, { candidate, count }] of byHash) {
    const { content, tags } = candidate;
    if (containsSelfCapabilityClaim(content, opts.selfNames, tags)) continue;
    if (containsToolGateRefusal(content)) continue;

    const id = `delta-${hash.slice(0, 16)}`;
    const verdict = evaluateSkillGuard({
      phase: "retrieve",
      skill: asGuardSkill(id, content, opts.agentId, opts.now),
    });
    if (verdict.action === "block") {
      blocked.push({ content, ruleIds: verdict.matchedRuleIds });
      continue;
    }

    entries.push({
      id: id as MemoryId,
      agentId: opts.agentId,
      content,
      summary: clip(content, 100),
      importance: Math.min(1, candidate.baseImportance + 0.05 * (count - 1)),
      verified: false,
      tags: [...tags],
      createdAt: opts.now,
      updatedAt: opts.now,
      accessCount: 0,
      lastAccessedAt: opts.now,
      ...(opts.taskId !== undefined ? { taskId: opts.taskId } : {}),
      ...(opts.runId !== undefined ? { runId: opts.runId } : {}),
    });
  }

  entries.sort((a, b) => b.importance - a.importance || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  blocked.sort((a, b) => (a.content < b.content ? -1 : a.content > b.content ? 1 : 0));

  return { entries: entries.slice(0, Math.max(0, maxEntries)), blocked };
};
