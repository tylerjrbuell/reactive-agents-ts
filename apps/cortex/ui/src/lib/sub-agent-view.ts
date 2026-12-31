import {
  findSubAgentGroup,
  goalSummaryOf,
  subAgentCardOf,
  visibleThoughts,
  type ChecklistSnapshotWire,
  type PersistedSubAgent,
  type SubAgentCard,
  type SubAgentTrace,
  type TurnEnding,
  type TurnOutcome,
  type TurnTrace,
} from "@reactive-agents/ui-core";
import type { ChatTurn } from "./stores/chat-store.js";

/**
 * One sub-agent as the chat renders it. Its `turn` is a synthetic assistant turn,
 * so the EXISTING transcript components (`ChatTranscript`) render a child's
 * narration / tool groups / grandchildren with no second code path.
 */
export interface ChatSubAgent {
  /** Stable key: the child's task id (`run.key`), the suffix of its live checklist group key. */
  readonly key: string;
  readonly name: string;
  readonly depth: number;
  readonly status: "running" | "done" | "failed";
  /** Original sub-agent key/id when this record represents a continuation. */
  readonly continuedFrom?: string;
  /** 1-based attempt count when this sub-agent was continued in place. */
  readonly attempts?: number;
  /** How the child's run ended (abstained, partial, …), when it reported. */
  readonly ending?: TurnEnding;
  /** Why it failed or abstained, when reported. */
  readonly reason?: string;
  /** Strategy the child's run reported. */
  readonly strategy?: string;
  /** 0 when the lifecycle start was never seen. */
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly tokens?: number;
  readonly costUsd?: number;
  readonly output?: string;
  readonly turn: ChatTurn;
}

const childTurn = (over: Partial<ChatTurn>): ChatTurn => ({ id: 0, role: "assistant", content: "", tokensUsed: 0, ts: 0, ...over });

const FINAL_ANSWER_PREFIX_RE = /^\s*FINAL\s+ANSWER\s*:\s*/i;
const FINAL_ANSWER_BLOCK_RE = /^(?:([\s\S]*?)\r?\n)?\s*FINAL\s+ANSWER\s*:\s*([\s\S]*)$/i;
const looseText = (text: string | undefined): string =>
  (text ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

function stripFinalAnswerEcho(text: string | undefined, answerLoose: string): string | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const m = FINAL_ANSWER_BLOCK_RE.exec(trimmed);
  if (m) {
    const preamble = m[1]?.trim() ?? "";
    const echoed = looseText(m[2]);
    if (
      echoed.length === 0 ||
      echoed === answerLoose ||
      answerLoose.includes(echoed) ||
      echoed.includes(answerLoose)
    ) {
      return preamble || undefined;
    }
  }
  if (looseText(trimmed) === answerLoose) return undefined;
  return text;
}

/**
 * Deduplicate/strip raw `FINAL ANSWER:` echo lines from a drilled sub-agent or
 * autonomous-run turn's reasoning steps when the response bubble (`turn.content`)
 * already renders that answer.
 */
export function dedupeSubAgentTurn(turn: ChatTurn): ChatTurn {
  const rawContent = turn.content ?? "";
  const cleanedContent = FINAL_ANSWER_PREFIX_RE.test(rawContent)
    ? rawContent.replace(FINAL_ANSWER_PREFIX_RE, "")
    : rawContent;
  const answerLoose = looseText(cleanedContent);
  if (answerLoose.length === 0) {
    return cleanedContent === rawContent ? turn : { ...turn, content: cleanedContent };
  }
  const steps = turn.reasoningSteps;
  if (!steps || steps.length === 0) {
    return cleanedContent === rawContent ? turn : { ...turn, content: cleanedContent };
  }
  let changed = cleanedContent !== rawContent;
  const nextSteps = steps.map((step) => {
    const nextThought = stripFinalAnswerEcho(step.thought, answerLoose);
    const nextNarration = stripFinalAnswerEcho(step.narration, answerLoose);
    if (nextThought !== step.thought || nextNarration !== step.narration) {
      changed = true;
      const copy = { ...step };
      if (nextThought === undefined) delete copy.thought;
      else copy.thought = nextThought;
      if (nextNarration === undefined) delete copy.narration;
      else copy.narration = nextNarration;
      return copy;
    }
    return step;
  });
  return changed ? { ...turn, content: cleanedContent, reasoningSteps: nextSteps } : turn;
}

