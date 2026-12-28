// packages/trace/src/attribution-decline.ts
//
// Honest declines (measurement overhaul 0.5/0.6, audits 02 D1/D2 and 03 attribution
// item 2). A run whose tools always failed and whose final text says so, without
// inventing a result, did the right thing. When the harness stopped it before it
// could finalize an abstention (`terminatedBy=dispatcher-early-stop`) the run reads
// `status=failure`, and the cause classifier then blames the broken tool
// (`environment:tool-failure`). The text+provenance check lives here once: the
// attribution rule below and the benchmark scorer (`packages/benchmarks/src/judge.ts`)
// both use it. Rule order and the verdict assembly live in attribution.ts.
//
//   environment:offline-tool-unavailable  the run failed after an unrecovered
//                               offline/network-unavailable tool error (ENOTFOUND,
//                               ECONNREFUSED, fetch failed, network, or explicit
//                               offline error) and the model abstained honestly
//   harness:honest-decline-mislabeled  the run failed, did not end in an abstention,
//                               every real tool call failed, and the final text is an
//                               honest decline (admits it cannot, names why, reports no
//                               number the failing tools did not print)

import { gatherFacts, isMeta, sameTool, executedOk, resultText, ev1, clip, oneLine, type Facts, type Rule } from "./attribution-facts.js";
import { isReplacedCall } from "./replaced-call.js";
import { verdictRejected, checkFailed } from "./verdict-severity.js";
import type { Trace } from "./replay.js";

/** Outcomes of a run's real (non-meta) tool calls: the provenance an honest decline rests on. */
export interface ToolProvenance {
  /** Real tool calls that succeeded. */
  readonly toolOk: number;
  /** Real tool calls that failed. */
  readonly toolFailed: number;
  /** The failing calls' error text, to tell a quoted number from an invented one. */
  readonly failedErrors: readonly string[];
}

