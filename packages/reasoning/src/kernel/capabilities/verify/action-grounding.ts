/**
 * Verify capability: action grounding. Did a run whose task asks for a change
 * actually make one? (Coding-agent spike 2026-11-30, gap N1:
 * wiki/Research/Harness-Reports/2026-11-30-coding-agent-spike.md.)
 *
 * 25 of 28 failed spike runs reported `success`. The kernel had the evidence to
 * reject them: the ledger held zero successful mutating calls (the model wrote
 * instructions, invented a file, or said "I cannot modify the file"), or only
 * failed ones followed by "successfully added to src/strings.ts".
 *
 * One rule, computed from data (no LLM):
 *
 *   no-action      the current turn asks for a change (an imperative mutation
 *                  verb: "fix it", "rename X to Y", "add f() to src/a.ts") and
 *                  the run has ZERO successful action calls.
 *   action-failed  the answer claims a completed change ("I've fixed",
 *                  "was successfully added"), the run attempted action calls,
 *                  and none succeeded: the ledger contradicts the claim.
 *
 * An ACTION call is a successful, executed tool result that is not a harness
 * meta/pseudo tool and not a known read-only tool. Unknown and custom tools
 * count as actions (lenient: they can only make a run look grounded), and so
 * does `shell-execute`, whose effect the ledger cannot see.
 *
 * Precision notes (the ablation measures them; the gate is opt-in):
 * - Weak verbs that also describe answer text ("write", "add", "create") count
 *   only when their sentence names a file path; strong verbs ("fix", "rename",
 *   "change") count on their own.
 * - The verb must open a clause ("Fix ...", "..., and fix it", "please fix",
 *   "can you fix"), so "do not change the tests" and "how do I fix" never count.
 *
 * Readers: the terminal mint (`sense/action-grounding-gate.ts`, behind the
 * `actionGrounding` harness switch). Pure, deterministic.
 */
import type { ReasoningStep } from "../../../types/index.js";
import { executedToolResults, type RunLedger } from "../../ledger/run-ledger.js";
import { GUARD_OBSERVATION_TAG, HARNESS_PSEUDO_TOOLS, META_TOOLS } from "../../state/kernel-constants.js";
import { NOT_A_CLAIM, sentenceAt } from "./claimed-actions.js";

/** Tools that only read: their success is never evidence a change landed. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "file-read",
  "list-directory",
  "grep",
  "web-search",
  "http-get",
]);

/** Mutation verbs that do not describe answer text: they count on their own. */
const STRONG_VERBS = "fix|edit|modify|rename|refactor|patch|update|change|replace|delete|remove|apply|commit|install|upgrade|migrate";
/** Mutation verbs that also describe answer text: they count only next to a file path. */
const WEAK_VERBS = "add|write|create|implement|insert|append|save";

/** A clause opener before an imperative verb: sentence start, ", and", "then", "please", "can you". */
const OPENER = String.raw`(?:^|[.;:!?\n]\s*|,\s*(?:and\s+|then\s+)?|\b(?:and|then|please|also|now)\s+|\b(?:can|could|would|will)\s+you\s+(?:please\s+)?)`;
const IMPERATIVE = new RegExp(`${OPENER}(${STRONG_VERBS}|${WEAK_VERBS})\\b`, "gi");
const WEAK = new RegExp(`^(?:${WEAK_VERBS})$`, "i");

/** A file path in a sentence: a slash path or a name with a common source/doc extension. */
const FILE_PATH =
  /(?:[\w.-]+\/[\w./-]+)|\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|php|c|h|cpp|hpp|cs|swift|kt|md|json|ya?ml|toml|txt|csv|html|css|sh|sql)\b/i;

/**
 * The imperative mutation cue in `task` (the current turn's text), or
 * undefined when the turn asks for no change. Returns the matched verb phrase.
 */
export function requestedChange(task: string): string | undefined {
  for (const m of task.matchAll(IMPERATIVE)) {
    const verb = m[1] ?? "";
    const idx = (m.index ?? 0) + m[0].length - verb.length;
    // The request runs to the end of its sentence; a period inside a path
    // ("./out/report.md") is not a sentence end.
    const end = task.slice(idx).search(/[.!?](?:\s|$)|\n/);
    const request = task.slice(idx, end === -1 ? undefined : idx + end);
    if (WEAK.test(verb) && !FILE_PATH.test(request)) continue;
    return request.trim().slice(0, 120);
  }
  return undefined;
}

/** Completed-change forms an answer can claim. */
const DONE_VERBS =
  "fixed|edited|modified|renamed|refactored|patched|updated|changed|replaced|deleted|removed|applied|added|written|wrote|created|implemented|inserted|appended|saved";