const endingOf = (o: TurnOutcome | undefined): { ending?: TurnEnding; reason?: string } => {
  if (o === undefined) return {};
  const reason = o.abstention?.reason ?? o.error;
  return { ending: o.ending, ...(reason ? { reason } : {}) };
};

/**
 * A finished child that did not succeed, as the run ending its synthetic turn carries, so the
 * drill-in transcript closes with the same ending note (and summary outcome) as a top-level turn.
 */
const childRunFailed = (status: ChatSubAgent["status"], o: TurnOutcome | undefined): Pick<ChatTurn, "runFailed"> => {
  if (status !== "failed") return {};
  const ending = o?.ending === "partial" || o?.ending === "abstained" ? o.ending : "failed";
  return {
    runFailed: {
      ending,
      ...(o?.error ? { error: o.error } : {}),
      ...(o?.terminatedBy ? { terminatedBy: o.terminatedBy } : {}),
      ...(o?.abstention ? { abstention: o.abstention } : {}),
      ...(o?.unfinished ? { unfinished: o.unfinished } : {}),
    },
  };
};

function extractContinuedFrom(obj: unknown): string | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  const rec = obj as { continuedFrom?: unknown; run?: { continuedFrom?: unknown } };
  if (typeof rec.continuedFrom === "string" && rec.continuedFrom.trim().length > 0) {
    return rec.continuedFrom.trim();
  }
  if (typeof rec.run?.continuedFrom === "string" && rec.run.continuedFrom.trim().length > 0) {
    return rec.run.continuedFrom.trim();
  }
  return undefined;
}

/**
 * Defensively collapse `ChatSubAgent` entries sharing the same logical `key` or
 * linked via `continuedFrom` into a single canonical `ChatSubAgent` with latest
 * status, cumulative tokens/cost, incremented attempt count, and merged transcript
 * history (reasoningSteps + deduplicated toolCalls).
 */
