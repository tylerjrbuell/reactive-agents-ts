/**
 * The sub-agent tree under one run, as rows for the run view: name, status, depth, task and how the
 * child ended. Read-only and built from data Cortex already ingests (`AgentStarted` /
 * `AgentCompleted` carry `parentRunId`, `rootRunId`, `depth`); the delegation forest comes from
 * `buildRunHierarchy`, so the hierarchy rule stays in one place. Pure.
 */
import type { StatusView } from "@reactive-agents/ui-core";
import { beaconStatusOf } from "./beacon-board.js";
import { runLinkOf } from "./run-continuation.js";
import type { HierarchyNode, RunHierarchy } from "./run-hierarchy.js";

/** One sub-agent of the viewed run. */
export interface RunChildRow {
  readonly runId: string;
  readonly name: string;
  /** 1 for a direct child, 2 for its child, and so on (relative to the viewed run). */
  readonly depth: number;
  readonly status: StatusView;
  /** The task the child was given, whitespace collapsed and clipped; absent when not ingested. */
  readonly task?: string;
  /** How the child ended (`partial`, `abstained`, ...) when the run ending says more than the status. */
  readonly result?: string;
  /** Run view of the child. */
  readonly href: string;
}

const TASK_CLIP = 120;

const clip = (text: string): string => {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > TASK_CLIP ? `${t.slice(0, TASK_CLIP - 1)}…` : t;
};

const findNode = (roots: readonly HierarchyNode[], runId: string): HierarchyNode | undefined => {
  for (const r of roots) {
    if (r.agent.runId === runId) return r;
    const hit = findNode(r.children, runId);
    if (hit) return hit;
  }
  return undefined;
};

/** Every descendant of `runId` in tree order (a child, then its own children), empty for a leaf or an unknown run. */
export function runChildrenOf(hierarchy: RunHierarchy, runId: string): readonly RunChildRow[] {
  const node = findNode(hierarchy.roots, runId);
  if (!node) return [];
  const rows: RunChildRow[] = [];
  const walk = (n: HierarchyNode, depth: number): void => {
    for (const c of n.children) {
      const a = c.agent;
      rows.push({
        runId: a.runId,
        name: a.displayName ?? a.savedAgentName ?? a.name,
        depth,
        status: beaconStatusOf(a, false),
        ...(a.task ? { task: clip(a.task) } : {}),
        ...(a.runEnding && a.runEnding !== "completed" ? { result: a.runEnding } : {}),
        href: runLinkOf(a.runId).href,
      });
      walk(c, depth + 1);
    }
  };
  walk(node, 1);
  return rows;
}
