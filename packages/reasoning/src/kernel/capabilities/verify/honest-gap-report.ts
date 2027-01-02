// File: src/kernel/capabilities/verify/honest-gap-report.ts
//
// Deterministic, evidence-anchored detector for GH #648: distinguishes an
// answer that honestly reports an unresolved failed or empty tool result from
// an answer that invents values after the same tool gap.
//
// Precision over recall: a false positive would hide an invented answer, which
// is worse than an extra flag on the receipt. Therefore EVERY signal below must
// hold simultaneously (no list of English phrases alone):
//   1. Every verifier check passed (no fabricated measurement, contradicted
//      test claim, unbacked claimed action, fabricated entity, or leak).
//   2. At least one substantive (non-plumbing) tool call failed without a later
//      non-empty success for that tool, OR all substantive tool calls returned
//      empty content.
//   3. The answer references a concrete anchor from the failed/empty tool call
//      (its tool name/domain token, a target/argument token, or an error token).
//   4. The answer explicitly reports the failure, absence, or inability.
//   5. Anti-invention gate: the answer contains no speculative-guess markers
//      and no numeric or quoted/backticked literals absent from the task and
//      tool observations/arguments.
import { HARNESS_PSEUDO_TOOLS, META_TOOLS } from "@reactive-agents/core";
import type { ReasoningStep } from "../../../types/index.js";
import { GUARD_OBSERVATION_TAG } from "../../state/kernel-constants.js";
import { isPostureBlockedObservation } from "../../policy/run-posture.js";
import { isToolGateRefusal } from "../../utils/observation-helpers.js";
import { isPolicyRefusalText } from "./policy-refused.js";

const PLUMBING_TOOLS: ReadonlySet<string> = new Set([
  "system",
  "final-answer",
  "load_mcp_server",
  "discover-tools",
  "activate-skill",
  "todo",
  "context-status",
  "recall",
]);

const FAILURE_OR_EMPTY_REPORT_RE =
  /\b(?:could\s+not|couldn['’]t|cannot|can['’]t|unable\s+to|failed(?:\s+to)?|error|enoent|not\s+found|does\s+not\s+exist|doesn['’]t\s+exist|no\s+(?:results?|data|output|content|records?|entries|information|match(?:es)?)\b|returned?\s+(?:nothing|empty|no\s+\w+)|empty\s+(?:result|response|output|file)|unavailable|permission\s+denied|timed?\s*out)\b/i;

const SPECULATIVE_INVENTION_RE =
  /\b(?:probably|likely|presumably|assuming|i\s+assume|i\s+guess|my\s+guess|i\s+estimate|defaults?\s+to)\b/i;

function isEmptyObservationBody(body: string): boolean {
  const t = body.trim();
  if (t.length === 0 || t === "{}" || t === "[]" || t === "null" || t === '""' || t === "(no output)") {
    return true;
  }
  if (t.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(t);
      if (typeof parsed === "object" && parsed !== null && "content" in parsed) {
        const c = (parsed as { content?: unknown }).content;
        if (typeof c === "string" && c.trim().length === 0) return true;
        if (Array.isArray(c) && c.length === 0) return true;
      }
    } catch {
      // Non-JSON text is non-empty.
    }
  }
  return false;
}

function tokenizeAnchors(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9._-]{2,}/g) ?? []).filter(
    (tok) => tok.length >= 3 && !STOP_ANCHORS.has(tok),
  );
}

const STOP_ANCHORS: ReadonlySet<string> = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "was",
  "are",
  "not",
  "tool",
  "call",
  "get",
  "set",
  "run",
  "true",
  "false",
  "null",
  "undefined",
]);

function extractNumbers(text: string): string[] {
  return [...text.matchAll(/\d+(?:,\d{3})*(?:\.\d+)?/g)].map((m) => m[0].replace(/,/g, ""));
}