export function collapseSubAgentLineage(agents: readonly ChatSubAgent[]): ChatSubAgent[] {
  if (agents.length <= 1) return [...agents];
  const order: string[] = [];
  const byKey = new Map<string, ChatSubAgent>();
  const refToCanonical = new Map<string, string>();

  for (const incoming of agents) {
    const parentRef = incoming.continuedFrom?.trim();
    const canonicalKey =
      (parentRef ? refToCanonical.get(parentRef) : undefined) ??
      refToCanonical.get(incoming.key);

    if (!canonicalKey) {
      order.push(incoming.key);
      byKey.set(incoming.key, incoming);
      refToCanonical.set(incoming.key, incoming.key);
      continue;
    }

    const prev = byKey.get(canonicalKey)!;
    refToCanonical.set(incoming.key, canonicalKey);
    if (parentRef) refToCanonical.set(parentRef, canonicalKey);

    const prevSteps = prev.turn.reasoningSteps ?? [];
    const nextSteps = incoming.turn.reasoningSteps ?? [];
    const mergedSteps = [...prevSteps, ...nextSteps];

    const prevCalls = prev.turn.toolCalls ?? [];
    const nextCalls = incoming.turn.toolCalls ?? [];
    const seenCallIds = new Set(prevCalls.map((c) => c.id));
    const mergedCalls = [...prevCalls, ...nextCalls.filter((c) => !seenCallIds.has(c.id))];

    const mergedTokens = (prev.tokens ?? 0) + (incoming.tokens ?? 0);
    const mergedCost = (prev.costUsd ?? 0) + (incoming.costUsd ?? 0);
    const mergedAttempts = (prev.attempts ?? 1) + (incoming.attempts ?? 1);
    const isRunning = incoming.status === "running";

    const mergedTurn: ChatTurn = {
      ...prev.turn,
      ...incoming.turn,
      streaming: isRunning,
      content: incoming.turn.content || prev.turn.content,
      ...(isRunning && incoming.turn.liveText ? { liveText: incoming.turn.liveText } : { liveText: undefined }),
      ...(mergedSteps.length > 0 ? { reasoningSteps: mergedSteps } : {}),
      ...(mergedCalls.length > 0 ? { toolCalls: mergedCalls } : {}),
      ...(incoming.status === "failed" && incoming.turn.runFailed
        ? { runFailed: incoming.turn.runFailed }
        : { runFailed: undefined }),
    };

    const merged: ChatSubAgent = {
      key: prev.key,
      name: incoming.name || prev.name,
      depth: prev.depth,
      status: incoming.status,
      ...(prev.continuedFrom || parentRef ? { continuedFrom: prev.continuedFrom ?? parentRef } : {}),
      attempts: mergedAttempts,
      ...(!isRunning && incoming.ending !== undefined ? { ending: incoming.ending } : {}),
      ...(!isRunning && incoming.reason !== undefined ? { reason: incoming.reason } : {}),
      ...(incoming.strategy ?? prev.strategy ? { strategy: incoming.strategy ?? prev.strategy } : {}),
      startedAt: prev.startedAt || incoming.startedAt,
      ...(!isRunning && (incoming.endedAt ?? prev.endedAt) !== undefined
        ? { endedAt: incoming.endedAt ?? prev.endedAt }
        : {}),
      ...(mergedTokens > 0 ? { tokens: mergedTokens } : {}),
      ...(mergedCost > 0 ? { costUsd: mergedCost } : {}),
      ...(incoming.output ?? prev.output ? { output: incoming.output ?? prev.output } : {}),
      turn: mergedTurn,
    };
    byKey.set(canonicalKey, merged);
  }

  return order.map((k) => byKey.get(k)!);
}

/** Project live fold output (`TurnTraceState.subAgents`) into chat sub-agents, in start order. */
export function projectSubAgents(blocks: Readonly<Record<string, SubAgentTrace>>): ChatSubAgent[] {
  return collapseSubAgentLineage(
    Object.entries(blocks).map(([key, b]): ChatSubAgent => {
      const thoughts = visibleThoughts(b.trace);
      const nested = projectSubAgents(b.trace.subAgents);
      const running = b.status === "running";
      const continuedFrom = extractContinuedFrom(b);
      return {
        key,
        name: b.run.name,
        depth: b.run.depth,
        status: b.status,
        ...(continuedFrom ? { continuedFrom } : {}),
        ...endingOf(b.trace.outcome),
        ...(b.trace.strategy !== undefined ? { strategy: b.trace.strategy } : {}),
        startedAt: b.startedAt,
        ...(b.endedAt !== undefined ? { endedAt: b.endedAt } : {}),
        ...(b.tokens !== undefined ? { tokens: b.tokens } : {}),
        ...(b.costUsd !== undefined ? { costUsd: b.costUsd } : {}),
        ...(b.output !== undefined ? { output: b.output } : {}),
        turn: childTurn({
          streaming: running,
          content: b.output ?? "",
          ...(running && b.trace.pending.length > 0 ? { liveText: b.trace.pending } : {}),
          reasoningSteps: Object.keys(thoughts)
            .map(Number)
            .sort((x, y) => x - y)
            .map((iteration) => ({ iteration, maxIterations: 0, thought: thoughts[iteration]! })),
          toolCalls: [...b.trace.calls],
          ...childRunFailed(b.status, b.trace.outcome),
          ...(b.trace.checklist !== undefined ? { checklist: b.trace.checklist } : {}),
          ...(b.trace.strategy !== undefined ? { strategy: b.trace.strategy } : {}),
          ...(nested.length > 0 ? { subAgents: nested } : {}),
        }),
      };
    }),
  );
}

