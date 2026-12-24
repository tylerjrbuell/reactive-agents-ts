/**
 * Verify capability: an answer that says a KNOWN tool was called, or returned a
 * result, when no successful call to that tool exists in the run.
 *
 * QA R4 lane C (run 01MAM8JF): the model never reached `qaecho/echo_stamp`, then
 * answered "The qaecho/echo_stamp tool was called ... The exact stamp returned
 * is ...", and the run shipped `success`. The action-verb claims in
 * claimed-actions.ts ("I've filed a report") do not see it: the verb is "called"
 * or "returned", and the tool is named, not implied.
 *
 * A sentence counts only when it names a known tool (the live catalog, the
 * surface and the attempted calls; never a hardcoded list) AND asserts, in the
 * past tense, that the tool was called or that it produced something. Negations,
 * conditions, future or modal wording, questions, instructions ("call X to ..."),
 * lists of tools and sentences that admit a failure never count. Pure, no LLM.
 */
import { NOT_A_CLAIM } from "@reactive-agents/core";
import { HARNESS_PSEUDO_TOOLS, META_TOOLS } from "../../state/kernel-constants.js";

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A tool named by one plain word (`search`, `email`) reads as prose unless quoted or followed by "tool". */
const isPlainWord = (name: string): boolean => /^[a-z0-9]+$/i.test(name);

/** Past-tense wording that says the tool ran: "was called", "I called", "invoked", "executed". */
const CALLED = String.raw`(?:(?:was|were|has\s+been|have\s+been|got)\s+(?:now\s+|successfully\s+|also\s+)*(?:called|invoked|executed|run|used)|(?:i|we)(?:'ve|’ve|\s+have)?\s+(?:now\s+|successfully\s+|also\s+|just\s+)*(?:called|invoked|executed|ran|run|used))`;
/** Past-tense wording that says the tool produced something. */
const PRODUCED = String.raw`(?:returned|produced|responded\s+with|replied\s+with|yielded|output)`;

/** A sentence that says the call failed or never happened: an honest report, not a claim of a result. */
const ADMITS_FAILURE =
  /\b(?:fail(?:ed|s|ure)?|error(?:s|ed)?|unavailable|unable|refus(?:ed|al)|den(?:y|ied)|rejected|timed?\s*out|unreachable|not\s+found|no\s+such|did\s+not\s+work)\b/i;

/** One tool-result claim no successful call backs. */
export interface UnbackedToolResultClaim {
  /** The sentence as written (clipped). */
  readonly phrase: string;
  /** The known tool the sentence names. */
  readonly tool: string;
}

/** Index of `name` in `sentence` as a standalone tool mention, or -1. */
function mentionAt(sentence: string, name: string): number {
  const re = new RegExp(`(?<![\\w/.-])\`?${escape(name)}\`?(?![\\w-]|/)`, "i");
  const m = re.exec(sentence);
  if (m === null) return -1;
  if (!isPlainWord(name)) return m.index;
  const around = sentence.slice(Math.max(0, m.index - 12), m.index + m[0].length + 12);
  return m[0].includes("`") || /\btool\b/i.test(around) ? m.index : -1;
}

/** True when `sentence` names `name` and asserts, past tense, that it was called or produced something. */
function assertsCallOrResult(sentence: string, name: string): boolean {
  const at = mentionAt(sentence, name);
  if (at < 0) return false;
  const before = sentence.slice(0, at);
  const after = sentence.slice(at);
  if (NOT_A_CLAIM.test(before) || ADMITS_FAILURE.test(sentence)) return false;
  // "the tool was called ...": the assertion follows the name; "I called the X tool": it precedes it.
  const calledAfter = new RegExp(`^\`?${escape(name)}\`?(?:\\s+(?:tool|function))?\\s+(?:\\w+\\s+){0,2}?${CALLED}\\b`, "i");
  const producedAfter = new RegExp(`^\`?${escape(name)}\`?(?:\\s+(?:tool|function))?\\s+(?:\\w+\\s+){0,1}?${PRODUCED}\\b`, "i");
  const calledBefore = new RegExp(`\\b(?:i|we)(?:'ve|’ve|\\s+have)?\\s+(?:now\\s+|successfully\\s+|also\\s+|just\\s+)*(?:called|invoked|executed|ran|run|used)\\s+(?:the\\s+)?$`, "i");
  return calledAfter.test(after) || producedAfter.test(after) || calledBefore.test(before);
}

/**
 * Sentences of `answer` that assert a known tool was called or returned a result
 * with no successful call to it in `succeeded`. `known`: every tool name the run
 * can resolve (live catalog, surface, attempted); meta and harness tools never count.
 */
export function unbackedToolResultClaims(
  answer: string,
  known: readonly string[],
  succeeded: ReadonlySet<string>,
): readonly UnbackedToolResultClaim[] {
  const names = [...new Set(known)].filter((n) => n.length > 0 && !META_TOOLS.has(n) && !HARNESS_PSEUDO_TOOLS.has(n) && !succeeded.has(n));
  if (names.length === 0 || answer.trim().length === 0) return [];
  const out: UnbackedToolResultClaim[] = [];
  for (const raw of answer.split(/(?<=[.!?])\s+|\n/)) {
    const text = raw.trim();
    if (text.length === 0 || text.endsWith("?")) continue;
    for (const name of names) {
      if (!assertsCallOrResult(text, name)) continue;
      const phrase = text.slice(0, 120);
      if (!out.some((c) => c.phrase === phrase)) out.push({ phrase, tool: name });
    }
  }
  return out;
}
