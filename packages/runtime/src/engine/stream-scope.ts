/**
 * Stream scope resolver: the ONE place that decides whether a bus event belongs
 * to the streaming run (root), one of its descendants (sub-agents), or a foreign
 * run on the same shared bus. Backed by core `makeRunTree`.
 *
 * Root events are offered exactly as projected; descendant events go through the
 * SAME projection and are wrapped once as `SubAgentActivity`; foreign events are
 * dropped.
 *
 * A descendant's `StreamCompleted` is its last chunk: a child run can still
 * publish afterwards (its background memory flush reports lifecycle phases on
 * the shared bus), at any time up to and past the root's final answer.
 */
import { Effect } from "effect";
import type { RunNode, RunTree } from "@reactive-agents/core";
import type { AgentStreamEvent, SubAgentRunInfo } from "../stream-types.js";
import type { AgentOutcome } from "../builder/agent-result.js";

/** Per-stream routing state: the run tree, whether descendant activity is forwarded (full density only), and which descendants already ended. */
export interface StreamScope {
  readonly tree: RunTree;
  readonly wrapDescendants: boolean;
  /** Task ids of descendants whose `StreamCompleted` was routed. */
  readonly endedRuns: Set<string>;
}

export type Projected = AgentStreamEvent | readonly AgentStreamEvent[] | undefined;

const toRunInfo = (node: RunNode): SubAgentRunInfo => ({
  key: node.taskId,
  runId: node.runId,
  ...(node.parentRunId !== undefined ? { parentRunId: node.parentRunId } : {}),
  depth: node.depth,
  name: node.name,
});

export const wrapSubAgent = (node: RunNode, event: AgentStreamEvent): AgentStreamEvent => ({
  _tag: "SubAgentActivity",
  run: toRunInfo(node),
  event,
});

/**
 * Route one bus event by scope. `project` is the existing per-event projection
 * (it never sees foreign events); `offer` enqueues a chunk.
 */
export function routeScoped<E extends { readonly taskId?: unknown }>(
  scope: StreamScope,
  event: E,
  project: (event: E) => Projected,
  offer: (chunk: AgentStreamEvent) => Effect.Effect<void>,
): Effect.Effect<void> {
  const resolved = scope.tree.scopeOf(String(event.taskId ?? ""));
  if (resolved.kind === "foreign") return Effect.void;
  if (resolved.kind === "descendant" && (!scope.wrapDescendants || scope.endedRuns.has(resolved.node.taskId))) {
    return Effect.void;
  }
  const out = project(event);
  if (out === undefined) return Effect.void;
  const chunks: readonly AgentStreamEvent[] = Array.isArray(out) ? out : [out as AgentStreamEvent];
  if (resolved.kind === "root") return Effect.forEach(chunks, offer, { discard: true });
  if (chunks.some((c) => c._tag === "StreamCompleted")) scope.endedRuns.add(resolved.node.taskId);
  return Effect.forEach(chunks.map((c) => wrapSubAgent(resolved.node, c)), offer, { discard: true });
}

interface LifecycleEvent {
  readonly taskId?: unknown;
  readonly timestamp?: unknown;
  readonly success?: unknown;
  readonly output?: unknown;
  readonly runOutcome?: unknown;
  readonly error?: unknown;
  readonly totalTokens?: unknown;
  readonly totalCostUsd?: unknown;
  readonly durationMs?: unknown;
  readonly totalIterations?: unknown;
}

export const projectChildStarted = (e: LifecycleEvent): AgentStreamEvent => ({
  _tag: "PhaseStarted",
  phase: "sub-agent",
  timestamp: typeof e.timestamp === "number" ? e.timestamp : Date.now(),
});

const RUN_OUTCOMES: readonly AgentOutcome[] = ["success", "partial", "failed", "abstained"];
const isRunOutcome = (v: unknown): v is AgentOutcome => RUN_OUTCOMES.some((o) => o === v);

/**
 * A child's `AgentCompleted` becomes a `StreamCompleted` with output, success,
 * outcome, failure cause, tokens, cost. The child's deliverables stay on its
 * `AgentCompleted.deliverables` (a child chunk has no receipt to carry them).
 */
export const projectChildCompleted = (e: LifecycleEvent): AgentStreamEvent => ({
  _tag: "StreamCompleted",
  output: typeof e.output === "string" ? e.output : "",
  success: e.success !== false,
  ...(isRunOutcome(e.runOutcome) ? { outcome: e.runOutcome } : {}),
  ...(e.success === false && typeof e.error === "string" && e.error.length > 0 ? { error: e.error } : {}),
  metadata: {
    duration: typeof e.durationMs === "number" ? e.durationMs : 0,
    cost: typeof e.totalCostUsd === "number" ? e.totalCostUsd : 0,
    tokensUsed: typeof e.totalTokens === "number" ? e.totalTokens : 0,
    stepsCount: typeof e.totalIterations === "number" ? e.totalIterations : 0,
  },
});
