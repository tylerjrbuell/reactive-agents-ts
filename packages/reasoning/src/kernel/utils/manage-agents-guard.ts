/**
 * Pure guard helpers for the `manage-agents` delegation companion tool.
 *
 * `manage-agents` supervises live asynchronous child runs (`list`, `await`,
 * `steer`, `stop`), so static-read assumptions (cache identical calls forever,
 * key target on `id` without `action`, stop after 2 identical "running" /
 * "queued" observations) prematurely throttle legitimate multi-agent
 * coordination. Living in `kernel/utils/` lets both `act/guard.ts` and
 * `reflect/loop-detector.ts` share one classification without a cross-capability
 * import edge.
 */
import type { ToolCallSpec } from "@reactive-agents/tools";
import type { ReasoningStep } from "../../types/index.js";
import { DELEGATION_COMPANION, isDelegationTool } from "../state/kernel-constants.js";
import { observationForAction } from "../capabilities/sense/step-utils.js";
import { notRunCallIds } from "./observation-helpers.js";

/**
 * Consecutive unchanged status checks on the same `manage-agents` target
 * (`list` or legacy `await` while children remain running) before the
 * repetition guard stops polling. Because the harness auto-joins background
 * sub-agents at 0 LLM tokens when a turn ends, models should not poll.
 */
export const MANAGE_AGENTS_ACTIVE_POLL_LIMIT = 3;

/**
 * Consecutive `steer` calls with distinct messages to the same live child
 * without intervening lifecycle progress before the repetition guard nudges.
 */
export const MANAGE_AGENTS_STEER_LIMIT = 6;

/**
 * Prior terminal observations on the same `manage-agents` target (already-ended
 * child, unknown id, already-collected result, or already-requested stop)
 * before a varied-argument repeat is refused.
 */
export const MANAGE_AGENTS_TERMINAL_REPEAT_LIMIT = 2;

/** Outcome returned by {@link evaluateManageAgentsRepetition} (structurally compatible with `GuardOutcome`). */
export type ManageAgentsGuardDecision =
  | { readonly pass: true }
  | {
      readonly pass: false;
      readonly guard: "repetition_guard";
      readonly observation: string;
      readonly detail: Readonly<Record<string, unknown>>;
    };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Structured child lifecycle state emitted by `manage-agents`. */
export type ManageAgentsChildState = "running" | "completed" | "failed" | "stopped" | "not_found";

const TERMINAL_CHILD_STATES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "stopped",
  "not_found",
]);