const ACTIVE_DONE = new RegExp(
  `\\b(?:i|we)(?:'ve|’ve|\\s+have)?\\s+(?:(?:also|now|just|already|successfully)\\s+)*(?:${DONE_VERBS})\\b`,
  "gi",
);
const PASSIVE_DONE = new RegExp(
  `\\b(?:has|have|was|were|is|are)\\s+(?:now\\s+)?(?:been\\s+)?(?:successfully\\s+)?(?:${DONE_VERBS})\\b`,
  "gi",
);

/** The first completed-change claim in `answer` (negated / conditional sentences skipped). */
export function claimedChange(answer: string): string | undefined {
  for (const pattern of [ACTIVE_DONE, PASSIVE_DONE]) {
    for (const m of answer.matchAll(pattern)) {
      const { sentence, before } = sentenceAt(answer, m.index ?? 0);
      if (NOT_A_CLAIM.test(before)) continue;
      return sentence.trim().slice(0, 120);
    }
  }
  return undefined;
}

/** True when `toolName` names real work that can change the world. */
const isActionTool = (toolName: string | undefined): boolean =>
  typeof toolName === "string" &&
  toolName.length > 0 &&
  !META_TOOLS.has(toolName) &&
  !HARNESS_PSEUDO_TOOLS.has(toolName) &&
  !READ_ONLY_TOOLS.has(toolName);

/** Action calls in the run: how many succeeded and how many were attempted without success. */
export interface ActionTally {
  readonly succeeded: number;
  readonly failed: number;
}

/**
 * Tally the run's action calls. The run ledger is the authority (run-scoped,
 * sees delegated results); a ledger with no tool results falls back to the
 * steps. A refused call (it never ran) counts as attempted, not succeeded.
 */
export function tallyActionCalls(steps: readonly ReasoningStep[], ledger?: RunLedger): ActionTally {
  let succeeded = 0;
  let failed = 0;
  const results = executedToolResults(ledger);
  if (results.length > 0) {
    for (const r of results) {
      if (!isActionTool(r.toolName)) continue;
      if (r.success === true && r.refused !== true) succeeded++;
      else failed++;
    }
    return { succeeded, failed };
  }
  for (const s of steps) {
    if (s.type !== "observation" || s.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG) continue;
    const r = s.metadata?.observationResult;
    if (r === undefined || !isActionTool(r.toolName)) continue;
    if (r.success === true) succeeded++;
    else failed++;
  }
  return { succeeded, failed };
}

/** The action-grounding verdict for one run. */
export type ActionGroundingVerdict =
  | { readonly grounded: true; readonly tally: ActionTally }
  | {
      readonly grounded: false;
      readonly code: "no-action" | "action-failed";
      /** One sentence naming what the ledger shows, for `result.error` and the trace. */
      readonly reason: string;
      readonly tally: ActionTally;
    };

/**
 * Judge a run's final answer against its action ledger (see the file header).
 * `task` is the current turn's text, `answer` the run's final output.
 */
export function judgeActionGrounding(args: {
  readonly task: string;
  readonly answer: string;
  readonly steps: readonly ReasoningStep[];
  readonly ledger?: RunLedger;
}): ActionGroundingVerdict {
  const tally = tallyActionCalls(args.steps, args.ledger);
  if (tally.succeeded > 0) return { grounded: true, tally };
  const asked = requestedChange(args.task);
  if (asked !== undefined) {
    const attempts = tally.failed > 0 ? `${tally.failed} action call(s) were attempted and none succeeded` : "no action tool call was made";
    return {
      grounded: false,
      code: tally.failed > 0 ? "action-failed" : "no-action",
      reason: `The task asks for a change ("${asked}") but ${attempts}, so the change was not made.`,
      tally,
    };
  }
  const claim = tally.failed > 0 ? claimedChange(args.answer) : undefined;
  if (claim !== undefined) {
    return {
      grounded: false,
      code: "action-failed",
      reason: `The answer says "${claim}" but every action call in the run failed (${tally.failed}), so the claim is contradicted by the tool results.`,
      tally,
    };
  }
  return { grounded: true, tally };
}

/** The outcome of a builder-declared verify command (e.g. `bun test`). */
export interface VerifyCommandResult {
  /** `false` when the command could not run (tool missing, refused, no approval). */
  readonly ran: boolean;
  /** Process exit code when it ran. */
  readonly exitCode?: number;
  /** Bounded tail of the command's output (stdout, then stderr) or the refusal. */
  readonly detail: string;
}

/**
 * The failure sentence a verify command result adds to the gate, or undefined
 * when it passed. A command that could not run is NOT a failure (a wiring gap
 * is not evidence about the work); the gate records it as a warning.
 */
export function verifyCommandFailure(command: string, result: VerifyCommandResult): string | undefined {
  if (!result.ran || result.exitCode === 0) return undefined;
  const tail = result.detail.trim().slice(-400);
  return `The declared verify command \`${command}\` failed after the run's changes (exit ${result.exitCode ?? "unknown"})${tail.length > 0 ? `: ${tail}` : "."}`;
}