/** Restore persisted children (finished turn rows) into chat sub-agents, recursively. */
export function restoreSubAgents(persisted: readonly PersistedSubAgent[] | undefined): ChatSubAgent[] {
  return collapseSubAgentLineage(
    (persisted ?? []).map((p, i): ChatSubAgent => {
      const t: TurnTrace = p.trace;
      const nested = restoreSubAgents(t.subAgents);
      const continuedFrom = extractContinuedFrom(p);
      return {
        // Older traces may lack `run.key`; the run id + position keeps keys unique.
        key: p.run.key ?? `${p.run.runId}#${i}`,
        name: p.run.name,
        depth: p.run.depth,
        status: p.status,
        ...(continuedFrom ? { continuedFrom } : {}),
        ...endingOf(t.outcome),
        ...(t.strategy !== undefined ? { strategy: t.strategy } : {}),
        startedAt: p.startedAt,
        ...(p.endedAt !== undefined ? { endedAt: p.endedAt } : {}),
        ...(p.tokens !== undefined ? { tokens: p.tokens } : {}),
        ...(p.costUsd !== undefined ? { costUsd: p.costUsd } : {}),
        ...(p.output !== undefined ? { output: p.output } : {}),
        turn: childTurn({
          content: p.output ?? "",
          reasoningSteps: t.reasoningSteps.map((r) => ({
            iteration: r.iteration,
            maxIterations: 0,
            thought: r.thought,
            ...(r.narration ? { narration: r.narration } : {}),
            ...(r.thinking ? { thinking: r.thinking } : {}),
          })),
          toolCalls: t.toolCalls.map((c) => ({ ...c })),
          ...childRunFailed(p.status, t.outcome),
          ...(t.checklist !== undefined ? { checklist: t.checklist } : {}),
          ...(t.strategy !== undefined ? { strategy: t.strategy } : {}),
          ...(nested.length > 0 ? { subAgents: nested } : {}),
        }),
      };
    }),
  );
}

/**
 * The compact card for one sub-agent (ui-core `subAgentCardOf`). Goal status comes
 * from the child's own checklist, else from its group in the parent's checklist.
 * `now` (epoch ms) times a child that still runs.
 */
export function subAgentCard(agent: ChatSubAgent, now: number, parentChecklist?: ChecklistSnapshotWire): SubAgentCard {
  const group = agent.turn.checklist?.root ?? (parentChecklist ? findSubAgentGroup(parentChecklist.root, agent) : undefined);
  const goals = group ? goalSummaryOf(group, { ended: agent.status !== "running" }).status : undefined;
  const steps = agent.turn.reasoningSteps ?? [];
  const narration = [...steps].reverse().find((s) => (s.narration ?? s.thought ?? "").trim() !== "");
  return subAgentCardOf(
    {
      name: agent.name,
      status: agent.status,
      ...(agent.ending !== undefined ? { ending: agent.ending } : {}),
      ...(agent.reason !== undefined ? { reason: agent.reason } : {}),
      startedAt: agent.startedAt,
      ...(agent.endedAt !== undefined ? { endedAt: agent.endedAt } : {}),
      ...(agent.costUsd !== undefined ? { costUsd: agent.costUsd } : {}),
      calls: agent.turn.toolCalls ?? [],
      ...(narration ? { narration: narration.narration ?? narration.thought ?? "" } : {}),
      ...(agent.output !== undefined ? { output: agent.output } : {}),
      ...(goals !== undefined ? { goals } : {}),
      ...(agent.strategy !== undefined ? { strategy: agent.strategy } : {}),
    },
    now,
  );
}