function tryParseJson(content: string | undefined): unknown {
  if (typeof content !== "string") return undefined;
  const trimmed = content.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

/** True when `toolName` is the `manage-agents` delegation companion tool. */
export const isManageAgentsTool = (toolName: string): boolean => toolName === DELEGATION_COMPANION;

function normalizeAction(args: Record<string, unknown> | undefined): string | undefined {
  const raw = args?.action;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeId(args: Record<string, unknown> | undefined): string | undefined {
  const raw = args?.id;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Target signature for a `manage-agents` call: combines `action` and `id`
 * (`await:<id>`, `steer:<id>`, `stop:<id>`, or bare `list` / `await`) so
 * distinct lifecycle operations on the same child never collapse into one target.
 */
export function manageAgentsTargetSignature(args: Record<string, unknown> | undefined): string | undefined {
  const action = normalizeAction(args);
  const id = normalizeId(args);
  if (action !== undefined && id !== undefined) return `${action}:${id}`;
  if (action !== undefined) return action;
  return id;
}

/** True when a `steer` observation reports a transient full steering queue. */
export function isTransientSteerObservation(content: string | undefined): boolean {
  return typeof content === "string" && /steering queue is full/i.test(content);
}

/** True when a `manage-agents` observation explicitly reports a dead, missing, or invalid target. */
export function isDeadChildObservation(content: string | undefined): boolean {
  if (typeof content !== "string") return false;
  const parsed = tryParseJson(content);
  if (isRecord(parsed) && typeof parsed.childState === "string") {
    return TERMINAL_CHILD_STATES.has(parsed.childState);
  }
  return (
    /already ended/i.test(content) ||
    /no such (?:background )?sub-agent/i.test(content) ||
    /was not started in the background/i.test(content) ||
    /there are no background sub-agents to await/i.test(content) ||
    /manage-agents (?:steer|stop) needs an id/i.test(content)
  );
}

/**
 * True when a `manage-agents` observation shows at least one child is still
 * actively running (so polling again can observe new live state).
 */
export function isActiveManageAgentsObservation(
  action: string | undefined,
  content: string | undefined,
): boolean {
  if (typeof content !== "string") return false;
  const trimmed = content.trim();
  if (trimmed.length === 0) return false;

  if (action === "steer") {
    return isTransientSteerObservation(trimmed);
  }

  const parsed = tryParseJson(trimmed);
  if (Array.isArray(parsed)) {
    return parsed.some((item) => {
      if (!isRecord(item)) return false;
      if (item.childState === "running" || item.done === false || item.status === "running") return true;
      if (typeof item.activeCount === "number") return item.activeCount > 0;
      return false;
    });
  }
  if (isRecord(parsed)) {
    if (parsed.childState === "running" || parsed.status === "running") return true;
    if (Array.isArray(parsed.running) && parsed.running.length > 0) return true;
    if (typeof parsed.activeCount === "number") return parsed.activeCount > 0;
    return false;
  }

  return (
    /Still running \(\d+\):/.test(trimmed) ||
    /"childState"\s*:\s*"running"/.test(trimmed) ||
    /"status"\s*:\s*"running"/.test(trimmed) ||
    /"done"\s*:\s*false/.test(trimmed) ||
    /"running"\s*:\s*\[\s*\{/.test(trimmed)
  );
}

/**
 * True when a `manage-agents` observation represents a settled/terminal state
 * (all children done, a single child's final result already collected, a stop
 * already requested, or a dead/missing child).
 */
export function isTerminalManageAgentsObservation(
  action: string | undefined,
  content: string | undefined,
): boolean {
  if (typeof content !== "string") return false;
  if (isDeadChildObservation(content)) return true;
  if (isActiveManageAgentsObservation(action, content)) return false;
  if (action === "await" || action === "list" || action === "stop") return true;
  return false;
}

/**
 * Normalize a `manage-agents` status observation so volatile timers (`elapsedMs`,
 * `timedOutAfterMs`) do not mask an unchanged polling loop, while any actual
 * child state transition produces a distinct snapshot.
 */
function normalizeStatusSnapshot(action: string | undefined, content: string | undefined): string {
  if (typeof content !== "string") return "";
  const trimmed = content.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (action === "list" && Array.isArray(parsed)) {
        const compact = parsed.map((item) =>
          isRecord(item) ? { id: item.id, status: item.status, done: item.done } : item,
        );
        return JSON.stringify(compact);
      }
      if (action === "await" && isRecord(parsed)) {
        const { elapsedMs: _e, timedOutAfterMs: _t, next: _n, ...stable } = parsed;
        return JSON.stringify(stable);
      }
    } catch {
      // Fall back to whitespace-collapsed text below.
    }
  }
  return trimmed.replace(/\s+/g, " ");
}

interface ExecutedAction {
  readonly index: number;
  readonly name: string;
  readonly args: Record<string, unknown> | undefined;
  readonly obs: ReasoningStep | undefined;
}

function executedActions(steps: readonly ReasoningStep[]): readonly ExecutedAction[] {
  const notRun = notRunCallIds(steps);
  const out: ExecutedAction[] = [];
  steps.forEach((step, index) => {
    if (step.type !== "action") return;
    const raw = step.metadata?.toolCall as { readonly id?: unknown; readonly name?: unknown; readonly arguments?: unknown } | undefined;
    if (typeof raw?.id === "string" && notRun.has(raw.id)) return;
    if (typeof raw?.name !== "string") return;
    out.push({
      index,
      name: raw.name,
      args: isRecord(raw.arguments) ? raw.arguments : undefined,
      obs: observationForAction(steps, index),
    });
  });
  return out;
}

function isSucceeded(action: ExecutedAction): boolean {
  return action.obs?.metadata?.observationResult?.success !== false;
}

/**
 * True when a successful child-lifecycle mutation ran strictly between
 * `afterIdx` and `beforeIdx`: any spawn tool (`spawn-agent`, `spawn-agents`,
 * `agent-*`), or a `manage-agents` `stop`/`steer` matching `targetId` (or any
 * child when `targetId` is undefined).
 */
function lifecycleChangedBetween(
  actions: readonly ExecutedAction[],
  afterIdx: number,
  beforeIdx: number,
  targetId: string | undefined,
): boolean {
  for (const act of actions) {
    if (act.index <= afterIdx || act.index >= beforeIdx) continue;
    if (!isSucceeded(act)) continue;
    if (isDelegationTool(act.name)) return true;
    if (isManageAgentsTool(act.name)) {
      const actName = normalizeAction(act.args);
      if (actName !== "stop" && actName !== "steer" && actName !== "continue") continue;
      const actId = normalizeId(act.args);
      if (targetId === undefined || actId === targetId) return true;
    }
  }
  return false;
}

/**
 * Whether `duplicateGuard` must bypass cached replay for an identical
 * `manage-agents` call because live child state may have advanced since
 * `priorIndex`.
 */
export function shouldBypassDuplicateReplayForManageAgents(
  tc: ToolCallSpec,
  steps: readonly ReasoningStep[],
  priorIndex: number,
  priorContent: string | undefined,
): boolean {
  const args = isRecord(tc.arguments) ? tc.arguments : undefined;
  const action = normalizeAction(args);
  const id = normalizeId(args);
  const actions = executedActions(steps);

  if (action === "list") {
    return (
      isActiveManageAgentsObservation("list", priorContent) ||
      lifecycleChangedBetween(actions, priorIndex, steps.length, undefined)
    );
  }
  if (action === "await") {
    if (isActiveManageAgentsObservation("await", priorContent)) return true;
    if (id === undefined) {
      return lifecycleChangedBetween(actions, priorIndex, steps.length, undefined);
    }
    return lifecycleChangedBetween(actions, priorIndex, steps.length, id);
  }
  if (action === "steer") {
    return isTransientSteerObservation(priorContent);
  }
  if (action === "continue") {
    return true;
  }
  return false;
}

/**
 * Repetition policy tailored to `manage-agents`.
 *
 * - First call to any `(action, id)` target always runs.
 * - Distinct actions (`list`, `steer`, `await`, `stop`) on the same child never
 *   collide on one target key.
 * - Active polling (`list` / `await` while children are running) is permitted
 *   up to {@link MANAGE_AGENTS_ACTIVE_POLL_LIMIT} consecutive unchanged polls
 *   per target and resets whenever child status changes or a lifecycle action
 *   (`spawn-*`, `steer`, `stop`) intervenes.
 * - Distinct `steer` messages to a live child are permitted up to
 *   {@link MANAGE_AGENTS_STEER_LIMIT}.
 * - Hammering an already-ended, nonexistent, or already-collected target is
 *   refused cleanly after {@link MANAGE_AGENTS_TERMINAL_REPEAT_LIMIT} repeats.
 */
export function evaluateManageAgentsRepetition(
  tc: ToolCallSpec,
  steps: readonly ReasoningStep[],
  priorCallsOfSameTool: number,
): ManageAgentsGuardDecision {
  const args = isRecord(tc.arguments) ? tc.arguments : undefined;
  const action = normalizeAction(args);
  const id = normalizeId(args);
  const target = manageAgentsTargetSignature(args);
  if (target === undefined) return { pass: true };

  const actions = executedActions(steps);
  const sameTarget = actions.filter(
    (act) =>
      isManageAgentsTool(act.name) &&
      isSucceeded(act) &&
      manageAgentsTargetSignature(act.args) === target,
  );
  if (sameTarget.length === 0) return { pass: true };

  const targetCalls = sameTarget.length;

  if (action === "steer") {
    let terminalStreak = 0;
    let liveSteerStreak = 0;
    let prevIdx = -1;
    for (const entry of sameTarget) {
      if (prevIdx >= 0) {
        // Any await/list between steers that observed child progress resets the live steer streak.
        const sawCheckBetween = actions.some(
          (a) =>
            a.index > prevIdx &&
            a.index < entry.index &&
            isSucceeded(a) &&
            isManageAgentsTool(a.name) &&
            (normalizeAction(a.args) === "await" || normalizeAction(a.args) === "list"),
        );
        if (sawCheckBetween) liveSteerStreak = 0;
      }
      prevIdx = entry.index;
      const content = typeof entry.obs?.content === "string" ? entry.obs.content : undefined;
      if (isDeadChildObservation(content)) {
        terminalStreak += 1;
        liveSteerStreak = 0;
      } else {
        terminalStreak = 0;
        liveSteerStreak += 1;
      }
    }

    if (terminalStreak >= MANAGE_AGENTS_TERMINAL_REPEAT_LIMIT) {
      return {
        pass: false,
        guard: "repetition_guard",
        observation:
          `⚠️ You have already called manage-agents ${priorCallsOfSameTool} times. ` +
          `${targetCalls} of them were on ${target}, and the sub-agent is not running or does not exist. ` +
          `Background sub-agents report back automatically when finished; stop repeating this call and use "list" only to inspect state.`,
        detail: { priorCalls: priorCallsOfSameTool, target, targetCalls, terminalStreak, reason: "terminal_target" },
      };
    }

    if (liveSteerStreak >= MANAGE_AGENTS_STEER_LIMIT) {
      return {
        pass: false,
        guard: "repetition_guard",
        observation:
          `⚠️ You have already called manage-agents ${priorCallsOfSameTool} times. ` +
          `${targetCalls} of them were on ${target}. Stop sending additional steering messages to this sub-agent; ` +
          `it reports back automatically when finished, or use "stop" to cancel it.`,
        detail: { priorCalls: priorCallsOfSameTool, target, targetCalls, liveSteerStreak, limit: MANAGE_AGENTS_STEER_LIMIT },
      };
    }

    return { pass: true };
  }

  if (action === "continue") {
    return { pass: true };
  }

  // `list`, `await`, `stop` (and any unknown action fallback): track terminal and unchanged-active streaks.
  let terminalStreak = 0;
  let unchangedActiveStreak = 0;
  let prevSnapshot: string | undefined;
  let prevIdx = -1;

  for (const entry of sameTarget) {
    if (prevIdx >= 0 && lifecycleChangedBetween(actions, prevIdx, entry.index, id)) {
      terminalStreak = 0;
      unchangedActiveStreak = 0;
      prevSnapshot = undefined;
    }
    prevIdx = entry.index;
    const content = typeof entry.obs?.content === "string" ? entry.obs.content : undefined;
    if (isTerminalManageAgentsObservation(action, content)) {
      terminalStreak += 1;
      unchangedActiveStreak = 0;
      prevSnapshot = undefined;
    } else if (isActiveManageAgentsObservation(action, content)) {
      terminalStreak = 0;
      const snap = normalizeStatusSnapshot(action, content);
      if (prevSnapshot === undefined || snap !== prevSnapshot) {
        unchangedActiveStreak = 1;
        prevSnapshot = snap;
      } else {
        unchangedActiveStreak += 1;
      }
    }
  }

  const lastEntry = sameTarget[sameTarget.length - 1]!;
  if (lifecycleChangedBetween(actions, lastEntry.index, steps.length, id)) {
    terminalStreak = 0;
    unchangedActiveStreak = 0;
  }

  if (terminalStreak >= MANAGE_AGENTS_TERMINAL_REPEAT_LIMIT) {
    const nextHint =
      action === "stop"
        ? `Background sub-agents report back automatically when finished; move on to your answer.`
        : `Use final-answer if you already have what you need, or call manage-agents with action "list" to inspect active sub-agents.`;
    return {
      pass: false,
      guard: "repetition_guard",
      observation:
        `⚠️ You have already called manage-agents ${priorCallsOfSameTool} times. ` +
        `${targetCalls} of them were on ${target}, which already reached a terminal state. ` +
        `Stop repeating this call; a manage-agents call on a target it has not used yet still runs. ${nextHint}`,
      detail: { priorCalls: priorCallsOfSameTool, target, targetCalls, terminalStreak, reason: "terminal_target" },
    };
  }

  if (unchangedActiveStreak >= MANAGE_AGENTS_ACTIVE_POLL_LIMIT) {
    const nextHint =
      `Background sub-agents report back automatically when finished — do not poll them. ` +
      `Finish your turn to let the harness auto-join, or use "steer" / "stop" on a stuck sub-agent.`;
    return {
      pass: false,
      guard: "repetition_guard",
      observation:
        `⚠️ You have already called manage-agents ${priorCallsOfSameTool} times. ` +
        `${targetCalls} of them were on ${target}, and the last ${unchangedActiveStreak} checks showed no status change. ` +
        `Stop repeating this poll; a manage-agents call on a different action or child still runs. ${nextHint}`,
      detail: {
        priorCalls: priorCallsOfSameTool,
        target,
        targetCalls,
        unchangedActiveStreak,
        limit: MANAGE_AGENTS_ACTIVE_POLL_LIMIT,
      },
    };
  }

  return { pass: true };
}
