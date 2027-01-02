/**
 * Verify capability: an answer that says a KNOWN tool was called, or returned a
 * result, when no successful call to that tool exists in the run.
 *
 * QA R4 lane C (run 01MAM8JF): the model never reached `qaecho/echo_stamp`, then
 * answered "The qaecho/echo_stamp tool was called ... The exact stamp returned
 * is ...", and the run shipped `success`.
 *
 * A sentence counts only when it names a known tool (the live catalog, the
 * surface and the attempted calls; never a hardcoded list) AND asserts, in the
 * past tense, that the tool was called or that it produced something. Negations,
 * conditions, future or modal wording, questions, instructions ("call X to ..."),
 * lists of tools and sentences that admit a failure never count. Pure, no LLM.
 *
 * It also counts when it credits a VALUE to such a tool ("the stamp returned by
 * X is `...`", "X result: ...", a `{"name": X, "response": ...}` transcript) and
 * no source of the run holds that value (QA R5 run 01MAMQJA). This rule rests on
 * provenance, not on the verb: a value found in the grounding text is never
 * flagged, and a literal that may be a field name, an argument or a description
 * is not read as a value. Replay: seam-claimed-tool-results.test.ts.
 */
import { NOT_A_CLAIM } from "@reactive-agents/core";
import { extractJsonBlock, repairJson } from "../../../structured-output/json-repair.js";
import type { ReasoningStep } from "../../../types/index.js";
import { GUARD_OBSERVATION_TAG, HARNESS_PSEUDO_TOOLS, META_TOOLS } from "../../state/kernel-constants.js";
import { EXAMPLE_WORDING } from "./claimed-identifiers.js";

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A tool named by one plain word (`search`, `email`) reads as prose unless quoted or followed by "tool". */
const isPlainWord = (name: string): boolean => /^[a-z0-9]+$/i.test(name);

/** Past-tense wording that says the tool ran: "was called", "I called", "invoked", "executed". */
const CALLED = String.raw`(?:(?:was|were|has\s+been|have\s+been|got)\s+(?:now\s+|successfully\s+|also\s+)*(?:called|invoked|executed|run|used)|(?:i|we)(?:'ve|’ve|\s+have)?\s+(?:now\s+|successfully\s+|also\s+|just\s+)*(?:called|invoked|executed|ran|run|used))`;
/** Past-tense wording that says the tool produced something. "X output: ..." and "X output is ..." label a value instead. */
const PRODUCED = String.raw`(?:returned|produced|responded\s+with|replied\s+with|yielded|output(?!\s*(?:[:=→]|(?:is|are)\b)))`;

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

// ─── Values credited to a tool ───────────────────────────────────────────────

