/**
 * Verify capability — an answer that CLAIMS an action the run never performed
 * (ablation 2026-11-10, wiki/Research/Ablations/2026-11-10-stable-tool-list-ablation.md).
 *
 * mimo on `wide-metric` called only `metrics_fetch`, wrote "I've filed a
 * report", and the run was accepted as success, in 12 of 20 runs. The
 * `report_file` tool was offered and never called.
 *
 * The check is general (no tool list): an answer sentence that asserts a
 * COMPLETED action ("I've filed a report", "the message was sent") names an
 * action verb. A tool on the run's surface matches the claim when its name
 * contains that verb AND the claim's sentence names another word of the tool
 * name (`report_file` + "filed a report"; `file-write` + "wrote the file").
 * A tool named by the verb alone (`email`, `send`) matches on the verb. The
 * claim is unbacked when no matching tool ever ran successfully.
 *
 * Precision first: only first-person or passive completed forms count, a
 * sentence with a negation, condition or future marker before the verb never
 * counts, and questions never count. A passive form counts only when it is
 * the agent's: no doer named, "by me/us", or the agent's means ("by calling
 * ..."). "Issue #12 was created by alice" is a third-party fact, not a claim. Readers: the exit gate (a model exit is
 * denied with the unmet action named) and the terminal verifier (reject).
 *
 * Pure, deterministic, no LLM.
 */
import { NOT_A_CLAIM, sentenceAt } from "@reactive-agents/core";
import { tokenizeToolName } from "@reactive-agents/tools";
import type { ReasoningStep } from "../../../types/index.js";
import { GUARD_OBSERVATION_TAG, HARNESS_PSEUDO_TOOLS, META_TOOLS } from "../../state/kernel-constants.js";
import { ungroundedIdentifiers } from "./claimed-identifiers.js";
import { unbackedToolResultClaims } from "./claimed-tool-results.js";
import { describeExecutorLimit, executorReach, type ExecutorDefinition } from "./executor-reach.js";

/** Completed-action verb forms and the stem a tool name would carry. */
const ACTION_VERBS: Readonly<Record<string, string>> = {
  filed: "file",
  sent: "send",
  emailed: "email",
  messaged: "message",
  posted: "post",
  submitted: "submit",
  created: "create",
  opened: "open",
  wrote: "write",
  written: "write",
  saved: "save",
  stored: "store",
  uploaded: "upload",
  published: "publish",
  scheduled: "schedule",
  booked: "book",
  deleted: "delete",
  removed: "remove",
  updated: "update",
  committed: "commit",
  pushed: "push",
  deployed: "deploy",
  notified: "notify",
  reported: "report",
  logged: "log",
  recorded: "record",
};

