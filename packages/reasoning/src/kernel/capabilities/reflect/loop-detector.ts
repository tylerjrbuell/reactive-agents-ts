/**
 * Loop Detector — pure synchronous loop pattern detection and early-exit helpers.
 *
 * Checks the current step history for deterministic loop patterns:
 *   (a) Repeated tool calls — exact (tool, canonicalArgs) zero-yield repeats
 *   (b) Repeated thoughts — identical thought content N times without interleaved actions
 *   (c) Consecutive thoughts — trailing thoughts with no interleaved action (IC-1)
 *   (e) Evidence staleness — N consecutive iterations with assess() evidenceDelta == 0
 */
import { guardEvidence, type GuardEvidence } from "../../utils/guard-evidence.js";
import { GUARD_OBSERVATION_TAG } from "../../state/kernel-constants.js";
import {
  actionToolName,
  changesTrackedState,
  classifyActionStep,
  type ObservationLike,
  type ProgressVerdict,
} from "../../../kernel/assessment/progress-arbiter.js";
import type { ReasoningStep } from "../../../types/index.js";
import { unresolvedThoughtSet } from "./unresolved-steps.js";
import { stepsSinceLoopResume } from "./loop-resume-epoch.js";
export { lastDeliverableThought, lastDeliverableText } from "./unresolved-steps.js";

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonicalizeValue((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

/**
 * Normalize action content for comparison — parses JSON and re-serializes with
 * recursively sorted keys so that `{"a":1,"b":2}` and `{"b":2,"a":1}` (at any
 * nesting depth) are treated as equal without stripping nested argument keys.
 * Falls back to trimmed string comparison on parse failure.
 */
export function normalizeActionContent(content: string): string {
  try {
    return JSON.stringify(canonicalizeValue(JSON.parse(content)));
  } catch {
    return content.trim();
  }
}

interface ToolCallMeta {
  readonly id?: string;
  readonly name?: string;
}
interface ObservationResultMeta {
  readonly success?: boolean;
}

/** Optional loop-detector inputs for evidence-staleness and posture exemptions. */
export interface LoopDetectorOptions {
  /** Consecutive iterations ending here whose `assess()` produced `evidenceDelta == 0` while work remained. */
  readonly evidenceStaleIterations?: number;
  /** Threshold for (e); defaults to 3. */
  readonly evidenceStaleThreshold?: number;
  /** Run posture. Under `"plan"`, repeated `todo` calls are idempotent plan recording, not a stall. */
  readonly posture?: "plan" | "execute";
}

function planRecordedRepeat(opts: LoopDetectorOptions | undefined, toolName: string | undefined): boolean {
  return opts?.posture === "plan" && toolName === "todo";
}

const DEFAULT_EVIDENCE_STALE_THRESHOLD = 3;

/** The stable loop-pattern id carried into strategy handoff and trace provenance. */
export interface LoopPatternId {
  readonly id: "a" | "b" | "c" | "d" | "e";
  readonly name: string;
}

/** A detected loop: model-actionable message + pattern id + optional diagnostic evidence. */
export interface LoopDetection {
  readonly message: string;
  readonly devHint?: string;
  readonly pattern: LoopPatternId;
  readonly evidence?: GuardEvidence;
  readonly tool?: string;
}

const PATTERN_A: LoopPatternId = { id: "a", name: "repeated-tool-call" };
const PATTERN_B: LoopPatternId = { id: "b", name: "repeated-thought" };
const PATTERN_C: LoopPatternId = { id: "c", name: "consecutive-thoughts" };
const PATTERN_E: LoopPatternId = { id: "e", name: "evidence-staleness" };

/**
 * The observation that answered each ACTION step (joined by toolCallId), with
 * state-delta tracking (`changesTrackedState`).
 */
export function answeredActions(
  steps: readonly ReasoningStep[],
): ReadonlyMap<ReasoningStep, ObservationLike | undefined> {
  const obsByCallId = new Map<string, ObservationLike>();
  for (const s of steps) {
    if (s.type !== "observation") continue;
    const id = s.metadata?.toolCallId;
    if (typeof id !== "string" || id.length === 0) continue;
    const result = s.metadata?.observationResult as ObservationResultMeta | undefined;
    obsByCallId.set(id, {
      success: result?.success,
      content: s.content,
      harnessAuthored: s.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG,
    });
  }
  const previousByTool = new Map<string, string>();
  const out = new Map<ReasoningStep, ObservationLike | undefined>();
  for (const a of steps) {
    if (a.type !== "action") continue;
    const id = (a.metadata?.toolCall as ToolCallMeta | undefined)?.id;
    const obs = typeof id === "string" ? obsByCallId.get(id) : undefined;
    const name = actionToolName(a);
    if (obs === undefined || name === undefined) {
      out.set(a, obs);
      continue;
    }
    const stateChanged = changesTrackedState(name, obs.success ?? false, obs.content, previousByTool.get(name));
    if (obs.success === true && obs.content !== undefined) previousByTool.set(name, obs.content);
    out.set(a, { ...obs, stateChanged });
  }
  return out;
}

/** Progress verdict per answered action step, state-delta aware. */
export function classifyActions(steps: readonly ReasoningStep[]): ReadonlyMap<ReasoningStep, ProgressVerdict> {
  const out = new Map<ReasoningStep, ProgressVerdict>();
  for (const [a, obs] of answeredActions(steps)) {
    if (obs !== undefined) out.set(a, classifyActionStep(a, obs));
  }
  return out;
}

/**
 * Detect deterministic loop patterns in the current step history.
 *
 * Distinct commands / distinct arguments never trip this detector: only exact
 * `(tool, canonicalArgs)` zero-yield repeats, repeated identical thoughts,
 * consecutive thought streaks (IC-1: only ACTION steps reset), or sustained
 * `evidenceDelta == 0` staleness.
 */
export function detectLoopPattern(
  allSteps: readonly ReasoningStep[],
  maxSameTool: number,
  maxRepeatedThought: number,
  maxConsecutiveThoughts: number,
  opts?: LoopDetectorOptions,
): LoopDetection | null {
  const steps = stepsSinceLoopResume(allSteps);
  const answered = answeredActions(steps);

  // (a) Exact (tool, canonicalArgs) zero-yield repeat N times in a row.
  const allActions = steps.filter((s) => s.type === "action");
  if (allActions.length >= maxSameTool) {
    const recentActions = allActions.slice(-maxSameTool);
    const firstNorm = normalizeActionContent(recentActions[0]!.content);
    const allSame = recentActions.every((s) => normalizeActionContent(s.content) === firstNorm);
    const observed = recentActions.map((a) => answered.get(a));
    const resultsVary =
      observed.every((o) => o !== undefined && o.success === true && o.harnessAuthored !== true) &&
      new Set(observed.map((o) => (o!.content ?? "").trim())).size > 1;
    const repeatedTool = actionToolName(recentActions[0]!);
    if (allSame && !resultsVary && !planRecordedRepeat(opts, repeatedTool)) {
      const metaRepeat = classifyActionStep(recentActions[0]!, answered.get(recentActions[0]!)).reason === "meta-tool";
      return {
        ...(repeatedTool !== undefined ? { tool: repeatedTool } : {}),
        pattern: PATTERN_A,
        evidence: guardEvidence("sameToolCallRun", maxSameTool, maxSameTool),
        message:
          `Loop detected: same tool call repeated ${maxSameTool} times` +
          (metaRepeat ? ` (a meta-tool call is not progress)` : ""),
      };
    }
  }

  // (b) Repeated identical thoughts without interleaved actions.
  const shaped = unresolvedThoughtSet(steps);
  const allThoughts = steps.filter((s) => s.type === "thought" && !shaped.has(s));
  if (allThoughts.length >= maxRepeatedThought) {
    const recentThoughts = allThoughts.slice(-maxRepeatedThought);
    const lastThought = recentThoughts[recentThoughts.length - 1]!.content;
    if (recentThoughts.every((s) => s.content === lastThought)) {
      const firstThoughtIdx = steps.indexOf(recentThoughts[0]!);
      const hasInterleavedAction = steps.some((s, idx) => s.type === "action" && idx >= firstThoughtIdx);
      if (!hasInterleavedAction) {
        return {
          pattern: PATTERN_B,
          evidence: guardEvidence("repeatedThoughts", maxRepeatedThought, maxRepeatedThought),
          message:
            `Loop detected: the same thought was repeated ${maxRepeatedThought} times without progress. ` +
            `Take a concrete step now: call a tool, or give your best answer with what you already have.`,
          devHint:
            `Fix: (1) Add a persona instruction like "Think step-by-step then call tools immediately", ` +
            `(2) Use .withReasoning({ defaultStrategy: 'plan-execute-reflect' }) for multi-step tasks, ` +
            `(3) Check that tool descriptions are clear and unambiguous.`,
        };
      }
    }
  }

  // (c) Consecutive thoughts without any action (IC-1: only ACTION steps reset; observations do not).
  let consecutiveThoughts = 0;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i]!.type === "thought") {
      if (!shaped.has(steps[i]!)) consecutiveThoughts++;
    } else if (steps[i]!.type === "action") {
      break;
    }
  }
  if (consecutiveThoughts >= maxConsecutiveThoughts) {
    return {
      pattern: PATTERN_C,
      evidence: guardEvidence("consecutiveThoughts", consecutiveThoughts, maxConsecutiveThoughts),
      message:
        `Loop detected: ${consecutiveThoughts} consecutive thinking steps with no tool calls. ` +
        `Call the tool the task needs now, or give your best answer with what you already have.`,
      devHint:
        `Fix: (1) Verify the model supports function calling for your provider, ` +
        `(2) Simplify the task description — the model may not know which tool to use, ` +
        `(3) For local models, try .withContextProfile({ tier: 'local' }) for stronger tool guidance.`,
    };
  }

  // (e) Sustained evidence staleness (evidenceDelta == 0) after at least one tool attempt.
  if (opts?.evidenceStaleIterations !== undefined) {
    const threshold = opts.evidenceStaleThreshold ?? DEFAULT_EVIDENCE_STALE_THRESHOLD;
    const attemptedToolCall = steps.some((s) => s.type === "action" && actionToolName(s) !== undefined);
    if (attemptedToolCall && opts.evidenceStaleIterations >= threshold) {
      return {
        pattern: PATTERN_E,
        evidence: guardEvidence("evidenceStaleIterations", opts.evidenceStaleIterations, threshold),
        message:
          `Loop detected: ${opts.evidenceStaleIterations} consecutive iterations produced no new task evidence ` +
          `(evidenceDelta 0) while work remained — the model is not progressing regardless of tool variety. ` +
          `Deliver your best answer with what you have, or change the approach substantially.`,
      };
    }
  }

  return null;
}

/**
 * Message-only wrapper over {@link detectLoopPattern} for existing callers.
 * Returns a descriptive error message if a loop is detected, or null if none.
 */
export function detectLoop(
  steps: readonly ReasoningStep[],
  maxSameTool: number,
  maxRepeatedThought: number,
  maxConsecutiveThoughts: number,
  opts?: LoopDetectorOptions,
): string | null {
  return detectLoopPattern(steps, maxSameTool, maxRepeatedThought, maxConsecutiveThoughts, opts)?.message ?? null;
}