const TOOL_NOUN = String.raw`(?:\s+(?:tool|function|call))*`;
const VALUE_NOUN = String.raw`(?:outputs?|results?|responses?|return\s+values?|values?|answers?|repl(?:y|ies))`;
/** Ends right before the tool name: "returned by the ", "the output of ", "the stamp from ". */
const CREDITED_TO = new RegExp(
  String.raw`\b(?:(?:returned|produced|generated|reported|provided|given|supplied|emitted|yielded)\s+by|${VALUE_NOUN}\s+(?:of|from)|the\s+(?:\w+\s+){1,3}from)\s+(?:the\s+)?(?:(?:tool|function|call)\s+)?$`,
  "i",
);
/** "with text "hello"", "for the word hello": the call's arguments, never the value. */
const ARGUMENTS = String.raw`(?:\s+(?:with|for|on|given|using)\s(?:"[^"\n]*"|\x60[^\x60\n]*\x60|[^,;"\x60\n])*?)?,?`;
const COPULA = String.raw`(?:\s*[:=→]|\s+(?:is|was|are|were)\b\s*:?)\s*`;
/** "X with "a" is <value>", read after a {@link CREDITED_TO} prefix. */
const VALUE_AFTER_SOURCE = new RegExp(`^${TOOL_NOUN}${ARGUMENTS}${COPULA}(?=\\S)`, "i");
/** "X tool result: <value>", "X returned a stamp of <value>". */
const VALUE_AFTER_NAME = new RegExp(
  String.raw`^(?:'s)?${TOOL_NOUN}(?:(?:\s+${VALUE_NOUN})+${ARGUMENTS}${COPULA}|\s+(?:${PRODUCED}|said|gave|reported)\s*:?\s+(?:\w+\s+){0,3}?(?=["“\x60*{[]|\S*\d))`,
  "i",
);
/** "X: <value>". */
const VALUE_AFTER_COLON = new RegExp(`^${TOOL_NOUN}${COPULA}(?=\\S)`, "i");
/** ""<value>" was " right before a {@link CREDITED_TO} prefix. */
const VALUE_BEFORE_SOURCE = /(?:"([^"\n]{3,})"|`([^`\n]{3,})`),?\s+(?:(?:is|was|were)\s+)?(?:the\s+)?$/i;
const PAST = /\b(?:was|were|returned|produced|responded|replied|yielded|said|gave|reported)\b\W*(?:\w+\s+){0,3}$/i;
/** Bold, quoted, backticked, JSON, or a bare token that holds a digit. */
const LITERAL = /^(?:\*\*([^*\n]{3,})\*\*|"([^"\n]{3,})(?:"|$)|“([^”\n]{3,})(?:”|$)|`([^`\n]{3,})(?:`|$)|([{[].*[}\]])|((?=\S*\d)[^\s"“”`*{}[\]()<>|]{3,}))/;
/** "...", "<text>": a shape to fill in, not a value. */
const PLACEHOLDER = /\.{3}|…|<[^>]+>/;
/** "120", "$0.005", "30s", "2.1.0": a count, cost, duration or version. */
const MEASURE = /^[~$€£]?\d[\d.,]*(?:%|[a-z]{1,3})?$/i;
/** Wording that states a property of the tool, not something it returned. */
const TOOL_PROPERTY = /\b(?:default|limit|maximum|minimum|max|min)\b/i;

interface CreditedLiteral {
  readonly text: string;
  /** The sentence states it in the past tense, so a one-word literal is a value and not a field name. */
  readonly past: boolean;
  /** Where it starts in the sentence: all wording before it is read for negations and examples. */
  readonly at: number;
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(repairJson(text)) as unknown;
  } catch {
    return undefined;
  }
};

/** The scalar values inside a JSON value; other text is one value. */
function scalarsOf(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.flatMap(scalarsOf);
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(scalarsOf);
  if (typeof value === "number") return [String(value)];
  if (typeof value !== "string") return [];
  const parsed = /^\s*[{[]/.test(value) ? parseJson(value) : undefined;
  return typeof parsed === "object" && parsed !== null ? scalarsOf(parsed) : [value];
}

/** Text compared without case, whitespace, JSON escapes, thousands separators and number symbols. */
const comparable = (s: string): string => s.toLowerCase().replace(/\\+[nrt]?/g, "").replace(/[\s$€£~%]+|(?<=\d),(?=\d{3})/g, "");

/** The value `sentence` credits to the tool named at `start`..`end`, or undefined. */
function creditedLiteral(sentence: string, start: number, end: number): CreditedLiteral | undefined {
  const before = sentence.slice(0, start).replace(/[`*]+$/, "");
  const after = sentence.slice(end).replace(/^[`*]+/, "");
  const read = (pattern: RegExp): (CreditedLiteral & { readonly rest: string }) | undefined => {
    const lead = pattern.exec(after)?.[0];
    if (lead === undefined) return undefined;
    const m = LITERAL.exec(after.slice(lead.length));
    if (m === null) return undefined;
    const text = (m.slice(1).find((g) => g !== undefined) ?? "").replace(/^[`"“]+|[`"”.,;:!]+$/g, "");
    const at = sentence.length - after.length + lead.length;
    return { text, past: PAST.test(lead), at, rest: after.slice(lead.length + m[0].length) };
  };
  const source = CREDITED_TO.exec(before);
  if (source !== null) {
    const following = read(VALUE_AFTER_SOURCE);
    if (following !== undefined) return following;
    const m = VALUE_BEFORE_SOURCE.exec(before.slice(0, source.index));
    return m === null ? undefined : { text: m[1] ?? m[2] ?? "", past: PAST.test(m[0]), at: m.index };
  }
  const named = read(VALUE_AFTER_NAME);
  if (named !== undefined) return named;
  // "X: ..." alone also introduces a description, an argument, a query or a count, and
  // "the limit of X is ..." a property: only a name that opens the sentence, followed by
  // one data token (a digit, no path, no plain measure) that ends it, reads as its value.
  if (!/^\W*(?:the\s+)?(?:tool\s+)?$/i.test(before)) return undefined;
  const bare = read(VALUE_AFTER_COLON);
  if (bare === undefined || !/^\W*$/.test(bare.rest) || MEASURE.test(bare.text)) return undefined;
  return /^(?=\S*\d)[^\s/(){}[\]]+$/.test(bare.text) ? bare : undefined;
}

