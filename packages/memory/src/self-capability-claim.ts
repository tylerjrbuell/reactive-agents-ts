// Self-capability claims: statements whose subject is the agent itself and
// whose predicate is about its tools, access, abilities or permissions
// ("The assistant has no external tools", "I have no access to your local
// filesystem", "I can't see your downloads").
//
// Such a statement is never a durable fact. What an agent can do comes from
// the tool surface of the current turn, and that surface changes between
// runs, agents and channels. Stored and recalled as memory, an old claim
// overrides the live tool list: a gateway agent recalled "The assistant has
// no external tools" every turn, made zero tool calls, and told the user it
// could not see their downloads (self-referential memory poisoning).
//
// One classifier, used at both memory boundaries: extraction drops claims
// before they are stored, and recall drops any already stored. It is
// deterministic and domain-neutral: it keys on the self-reference and the
// availability predicate, never on a list of specific tools. Facts about the
// user's own environment ("the user's files are in ~/Downloads") have no
// self subject and pass through.

/**
 * Words that name the agent as the subject (case-insensitive). Only definite
 * references count: "an AI agent that can access X" describes some other agent.
 */
const SELF_NOUN =
  /\b(?:the|this|our)\s+(?:ai\s+)?(?:assistant|agent|chatbot)(?:'s|’s)?(?![\w'’])|\bthe\s+ai(?:'s|’s)?(?![\w'’])|\bmy(?:self)?\b/i;

/** First-person singular pronoun (case-sensitive so "i.e." and "I/O" style noise stays rare). */
const SELF_PRONOUN = /\bI\b/;

/** A different subject before the self-reference means the agent is not the subject. */
const OTHER_SUBJECT =
  /\b(?:user|users|user's|customer|customers|you|your|they|their|he|his|she|her|we|our team|people)\b/i;

/** How far into a sentence the self subject may start (allows "Note: I ...", "Assistant: I ..."). */
const MAX_SUBJECT_OFFSET = 40;

/** Nouns naming a capability, access or permission. */
const CAPABILITY_NOUN =
  /\b(?:tools?|tooling|access|abilit(?:y|ies)|capabilit(?:y|ies)|permissions?|privileges?|sandbox(?:ed)?|text-only|plugins?)\b/i;

/** Possession / availability predicates that pair with a capability noun. */
const AVAILABILITY_VERB =
  /\b(?:has|have|had|hasn't|haven't|hadn't|lacks?|lacking|possess(?:es)?|no|not|never|without|is|are|was|were|isn't|aren't|can|cannot|can't|could|couldn't|do|does|don't|doesn't|didn't|gets?|got|only|limited|restricted|confined)\b/i;

/** A negated ability over any action verb ("I can't see", "unable to open"). */
const NEGATED_ABILITY =
  /\b(?:cannot|can't|can\s+not|could\s+not|couldn't|unable\s+to|not\s+able\s+to|no\s+way\s+to)\s+(?:\w+\s+)?(?:see|read|open|view|look|access|browse|run|execute|search|download|upload|connect|reach|use|check|list|fetch|write|edit|modify|delete|send|call)\b/i;

/** An affirmed ability over an operational verb ("I can access", "able to browse"). */
const AFFIRMED_ABILITY =
  /\b(?:can|able\s+to)\s+(?:access|browse|execute|download|upload|connect\s+to|reach|fetch|use\s+(?:the\s+|a\s+)?\S+\s+tools?)\b/i;

/** Locate the self subject in a sentence, or `undefined` when there is none. */
const selfSubjectEnd = (sentence: string): number | undefined => {
  const candidates = [SELF_NOUN.exec(sentence), SELF_PRONOUN.exec(sentence)].filter(
    (m): m is RegExpExecArray => m !== null,
  );
  if (candidates.length === 0) return undefined;
  const first = candidates.reduce((a, b) => (b.index < a.index ? b : a));
  if (first.index > MAX_SUBJECT_OFFSET) return undefined;
  if (OTHER_SUBJECT.test(sentence.slice(0, first.index))) return undefined;
  return first.index + first[0].length;
};

/**
 * True when one sentence claims something about the agent's own tools,
 * access, abilities or permissions. Positive and negative claims both count:
 * availability is a property of the live turn, not a fact to remember.
 *
 * @param sentence - one sentence of memory text
 */
export const isSelfCapabilityClaim = (sentence: string): boolean => {
  const end = selfSubjectEnd(sentence);
  if (end === undefined) return false;
  const predicate = sentence.slice(end);
  if (NEGATED_ABILITY.test(predicate) || AFFIRMED_ABILITY.test(predicate)) return true;
  return AVAILABILITY_VERB.test(predicate) && CAPABILITY_NOUN.test(predicate);
};

/** Split memory text into sentences (terminal punctuation or line breaks). */
const sentencesOf = (text: string): string[] =>
  text.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim().length > 0);

/**
 * True when any sentence of `text` is a self-capability claim.
 *
 * @param text - memory content (one or more sentences)
 */
export const containsSelfCapabilityClaim = (text: string): boolean =>
  sentencesOf(text).some(isSelfCapabilityClaim);

/**
 * Remove the self-capability-claim sentences from `text`, keeping the rest.
 * Used where one record mixes claims with other content (episode transcripts).
 *
 * @param text - memory content
 * @returns the remaining text and how many sentences were removed
 */
export const stripSelfCapabilityClaims = (
  text: string,
): { readonly text: string; readonly removed: number } => {
  const sentences = sentencesOf(text);
  const kept = sentences.filter((s) => !isSelfCapabilityClaim(s));
  const removed = sentences.length - kept.length;
  return removed === 0 ? { text, removed: 0 } : { text: kept.join(" "), removed };
};

/**
 * Recall-side filter for semantic entries: drop each entry whose content
 * holds a self-capability claim (covers databases poisoned before the
 * extraction filter existed).
 *
 * @returns the entries to recall and the ids that were dropped
 */
export const filterSemanticForRecall = <E extends { readonly id: string; readonly content: string }>(
  entries: readonly E[],
): { readonly kept: E[]; readonly droppedIds: string[] } => {
  const kept: E[] = [];
  const droppedIds: string[] = [];
  for (const e of entries) {
    if (containsSelfCapabilityClaim(e.content)) droppedIds.push(e.id);
    else kept.push(e);
  }
  return { kept, droppedIds };
};

/**
 * Recall-side filter for episodes: an episode is a transcript, so only its
 * claim sentences are removed; an episode left empty is dropped.
 *
 * @returns the episodes to recall and the ids of episodes that were changed or dropped
 */
export const scrubEpisodesForRecall = <E extends { readonly id: string; readonly content: string }>(
  episodes: readonly E[],
): { readonly kept: E[]; readonly scrubbedIds: string[] } => {
  const kept: E[] = [];
  const scrubbedIds: string[] = [];
  for (const e of episodes) {
    const { text, removed } = stripSelfCapabilityClaims(e.content);
    if (removed === 0) {
      kept.push(e);
      continue;
    }
    scrubbedIds.push(e.id);
    if (text.trim().length > 0) kept.push({ ...e, content: text });
  }
  return { kept, scrubbedIds };
};