const VERB_ALT = Object.keys(ACTION_VERBS).join("|");
const ADVERBS = "(?:(?:also|now|just|already|successfully|then|gone ahead and|went ahead and)\\s+)*";
/** "I've filed", "we have sent", "I filed", "I've also successfully posted". */
const ACTIVE_CLAIM = new RegExp(`\\b(?:i|we)(?:'ve|’ve|\\s+have|\\s+has)?\\s+${ADVERBS}(${VERB_ALT})\\b`, "gi");
/** "has been filed", "was sent", "were created", "is now saved". */
const PASSIVE_CLAIM = new RegExp(
  `\\b(?:has|have|was|were|is|are)\\s+(?:now\\s+)?(?:been\\s+)?(?:successfully\\s+)?(${VERB_ALT})\\b`,
  "gi",
);
/** "by <doer>" right after a passive verb ("was created by alice"). */
const PASSIVE_DOER = /^\s+by\s+@?([a-z0-9][\w'’-]*)/i;
/** Doers that are the agent itself ("by me") or the agent's means ("by calling ..."). */
const AGENT_DOER = /^(?:me|us|myself|ourselves|[a-z]+ing)$/i;

/**
 * True when the passive verb ending at `after` names a doer other than the
 * agent: "Issue #12 was created by alice" reports a fact about someone else,
 * not an action this run performed.
 */
const thirdPartyDoer = (after: string): boolean => {
  const doer = PASSIVE_DOER.exec(after)?.[1];
  return doer !== undefined && !AGENT_DOER.test(doer);
};


/** Name words that say nothing about the action. */
const GENERIC_NAME_WORDS = new Set(["tool", "tools", "api", "mcp", "the", "a", "an", "to", "of", "and", "for", "get", "new"]);

/** One asserted action no successful tool call backs. */
export interface UnbackedClaim {
  /** The claim as written, e.g. `I've filed a report`. */
  readonly phrase: string;
  /** Matching tools offered this run, none of which ran successfully. */
  readonly tools: readonly string[];
  /**
   * `execution-outcome`: the claim is an observed result of running something
   * ("all tests pass", "exits 0") and `tools` are the executor tools the run
   * attempted, none successfully. `tool-result`: the sentence says a known tool
   * was called or returned something and `tools` is that one tool, which never
   * ran successfully (claimed-tool-results.ts). `ungrounded-identifier`: `phrase` is an
   * id the answer states that no run source holds, `tools` is empty (claimed-identifiers.ts).
   * Absent: a completed action ("I've filed a report").
   */
  readonly kind?: "execution-outcome" | "tool-result" | "ungrounded-identifier";
}

/** True when `word` (or its plural) appears as a word in `sentence`. */
const mentions = (sentence: string, word: string): boolean =>
  new RegExp(`\\b${word}(?:s|es)?\\b`, "i").test(sentence);

/** Tools whose name matches the claimed verb in `sentence`. */
function matchingTools(stem: string, sentence: string, tools: readonly string[]): readonly string[] {
  return tools.filter((name) => {
    const words = tokenizeToolName(name);
    if (!words.includes(stem)) return false;
    const others = words.filter((w) => w !== stem && !GENERIC_NAME_WORDS.has(w) && w.length >= 3);
    return others.length === 0 || others.some((w) => mentions(sentence, w));
  });
}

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

/**
 * Stems whose completed form reports an effect OUTSIDE the answer text (a
 * message went out, a deploy ran). Verbs like "wrote" / "created" / "saved" also
 * describe the answer itself ("I've written the summary below"), so they only
 * count against a tool that could have done them.
 */
const OUTWARD_STEMS: ReadonlySet<string> = new Set([
  "send", "email", "message", "post", "submit", "publish", "schedule", "book", "notify", "deploy", "push", "commit", "upload",
]);

/** Tool names the run attempted (ran, failed, or refused before running), from the step record. */
export function attemptedToolNames(steps: readonly ReasoningStep[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const s of steps) {
    const name = s.type === "observation" ? s.metadata?.observationResult?.toolName : undefined;
    if (name !== undefined) out.add(name);
  }
  return out;
}

// ─── Claimed execution outcomes ──────────────────────────────────────────────
//
// rw-7 (2026-12-02 H3 report, cogito:8b seed 5000): `code-execute` refused
// `bun test` twice (shell input, nothing ran), the dispatcher early stop fired,
// and "✓ All tests pass" shipped as success in 3 of 5 runs. Nothing compared
// the claimed outcome with the run's observations.
//
// An answer sentence that reports an EXECUTION OUTCOME (tests pass, the build
// succeeded, a command exits 0, a script ran successfully) is unbacked when an
// executor tool (name words below: a tool that runs code, a command, a test or
// a build) was on the run's surface or attempted, and no executor call
// succeeded. Owner decision 2026-12-02: a run that could have run the check and
// did not, then claims its result, is making an unverified claim (spike: 13 of
// 250 graded-pass runs did, on rw-7 only). Never fires when no executor was on
// the surface or attempted (a plain-answer run), nor when any executor call
// succeeded (a contradicted result is `detectContradictedTestClaim`'s), nor
// when the answer says plainly that it could not run or verify.
// The exit gate gives one correction turn, then ships a partial
// (loop/unverified-execution-claim.ts).

/** Opening words of an execution-outcome item on the gate's outstanding list (and its `Unfinished:` line). */
export const UNVERIFIED_CLAIM_PREFIX = "unverified claim: ";

/** Name words of a tool that runs something: code, a command, a test or a build. */
const EXECUTOR_WORDS: ReadonlySet<string> = new Set([
  "execute", "exec", "run", "runner", "shell", "terminal", "bash", "test", "tests", "build", "compile", "eval", "repl", "sandbox",
]);

/** True when the tool name says it runs something (`code-execute`, `shell-execute`, `run_tests`). */
export const isExecutorTool = (name: string): boolean =>
  !META_TOOLS.has(name) && !HARNESS_PSEUDO_TOOLS.has(name) && tokenizeToolName(name).some((w) => EXECUTOR_WORDS.has(w));

/** Observed-outcome phrasings of running something. Small and generic on purpose. */
const EXECUTION_OUTCOME_CLAIMS: readonly RegExp[] = [
  /\btests?\s+(?:now\s+|all\s+|also\s+)?(?:pass(?:es|ed)?|succeed(?:s|ed)?)\b/gi,
  /\btests?\s+(?:are|were)\s+(?:now\s+|all\s+)?(?:passing|green)\b/gi,
  /\bexit(?:s|ed)?\s+(?:with\s+)?(?:code\s+|status\s+)?`?0\b/gi,
  /\bexit\s+(?:code|status)\s*(?::|of|=|is|was)?\s*`?0\b/gi,
  /\bbuild\s+(?:succeeded|succeeds|passed|passes)\b/gi,
  /\b(?:compiled|compiles|built)\s+(?:successfully|without\s+errors?)\b/gi,
  /\b(?:script|program|code|command|tests?|suite)\s+(?:ran|runs|executed|executes|completed)\s+successfully\b/gi,
];
/** A sentence prefix that makes the outcome a goal or an instruction ("run it to make sure the tests pass"). */
const NOT_AN_OUTCOME_CLAIM = /\b(?:to|so that|make sure|ensure|verify|check|expect(?:ed|s)?|need|needs|must|run)\b/i;
/** The answer says plainly that nothing was run or verified: an outcome it states is then not claimed as observed. */
const EXECUTION_DISCLAIMER =
  /\b(?:cannot|can't|could not|couldn't|unable to|was not able to|not able to|did not|didn't)\s+(?:actually\s+)?(?:run|execute|verify|test)\b|\b(?:not|never)\s+(?:been\s+)?(?:run|executed|verified)\b|\bconceptually\b/i;

/** Execution outcomes the answer reports that no successful executor call backs (see the section header). */
function unbackedExecutionClaims(
  answer: string,
  reachable: readonly string[],
  succeeded: ReadonlySet<string>,
): readonly UnbackedClaim[] {
  const executors = [...new Set(reachable)].filter(isExecutorTool);
  if (executors.length === 0 || [...succeeded].some(isExecutorTool) || EXECUTION_DISCLAIMER.test(answer)) return [];
  const out: UnbackedClaim[] = [];
  for (const pattern of EXECUTION_OUTCOME_CLAIMS) {
    for (const m of answer.matchAll(pattern)) {
      const idx = m.index ?? 0;
      const { sentence, before } = sentenceAt(answer, idx);
      if (NOT_A_CLAIM.test(before) || NOT_AN_OUTCOME_CLAIM.test(before)) continue;
      if (answer[idx + sentence.length - before.length] === "?") continue;
      const phrase = sentence.trim().slice(0, 120);
      if (!out.some((c) => c.phrase === phrase)) out.push({ phrase, tools: executors, kind: "execution-outcome" });
    }
  }
  return out;
}

/**
 * Completed actions the answer asserts that no successful tool call backs.
 * `tools` is the run's tool surface (names); meta and harness tools never match.
 *
 * The ledger, not the surface, is the authority for an outward action: a
 * first-person ("I've sent") or "has been sent" claim of an {@link OUTWARD_STEMS}
 * action in a run with ZERO successful non-meta receipts is unbacked whatever
 * tools were offered, including none. Before, an empty surface returned no
 * claims, so a fabricated "email sent" shipped (terminal-decision audit 2026-11-14).
 *
 * Also claimed EXECUTION OUTCOMES ("all tests pass") when an executor tool is
 * in `tools` or `attempted` ({@link attemptedToolNames}) and none succeeded
 * (`kind: "execution-outcome"`).
 *
 * Also a sentence that says a KNOWN tool was called or returned a result when it
 * never ran successfully (`kind: "tool-result"`). Known tools: `catalog` (the
 * live catalog, which includes tools hydrated mid-run), `tools` and `attempted`.
 * With `identifiers`, also a value credited to such a tool that
 * `identifiers.grounding` does not hold.
 *
 * Also an identifier the answer states that `identifiers.grounding` (the run's
 * sources, {@link identifierGroundingText}) does not hold (`kind:
 * "ungrounded-identifier"`). Absent `identifiers`: not checked.
 */
export function unbackedClaimedActions(
  answer: string,
  tools: readonly string[],
  succeeded: ReadonlySet<string>,
  attempted: ReadonlySet<string> = new Set(),
  catalog: readonly string[] = [],
  identifiers?: { readonly grounding: string; readonly task: string },
): readonly UnbackedClaim[] {
  const execution = unbackedExecutionClaims(answer, [...tools, ...attempted], succeeded);
  const results = unbackedToolResultClaims(answer, [...catalog, ...tools, ...attempted], succeeded, identifiers?.grounding).map(
    (c): UnbackedClaim => ({ phrase: c.phrase, tools: [c.tool], kind: "tool-result" }),
  );
  const ids = (identifiers === undefined ? [] : ungroundedIdentifiers(answer, identifiers.grounding, identifiers.task)).map(
    (value): UnbackedClaim => ({ phrase: value, tools: [], kind: "ungrounded-identifier" }),
  );
  return [...unbackedActionClaims(answer, tools, succeeded), ...execution, ...results, ...ids].filter(
    (c, i, all) => all.findIndex((o) => o.phrase === c.phrase) === i,
  );
}

function unbackedActionClaims(
  answer: string,
  tools: readonly string[],
  succeeded: ReadonlySet<string>,
): readonly UnbackedClaim[] {
  const candidates = tools.filter((t) => !META_TOOLS.has(t) && !HARNESS_PSEUDO_TOOLS.has(t));
  if (answer.trim().length === 0) return [];
  const noReceipts = ![...succeeded].some((t) => !META_TOOLS.has(t) && !HARNESS_PSEUDO_TOOLS.has(t));
  const out: UnbackedClaim[] = [];
  for (const pattern of [ACTIVE_CLAIM, PASSIVE_CLAIM]) {
    for (const m of answer.matchAll(pattern)) {
      const idx = m.index ?? 0;
      const stem = ACTION_VERBS[(m[1] ?? "").toLowerCase()];
      if (stem === undefined) continue;
      const { sentence, before } = sentenceAt(answer, idx);
      if (NOT_A_CLAIM.test(before) || answer[idx + sentence.length - before.length] === "?") continue;
      if (pattern === PASSIVE_CLAIM && thirdPartyDoer(answer.slice(idx + m[0].length))) continue;
      const matched = matchingTools(stem, sentence, candidates);
      if (matched.length === 0) {
        const agentClaim = pattern === ACTIVE_CLAIM || /\bbeen\b/i.test(m[0]);
        const phrase = sentence.trim().slice(0, 120);
        if (noReceipts && agentClaim && OUTWARD_STEMS.has(stem) && !out.some((c) => c.phrase === phrase)) {
          out.push({ phrase, tools: [] });
        }
        continue;
      }
      if (matched.some((t) => succeeded.has(t))) continue;
      const phrase = sentence.trim().slice(0, 120);
      if (!out.some((c) => c.phrase === phrase)) out.push({ phrase, tools: matched });
    }
  }
  return out;
}

/** Action stems a task can request ("file a report", "send the email"). */
const REQUEST_STEM = new RegExp(`\\b(${[...new Set(Object.values(ACTION_VERBS))].join("|")})\\b`, "gi");
/** A sentence prefix that makes the stem not a request ("do not file", "without posting"). */
const NOT_A_REQUEST = /\b(?:not|never|no|without)\b|n't\b/i;

/**
 * Tools the TASK asks the run to use for an action that none of them has done
 * yet: an action stem in a task sentence ("then file a report ... using the
 * report tool") matched to tool names the same way an answer's claim is
 * ({@link unbackedClaimedActions}). Negated requests never count.
 *
 * Wide on purpose: a reader that withholds tools on this signal (the budget
 * answer turn) only keeps the tools when it is wrong. Ablation 2026-11-10
 * `wide-metric`: the compiled contract held only the answer requirement, the
 * answer turn took the tools away, and `report_file` was never called (6/6).
 */
export function requestedActionTools(
  task: string,
  tools: readonly string[],
  succeeded: ReadonlySet<string>,
): readonly string[] {
  const candidates = tools.filter((t) => !META_TOOLS.has(t) && !HARNESS_PSEUDO_TOOLS.has(t));
  if (candidates.length === 0 || task.trim().length === 0) return [];
  const out: string[] = [];
  for (const m of task.matchAll(REQUEST_STEM)) {
    const { sentence, before } = sentenceAt(task, m.index ?? 0);
    if (NOT_A_REQUEST.test(before)) continue;
    const matched = matchingTools((m[1] ?? "").toLowerCase(), sentence, candidates);
    if (matched.length === 0 || matched.some((t) => succeeded.has(t))) continue;
    for (const t of matched) if (!out.includes(t)) out.push(t);
  }
  return out;
}

/** An outcome only running something code-like can show ("the script ran successfully"), not a test, build or command result. */
const CODE_ONLY_OUTCOME = (phrase: string): boolean =>
  /\b(?:code|script|program)\b/i.test(phrase) && !/\b(?:tests?|suite|build|built|compiled?|compiles|exit(?:s|ed)?|command)\b/i.test(phrase);

/**
 * How the correction asks for the check, from what the claim's executors can
 * run ({@link executorReach}, read from their definitions):
 *   - one runs commands: name it as the way to run the check;
 *   - every one is known not to run commands (a test, build or exit-code claim
 *     needs a command): say plainly that no tool here can run it, with each
 *     executor's limit, and ask for the claim to be removed;
 *   - otherwise (a definition is missing or silent, or the claim is about
 *     code that ran): the plain "run the check" wording.
 */
function executionCheckGuidance(c: UnbackedClaim, definitions: readonly ExecutorDefinition[]): string {
  const remove = "remove the claim and say plainly that it was not verified";
  const reach = c.tools.map((name) => definitions.find((d) => d.name === name)).map((d) => (d === undefined ? undefined : executorReach(d)));
  const runner = reach.find((r) => r?.runsCommands === true);
  if (runner !== undefined) return `Either run the check with \`${runner.name}\` so its result backs the claim, or ${remove}`;
  if (!CODE_ONLY_OUTCOME(c.phrase) && reach.length > 0 && reach.every((r) => r?.runsCommands === false)) {
    const limits = reach.flatMap((r) => (r === undefined ? [] : [describeExecutorLimit(r)])).join("; ");
    return `No tool on this run can run that check (${limits}). Do not call a tool for it: ${remove}`;
  }
  return `Either run the check so its result backs the claim, or ${remove}`;
}

/** The `Unfinished:` line of an execution-outcome claim: `unverified claim: "<phrase>"`, without the guidance. */
export const unfinishedClaimLine = (phrase: string): string => `${UNVERIFIED_CLAIM_PREFIX}"${phrase}"`;

/**
 * The outstanding item an unbacked claim becomes (exit gate list, verifier
 * reason). `definitions`: the run's tool definitions, so an execution-outcome
 * item can say what the run's executors can run ({@link executionCheckGuidance});
 * without them the item keeps the plain wording.
 */
export function describeUnbackedClaim(c: UnbackedClaim, definitions: readonly ExecutorDefinition[] = []): string {
  if (c.kind === "execution-outcome") {
    const names = c.tools.map((t) => `\`${t}\``).join(" or ");
    return (
      `${unfinishedClaimLine(c.phrase)}. No ${names} call ran successfully in this run, so nothing checked it. ` +
      executionCheckGuidance(c, definitions)
    );
  }
  if (c.kind === "ungrounded-identifier") {
    return `the answer states \`${c.phrase}\`, but no tool result, user message or earlier context in this run holds that value: state only values a tool returned (call the tool that returns it), or say plainly that it is not known`;
  }
  if (c.kind === "tool-result") {
    const name = c.tools[0] ?? "that tool";
    return `the answer says "${c.phrase}" but \`${name}\` never ran successfully in this run: call \`${name}\` and report what it returns, or say plainly that it was not called`;
  }
  if (c.tools.length === 0) {
    return `the answer says "${c.phrase}" but no tool call succeeded in this run: do it with a tool, or say plainly that it was not done`;
  }
  const names = c.tools.map((t) => `\`${t}\``).join(" or ");
  return `the answer says "${c.phrase}" but ${names} never ran successfully: call it, or say plainly that it was not done`;
}