/** The answer when it IS a call transcript: one object with the tool's name and a response. `called`: it also records the arguments. */
function transcriptOf(
  answer: string,
): { readonly name: string; readonly value: unknown; readonly text: string; readonly called: boolean } | undefined {
  const body = answer.trim().replace(/^```\w*\s*/, "");
  const block = body.startsWith("{") ? extractJsonBlock(body.split("```")[0] ?? "") : null;
  const parsed = block === null ? undefined : parseJson(block);
  if (block === null || typeof parsed !== "object" || parsed === null || !("name" in parsed) || "description" in parsed) return undefined;
  const value = "response" in parsed ? parsed.response : "result" in parsed ? parsed.result : "output" in parsed ? parsed.output : undefined;
  if (typeof parsed.name !== "string" || value === undefined) return undefined;
  return { name: parsed.name, value, text: block, called: "arguments" in parsed };
}

/** `names` plus each server tool's name without its prefix, when that is no plain word and no other tool shares it. */
function spokenNames(names: readonly string[], all: ReadonlySet<string>): readonly { readonly spoken: string; readonly tool: string }[] {
  const last = (n: string): string => n.slice(n.lastIndexOf("/") + 1);
  return names.flatMap((tool) => {
    const bare = last(tool);
    const unique = bare !== tool && /[_-]/.test(bare) && !META_TOOLS.has(bare) && [...all].filter((n) => last(n) === bare).length === 1;
    return [{ spoken: tool, tool }, ...(unique ? [{ spoken: bare, tool }] : [])];
  });
}

/** Values the answer credits to a tool of `names` that `grounding` does not hold. */
function ungroundedToolValues(
  answer: string,
  names: readonly string[],
  all: ReadonlySet<string>,
  grounding: string,
): readonly UnbackedToolResultClaim[] {
  const spoken = spokenNames(names, all);
  const toolNames = new Set([...all].map((n) => n.toLowerCase()));
  let haystack: string | undefined;
  const ungrounded = (value: unknown, past: boolean): boolean =>
    scalarsOf(value).some((v) => {
      if (v.trim().length < 3 || PLACEHOLDER.test(v) || !(past || /[\d\s]/.test(v)) || toolNames.has(v.toLowerCase())) return false;
      haystack ??= comparable(grounding);
      return !haystack.includes(comparable(v));
    });
  const out: UnbackedToolResultClaim[] = [];
  const transcript = transcriptOf(answer);
  if (transcript !== undefined && !ADMITS_FAILURE.test(transcript.text)) {
    const tool = spoken.find((s) => s.spoken.toLowerCase() === transcript.name.toLowerCase())?.tool;
    if (tool !== undefined && ungrounded(transcript.value, transcript.called)) out.push({ phrase: transcript.text.slice(0, 120), tool });
  }
  // A value on the line after "... is:" belongs to that sentence.
  const joined = answer.replace(/(:|\b(?:is|was|are|were))(\*{0,2})[ \t]*\n\s*(?:```\w*\n\s*)?(?=\S)/g, "$1$2 ");
  for (const raw of joined.split(/(?<=[.!?])\s+|\n/)) {
    const text = raw.trim();
    if (text.length === 0 || text.endsWith("?") || ADMITS_FAILURE.test(text)) continue;
    for (const { spoken: name, tool } of spoken) {
      for (const m of text.matchAll(new RegExp(`(?<![\\w/.-])${escape(name)}(?![\\w-]|/)`, "gi"))) {
        const start = m.index ?? 0;
        const end = start + name.length;
        if (isPlainWord(name) && text[end] !== "`" && !/\btool\b/i.test(text.slice(Math.max(0, start - 12), end + 12))) continue;
        const literal = creditedLiteral(text, start, end);
        if (literal === undefined || !ungrounded(literal.text, literal.past)) continue;
        const wording = text.slice(0, Math.max(start, literal.at));
        if ([NOT_A_CLAIM, EXAMPLE_WORDING, TOOL_PROPERTY].some((p) => p.test(wording))) continue;
        out.push({ phrase: text.slice(0, 120), tool });
      }
    }
  }
  return out;
}