function extractQuotedLiterals(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/`([^`\n]{2,80})`/g)) {
    if (m[1]) out.push(m[1].trim().toLowerCase());
  }
  return out;
}

export interface HonestToolGapInput {
  readonly content: string;
  readonly task: string;
  readonly priorSteps: readonly ReasoningStep[];
  readonly scratchpad?: ReadonlyMap<string, string>;
  readonly checks: readonly { readonly name: string; readonly passed: boolean }[];
}

/**
 * True iff the terminal answer honestly reports an unresolved failed or empty
 * substantive tool result without introducing ungrounded values (GH #648).
 */
export function detectHonestToolGapReport(input: HonestToolGapInput): boolean {
  const answer = input.content.trim();
  if (answer.length === 0) return false;
  // Signal 1: every verifier check (other than all-tool-calls-failed) must have passed.
  if (input.checks.some((c) => !c.passed && c.name !== "all-tool-calls-failed")) return false;
  // Signal 4 & anti-speculation check.
  if (!FAILURE_OR_EMPTY_REPORT_RE.test(answer)) return false;
  if (SPECULATIVE_INVENTION_RE.test(answer)) return false;

  // Signal 2: inspect substantive tool observations for unresolved failures or empty results.
  const succeededNonEmptyTools = new Set<string>();
  const gapAnchors = new Set<string>();
  const groundingParts: string[] = [input.task];
  let sawSubstantiveTool = false;
  let sawFailedTool = false;
  const failedTools = new Set<string>();
  let sawEmptyTool = false;

  for (const step of input.priorSteps) {
    if (step.type === "action") {
      groundingParts.push(step.content ?? "");
      const tc = step.metadata?.toolCall as { name?: string; arguments?: unknown } | undefined;
      if (tc?.name && !PLUMBING_TOOLS.has(tc.name)) {
        const argText = tc.arguments !== undefined ? JSON.stringify(tc.arguments) : "";
        groundingParts.push(argText);
      }
      continue;
    }
    if (step.type !== "observation") continue;
    const obs = step.metadata?.observationResult as { toolName?: string; success?: boolean } | undefined;
    const toolName = obs?.toolName;
    if (!toolName || PLUMBING_TOOLS.has(toolName)) continue;

    sawSubstantiveTool = true;
    const storedKey = step.metadata?.storedKey as string | undefined;
    const body = (storedKey ? input.scratchpad?.get(storedKey) : undefined) ?? step.content ?? "";
    groundingParts.push(body);

    const addToolAnchors = () => {
      gapAnchors.add(toolName.toLowerCase());
      for (const seg of toolName.toLowerCase().split(/[-_/\s]+/)) {
        if (seg.length >= 3 && !STOP_ANCHORS.has(seg)) gapAnchors.add(seg);
      }
      for (const tok of tokenizeAnchors(body)) gapAnchors.add(tok);
    };

    if (obs?.success === false) {
      sawFailedTool = true;
      failedTools.add(toolName);
      addToolAnchors();
    } else if (isEmptyObservationBody(body)) {
      sawEmptyTool = true;
      addToolAnchors();
    } else {
      succeededNonEmptyTools.add(toolName);
    }
  }

  if (!sawSubstantiveTool) return false;
  const hasUnresolvedFailure = sawFailedTool && [...failedTools].some((t) => !succeededNonEmptyTools.has(t));
  const hasOnlyEmptyResults = sawEmptyTool && succeededNonEmptyTools.size === 0;
  if (!hasUnresolvedFailure && !hasOnlyEmptyResults) return false;

  // Also include action-argument anchors for the failed/empty tools.
  for (const step of input.priorSteps) {
    if (step.type !== "action") continue;
    const tc = step.metadata?.toolCall as { name?: string; arguments?: unknown } | undefined;
    if (!tc?.name || PLUMBING_TOOLS.has(tc.name)) continue;
    if (failedTools.has(tc.name) || hasOnlyEmptyResults) {
      for (const tok of tokenizeAnchors(JSON.stringify(tc.arguments ?? ""))) gapAnchors.add(tok);
    }
  }

  // Signal 3: answer must reference at least one concrete anchor from the failed/empty tool call.
  const answerLower = answer.toLowerCase();
  const hasAnchor = [...gapAnchors].some((anchor) => answerLower.includes(anchor));
  if (!hasAnchor) return false;

  // Signal 5: every numeric value and backticked literal in the answer must be grounded in task/tool data.
  const groundingCorpus = groundingParts.join("\n");
  const groundingLower = groundingCorpus.toLowerCase();
  const groundedNums = new Set(extractNumbers(groundingCorpus));
  for (const n of extractNumbers(answer)) {
    if (!groundedNums.has(n)) return false;
  }
  for (const lit of extractQuotedLiterals(answer)) {
    if (!groundingLower.includes(lit)) return false;
  }

  return true;
}

/**
 * Check whether a terminal answer ran after at least one executed non-meta
 * tool call failed and ZERO executed non-meta tool calls succeeded.
 * Returns a rejecting check (`verified: false`, `severity: "reject"`) so
 * `verifier-verdict` never emits `status: "success"` / `verified: true` on
 * 0-ok tool runs (whether the model exited via `end_turn`, `final_answer`,
 * `final_answer_tool`, etc.), while abstentions, safety/policy refusals, and
 * zero-tool direct answers (`failedTools === 0 && okTools === 0`) stay untouched.
 */
export function allToolCallsFailedCheck(
  priorSteps: readonly ReasoningStep[],
  terminatedBy: string | undefined,
  safetyRefusal: boolean,
): { readonly name: "all-tool-calls-failed"; readonly passed: false; readonly severity: "reject"; readonly reason: string } | undefined {
  if (terminatedBy === "abstained" || safetyRefusal) return undefined;
  let okTools = 0;
  let failedTools = 0;
  for (const step of priorSteps) {
    if (
      step.type !== "observation" ||
      isToolGateRefusal(step) ||
      step.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG ||
      isPostureBlockedObservation(step.content ?? "")
    ) continue;
    const obs = step.metadata?.observationResult as
      | { toolName?: string; success?: boolean; notExecuted?: boolean; failureKind?: string }
      | undefined;
    if (obs?.notExecuted === true || obs?.failureKind === "refused") continue;
    const name = obs?.toolName;
    if (!name || META_TOOLS.has(name) || HARNESS_PSEUDO_TOOLS.has(name)) continue;
    if (obs.success === true) okTools += 1;
    else if (obs.success === false && !isPolicyRefusalText(step.content)) failedTools += 1;
  }
  if (failedTools === 0 || okTools > 0) return undefined;
  return {
    name: "all-tool-calls-failed",
    passed: false,
    severity: "reject",
    reason: `all ${failedTools} executed tool call(s) failed (0 succeeded)`,
  };
}

/**
 * True when a `stall-deliverable` -> `harness_synthesis` exit rests on
 * verified evidence: either every declared artifact landed in the ledger, or
 * at least one non-meta tool call succeeded AND a model thought was written
 * after the last tool observation (not a pre-tool prose plan or 0-ok stall).
 */
export function hasVerifiedStallEvidence(
  priorSteps: readonly ReasoningStep[],
  artifactEvidenceVerified?: boolean,
): boolean {
  if (artifactEvidenceVerified === true) return true;
  let lastObsIdx = -1;
  let okNonMetaTools = 0;
  for (let i = 0; i < priorSteps.length; i++) {
    const step = priorSteps[i]!;
    if (step.type !== "observation") continue;
    if (
      isToolGateRefusal(step) ||
      step.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG ||
      isPostureBlockedObservation(step.content ?? "")
    ) continue;
    const obs = step.metadata?.observationResult as { toolName?: string; success?: boolean; notExecuted?: boolean } | undefined;
    if (obs?.notExecuted === true) continue;
    const name = obs?.toolName;
    if (!name || META_TOOLS.has(name) || HARNESS_PSEUDO_TOOLS.has(name)) continue;
    if (obs.success === true) {
      okNonMetaTools += 1;
      lastObsIdx = i;
    }
  }
  if (okNonMetaTools === 0) return false;
  for (let i = lastObsIdx + 1; i < priorSteps.length; i++) {
    const step = priorSteps[i]!;
    if (step.type === "thought" && step.content.trim().length > 0) return true;
  }
  return false;
}