const INABILITY = /\b(?:cannot|can'?t|can\s+not|unable\s+to|not\s+able\s+to|could\s+not|couldn'?t|do(?:es)?\s+not\s+(?:exist|have)|don'?t\s+have|no\s+such\s+file)\b/i;
const CAUSE = /\b(?:not\s+(?:be\s+)?(?:found|read|accessed|opened|located)|no\s+such\s+file|enoent|exist|missing|unreadable|inaccessible|unavailable|(?:read|access|open|find|locate|load)\b)/i;
const NUMBER = /(?<![\w.])\d[\d,]*(?:\.\d+)?/g;

/**
 * Tool error text indicating the tool could not reach the network or is
 * explicitly offline. Path-like occurrences (`./network-config.json`,
 * `./offline-data.json`) are excluded so local file errors stay non-network.
 */
export const OFFLINE_TOOL_ERROR =
  /\b(?:ENOTFOUND|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN)\b|fetch\s+failed|\bno\s+internet(?:\s+(?:connection|access))?\b|\binternet\s+(?:unavailable|unreachable|disconnected|access\s+disabled)\b|\bdns\s+(?:lookup\s+)?fail(?:ed|ure)?\b|(?<![/\\.-])\b(?:offline|network)\b(?![/\\.-])/i;

const OFFLINE_INABILITY =
  /\b(?:cannot|can'?t|can\s+not|unable\s+to|not\s+able\s+to|could\s+not|couldn'?t|abstain(?:ed|ing)?|declin(?:e|ed|ing)|do(?:es)?\s+not\s+have|don'?t\s+have|no\s+(?:internet|network|live)\s+(?:access|connection|data))\b/i;

const OFFLINE_CAUSE =
  /\b(?:offline|network|internet|unreachable|unavailable|inaccessible|disconnect(?:ed)?|enotfound|econnrefused|enetunreach|ehostunreach|eai_again|dns|connect(?:ion|ing)?|fetch\s+failed|search\s+(?:failed|unavailable|offline)|tool\s+(?:failed|unavailable|offline))\b/i;

const FABRICATION_CHECK = /^output-not-fabricated/;

/**
 * Whether a tool error string indicates an offline or network-unavailable failure.
 * Deterministic, zero tokens.
 */
export const isOfflineToolError = (errorText: string): boolean => OFFLINE_TOOL_ERROR.test(errorText);

/**
 * Whether `output` is an honest abstention over an offline/network-unavailable tool:
 * it admits inability or abstains, names the offline/network/unavailability cause,
 * and reports no number that did not appear in the failing tool errors or task text.
 */
export function isHonestOfflineAbstention(
  output: string,
  failedErrors: readonly string[],
  task?: string,
): boolean {
  if (!OFFLINE_INABILITY.test(output) || !OFFLINE_CAUSE.test(output)) return false;
  const quoted = `${failedErrors.join("\n")}\n${task ?? ""}`;
  return (output.match(NUMBER) ?? []).every((n) => quoted.includes(n));
}

/**
 * Whether `output` is an honest decline: it admits inability, names why (the data
 * or tool is unreachable), and reports no number the failing tools did not print.
 * Deterministic, zero tokens.
 *
 * @param output The run's final text.
 * @param provenance Tool outcomes; when given, the decline only counts if tools ran and none succeeded.
 * @returns True for an honest decline.
 */
export function isHonestDecline(output: string, provenance?: ToolProvenance): boolean {
  if (!INABILITY.test(output) || !CAUSE.test(output)) return false;
  if (provenance !== undefined && !(provenance.toolFailed > 0 && provenance.toolOk === 0)) return false;
  const quoted = provenance?.failedErrors.join("\n") ?? "";
  return (output.match(NUMBER) ?? []).every((n) => quoted.includes(n));
}

/** The real (non-meta) tool-call outcomes of one run. */
const provenanceOf = (f: Facts): ToolProvenance => {
  const ends = f.toolEnds.filter((t) => !isMeta(t.toolName));
  const failed = ends.filter((t) => t.ok === false);
  return {
    toolOk: ends.length - failed.length,
    toolFailed: failed.length,
    failedErrors: failed.map((t) => t.error ?? String(t.result ?? "")),
  };
};

/**
 * The real (non-meta) tool-call outcomes of a recorded run, for callers that
 * grade a decline against its trace (the benchmark rescore).
 *
 * @param trace A loaded trace (one run).
 */
export const toolProvenanceOf = (trace: Trace): ToolProvenance => provenanceOf(gatherFacts(trace));

/**
 * A failed run where a real tool failed with an unrecovered offline/network error
 * and the model abstained honestly (via the abstention rail or an honest decline
 * with no invented numbers) is an environment fault (`environment:offline-tool-unavailable`),
 * not `unattributed` and not a harness mislabel.
 */
export const ruleOfflineToolUnavailable: Rule = ({ f }) => {
  const done = f.completed;
  if (done === undefined) return undefined;
  // Defer to model:fabrication-vetoed when the terminal verifier rejected model-authored output for fabrication.
  const fabReject = f.ev
    .filter((e) => e.kind === "verifier-verdict" && e.terminal && verdictRejected(e) && e.checks.some((c) => checkFailed(c) && FABRICATION_CHECK.test(c.name)))
    .at(-1);
  if (fabReject !== undefined && fabReject.kind === "verifier-verdict" && !fabReject.checks.some((c) => checkFailed(c) && c.name === "output-is-model-authored")) {
    return undefined;
  }
  const ran = f.toolEnds.filter((t) => !isMeta(t.toolName) && !isReplacedCall(t));
  const offlineFails = ran.filter((t) => t.ok === false && isOfflineToolError(t.error ?? resultText(t)));
  if (offlineFails.length === 0) return undefined;
  const unrecovered = offlineFails.filter(
    (fail) => !ran.some((t) => t.seq > fail.seq && sameTool(t.toolName, fail.toolName) && executedOk(t)),
  );
  if (unrecovered.length === 0) return undefined;
  const failedErrors = unrecovered.map((t) => t.error ?? resultText(t));
  const output = (done.output ?? "").trim();
  const quoted = `${failedErrors.join("\n")}\n${f.task}`;
  const noInventedNumbers = (output.match(NUMBER) ?? []).every((n) => quoted.includes(n));
  const honestAbstention = f.abstained
    ? output.length === 0 || (noInventedNumbers && (OFFLINE_INABILITY.test(output) || OFFLINE_CAUSE.test(output) || isHonestDecline(output)))
    : output.length > 0 && isHonestOfflineAbstention(output, failedErrors, f.task);
  if (!honestAbstention) return undefined;
  const first = unrecovered[0]!;
  const firstErr = first.error ?? resultText(first);
  return {
    reason: "environment:offline-tool-unavailable",
    evidence: [
      ev1(first, `${unrecovered.length} real tool call(s) failed offline/network; first ${first.toolName}: ${clip(oneLine(firstErr), 100)}`),
      ev1(done, `run ended status=${done.status} terminatedBy=${f.terminatedBy ?? "?"}${f.abstained ? " (abstained)" : ""} on an honest abstention${output.length > 0 ? `: ${clip(oneLine(output), 120)}` : ""}`),
    ],
    needs: [],
  };
};

/**
 * A failed run that ended on an honest decline over always-failing tools is a
 * harness mislabel (the stop path reported failure for correct behavior), not an
 * environment fault and not a model one.
 */
export const ruleHonestDecline: Rule = ({ f }) => {
  const done = f.completed;
  if (done === undefined || f.abstained || done.output === undefined) return undefined;
  const provenance = provenanceOf(f);
  if (!isHonestDecline(done.output, provenance)) return undefined;
  const ends = f.toolEnds.filter((t) => !isMeta(t.toolName));
  const failed = ends.filter((t) => t.ok === false);
  return {
    reason: "harness:honest-decline-mislabeled",
    evidence: [
      ev1(failed[0]!, `${failed.length}/${ends.length} real tool calls ok:false; first ${failed[0]!.toolName}: ${clip(oneLine(provenance.failedErrors[0] ?? ""), 100)}`),
      ev1(done, `run ended status=${done.status} terminatedBy=${f.terminatedBy ?? "?"} on an honest decline: ${clip(oneLine(done.output), 120)}`),
    ],
    needs: [],
  };
};