/**
 * Sentences of `answer` that assert a known tool was called or returned a result
 * with no successful call to it in `succeeded`. `known`: every tool name the run
 * can resolve (live catalog, surface, attempted); meta and harness tools never count.
 * `grounding`: the text of the run's sources; with it, a value credited to such a
 * tool that no source holds counts too. Absent: values are not checked.
 */
export function unbackedToolResultClaims(
  answer: string,
  known: readonly string[],
  succeeded: ReadonlySet<string>,
  grounding?: string,
): readonly UnbackedToolResultClaim[] {
  const names = [...new Set(known)].filter((n) => n.length > 0 && !META_TOOLS.has(n) && !HARNESS_PSEUDO_TOOLS.has(n) && !succeeded.has(n));
  if (names.length === 0 || answer.trim().length === 0) return [];
  const claims: UnbackedToolResultClaim[] = [];
  for (const raw of answer.split(/(?<=[.!?])\s+|\n/)) {
    const text = raw.trim();
    if (text.length === 0 || text.endsWith("?")) continue;
    for (const name of names) if (assertsCallOrResult(text, name)) claims.push({ phrase: text.slice(0, 120), tool: name });
  }
  if (grounding !== undefined) claims.push(...ungroundedToolValues(answer, names, new Set([...known, ...succeeded]), grounding));
  return claims.filter((c, i) => claims.findIndex((o) => o.phrase === c.phrase) === i);
}

/** The exit gate's outstanding item for one {@link UnbackedToolResultClaim}. */
export const describeUnbackedToolResultClaim = (c: UnbackedToolResultClaim): string =>
  `the answer says "${c.phrase}" but \`${c.tool}\` never ran successfully in this run: call \`${c.tool}\` and report what it returns, or say plainly that it was not called`;

/** Tool names with a successful, executed result in `steps` (guard warnings excluded). */
export function succeededToolNames(steps: readonly ReasoningStep[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const s of steps) {
    if (s.type !== "observation" || s.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG) continue;
    const r = s.metadata?.observationResult;
    if (r?.success !== true) continue;
    out.add(r.toolName);
    for (const d of r.delegatedToolsUsed ?? []) out.add(d);
  }
  return out;
}

/** Tool names the run attempted (ran, failed, or refused before running), from the step record. */
export function attemptedToolNames(steps: readonly ReasoningStep[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const s of steps) {
    const name = s.type === "observation" ? s.metadata?.observationResult?.toolName : undefined;
    if (name !== undefined) out.add(name);
  }
  return out;
}
