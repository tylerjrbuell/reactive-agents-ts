/**
 * Action grounding: did a run whose task asks for a change actually make one?
 * (Coding-agent spike 2026-11-30, gap N1:
 * wiki/Research/Harness-Reports/2026-11-30-coding-agent-spike.md.)
 *
 * 25 of 28 failed spike runs reported `success`. The tool results held the
 * evidence to reject them: zero successful mutating calls (the model wrote
 * instructions, invented a file, or said "I cannot modify the file"), or only
 * failed ones followed by "successfully added to src/strings.ts".
 *
 * One rule, computed from data (no LLM, no I/O, no Effect services):
 *
 *   no-action      the current turn asks for a change (an imperative mutation
 *                  verb: "fix it", "rename X to Y", "add f() to src/a.ts") and
 *                  the run has ZERO successful action calls.
 *   action-failed  the run attempted action calls and none succeeded, and
 *                  either the turn asks for a change or the answer claims a
 *                  completed change ("I've fixed", "was successfully added"):
 *                  the tool results contradict it.
 *
 * An ACTION call is a tool result that is not a harness meta/pseudo tool and
 * not a known read-only tool. Unknown and custom tools count as actions
 * (lenient: they can only make a run look grounded), and so does
 * `shell-execute`, whose effect the tool results cannot show.
 *
 * Language: the change-verb and claim heuristics read ENGLISH text. The task
 * and answer inputs are the text parts of the turn and the final output; a
 * non-text turn is passed as `""` (no change requested, no claim), so the rule
 * then only judges from the tool results it was given.
 *
 * Precision notes (measured by ablation; the runtime gate is opt-in):
 * - Weak verbs that also describe answer text ("write", "add", "create") count
 *   only when their sentence names a file path; strong verbs ("fix", "rename",
 *   "change") count on their own.
 * - The verb must open a clause ("Fix ...", "..., and fix it", "please fix",
 *   "can you fix"), so "do not change the tests" and "how do I fix" never count.
 * - Non-file targets (2026-12-01, Cortex run 01M8QTCZ80WW9NVSETNA2QCXP3: a
 *   Notion page never created, run ended `success`): when the caller passes
 *   the run's `mutatingTools`, that list decides what an action is, and weak
 *   or external verbs ("send", "open an") also count next to a generic
 *   artifact noun ("page", "issue", "message"). Without the list the rule is
 *   file-centric, exactly as before.
 *
 * Consumers: the runtime terminal gate (`@reactive-agents/reasoning`, behind
 * the `actionGrounding` harness switch) and `rax-diagnose`
 * (`@reactive-agents/diagnose`, cause attribution over recorded runs). Both
 * read this one copy so the gate and the post-hoc diagnosis cannot disagree.
 */

// ─── Tool-name sets ─────────────────────────────────────────────────────────

/**
 * Harness meta tools: introspection, bookkeeping and termination tools the
 * kernel injects (`final-answer`, `brief`, `todo`, ...). Their success is never
 * evidence that the world changed. Consumed by the reasoning kernel (tool
 * surface, grounding checks) and by `rax-diagnose`.
 */
export const META_TOOLS: ReadonlySet<string> = new Set([
  "final-answer",
  "task-complete",
  "context-status",
  "brief",
  "pulse",
  "todo",
  "find",
  "recall",
  "checkpoint",
  "activate-skill",
  "discover-tools",
]);

/**
 * Meta tools that end a run: the model calls one to deliver its answer. Subset
 * of {@link META_TOOLS}. Consumers that treat bookkeeping meta tools as churn
 * (stall detection) exempt every meta tool EXCEPT these.
 */
export const TERMINAL_META_TOOLS: ReadonlySet<string> = new Set(["final-answer", "task-complete"]);

/**
 * Introspection-only meta tools: the model reads harness or memory state with
 * them and nothing changes, so a consecutive repeat is a loop worth catching
 * (consecutive-call dedup). Subset of {@link META_TOOLS}; excludes the
 * terminal tools and the catalog/skill tools (`discover-tools`,
 * `activate-skill`, `context-status`), which the dedup does not cover today.
 */
export const INTROSPECTION_META_TOOLS: ReadonlySet<string> = new Set([
  "brief",
  "pulse",
  "todo",
  "find",
  "recall",
  "checkpoint",
]);

/**
 * Meta tools whose output is already compact, so the kernel skips the LLM
 * fact-extraction pass over their results. Subset of {@link META_TOOLS}.
 */
export const EXTRACTION_SKIP_META_TOOLS: ReadonlySet<string> = new Set([
  "brief",
  "pulse",
  "todo",
  "recall",
  "find",
  "final-answer",
]);

/**
 * Pseudo tool names the harness stamps on injected observations (guard
 * redirects, quality-check nudges, legitimacy verdicts). They are harness
 * feedback, not model-initiated tool executions: grounding checks and
 * failure-streak detection ignore them. Consumed by the reasoning kernel and
 * by `rax-diagnose`.
 */
export const HARNESS_PSEUDO_TOOLS: ReadonlySet<string> = new Set([
  "system",
  "completion-guard",
  "abstention-legitimacy",
]);

/**
 * Built-in tools that change nothing outside the run: their success is never
 * evidence a change landed. Exactly the non-meta built-ins that
 * `@reactive-agents/tools` declares `mutatesExternalState: false` (core cannot
 * import tools; a drift pin in that package keeps the two in step).
 * `scratchpad-write` is here on purpose: it writes run-local notes, not the
 * world. Consumed by the reasoning kernel's action-grounding gate and by
 * `rax-diagnose`.
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "file-read",
  "list-directory",
  "grep",
  "web-search",
  "http-get",
  "crypto-price",
  "request_user_input",
  "scratchpad-read",
  "scratchpad-write",
]);

/**
 * True when `toolName` names real work that can change the world: non-empty,
 * not a meta tool, not a harness pseudo tool, not a known read-only tool.
 */
export const isActionTool = (toolName: string): boolean =>
  toolName.length > 0 &&
  !META_TOOLS.has(toolName) &&
  !HARNESS_PSEUDO_TOOLS.has(toolName) &&
  !READ_ONLY_TOOLS.has(toolName);

// ─── Sentence helpers (shared with reasoning's claimed-action check) ────────

/**
 * A sentence prefix that makes a verb not a completed claim: a negation,
 * condition or future/modal marker ("I could not have changed", "once it is
 * updated"). English-only.
 */
export const NOT_A_CLAIM =
  /\b(?:not|never|no|unable|cannot|can't|couldn't|didn't|wasn't|weren't|haven't|hasn't|isn't|failed to|if|once|when|would|should|could|will|won't|might|may|unless|before|until|whether)\b|n't\b/i;

/**
 * The sentence around `idx` in `text` (split on `.` `!` `?` and newline) and
 * the part of that sentence before `idx`.
 */
export function sentenceAt(text: string, idx: number): { readonly sentence: string; readonly before: string } {
  let start = 0;
  for (const ch of [".", "!", "?", "\n"]) start = Math.max(start, text.lastIndexOf(ch, idx - 1) + 1);
  let end = text.length;
  for (const ch of [".", "!", "?", "\n"]) {
    const e = text.indexOf(ch, idx);
    if (e !== -1 && e < end) end = e;
  }
  return { sentence: text.slice(start, end), before: text.slice(start, idx) };
}

// ─── Requested change (task text) ──────────────────────────────────────────

/** Mutation verbs that do not describe answer text: they count on their own. */
const STRONG_VERBS = "fix|edit|modify|rename|refactor|patch|update|change|replace|delete|remove|apply|commit|install|upgrade|migrate";
/** Mutation verbs that also describe answer text: they count only next to a file path (or a {@link TARGET} when a mutating tool is declared). */
const WEAK_VERBS = "add|write|create|implement|insert|append|save";
/**
 * Verbs that act on something outside the reply ("send the message", "open an
 * issue"). They count only when the caller declares a mutating tool AND the
 * clause names a file path or a {@link TARGET}. "open" and "file" count only
 * before "a"/"an" ("open an issue", not "open the file and read it").
 */
const EXTERNAL_VERBS = String.raw`send|post|publish|upload|submit|schedule|(?:open|file)(?=\s+an?\s)`;

/** A clause opener before an imperative verb: sentence start, ", and", "then", "please", "can you". */
const OPENER = String.raw`(?:^|[.;:!?\n]\s*|,\s*(?:and\s+|then\s+)?|\b(?:and|then|please|also|now)\s+|\b(?:can|could|would|will)\s+you\s+(?:please\s+)?)`;
const IMPERATIVE = new RegExp(`${OPENER}(${STRONG_VERBS}|${WEAK_VERBS}|${EXTERNAL_VERBS})\\b`, "gi");
const WEAK = new RegExp(`^(?:${WEAK_VERBS})$`, "i");
const EXTERNAL = /^(?:send|post|publish|upload|submit|schedule|open|file)$/i;

/** A file path in a sentence: a slash path or a name with a common source/doc extension. */
const FILE_PATH =
  /(?:[\w.-]+\/[\w./-]+)|\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|php|c|h|cpp|hpp|cs|swift|kt|md|json|ya?ml|toml|txt|csv|html|css|sh|sql)\b/i;

/**
 * A generic artifact that lives outside the reply: a page, an issue, a message,
 * a channel. Product-neutral nouns only (no vendor names). Text genres an
 * answer can BE ("summary", "report", "post", "document", "note", "table") are
 * left out on purpose, so "write a summary" or "create a table of prices"
 * stays answer text even when a mutating tool is declared.
 */
const TARGET =
  /\b(?:pages?|files?|folders?|director(?:y|ies)|issues?|tickets?|pull\s+requests?|PRs?|messages?|e-?mails?|comments?|spreadsheets?|channels?|branch(?:es)?|repos?|repositor(?:y|ies)|calendars?|invites?|databases?)\b/i;

/**
 * "change dir" in the shell sense (`cd`): it moves the working directory and
 * changes nothing on disk. Matches "change dir", "change the directory to src",
 * "change into the photos folder"; a directory noun followed by another word
 * ("change dir name to X", "change directory permissions") is a real mutation.
 */
const NAVIGATION =
  /^change\s+(?:into\b|(?:(?:the|my|your|our|this|current|working)\s+)*(?:dir|dirs|directory|directories|folder|folders|cwd)\b(?=\s*$|\s*[,;:]|\s+(?:to|into|and|then)\b))/i;

/**
 * The imperative mutation request in `task` (the current turn's English text),
 * trimmed to 120 characters, or undefined when the turn asks for no change.
 * Directory navigation ("can you change dir?") is not a change request.
 *
 * `mutatingTools` is the run's declared mutating tool names (see
 * {@link judgeActionGrounding}). When it is non-empty, a weak verb also counts
 * next to a non-file {@link TARGET} ("create a report in a new page", "add the
 * sources to the page"), and an external verb ("send the message", "open an
 * issue") counts next to a file path or a target. Absent or empty: file-centric
 * behavior, unchanged.
 */
export function requestedChange(task: string, mutatingTools?: ReadonlyArray<string>): string | undefined {
  const external = mutatingTools !== undefined && mutatingTools.length > 0;
  for (const m of task.matchAll(IMPERATIVE)) {
    const verb = m[1] ?? "";
    const idx = (m.index ?? 0) + m[0].length - verb.length;
    // The request runs to the end of its sentence; a period inside a path
    // ("./out/report.md") is not a sentence end.
    const end = task.slice(idx).search(/[.!?](?:\s|$)|\n/);
    const request = task.slice(idx, end === -1 ? undefined : idx + end);
    const needsTarget = WEAK.test(verb) || EXTERNAL.test(verb);
    if (EXTERNAL.test(verb) && !external) continue;
    if (needsTarget && !FILE_PATH.test(request) && !(external && TARGET.test(request))) continue;
    if (NAVIGATION.test(request)) continue;
    return request.trim().slice(0, 120);
  }
  return undefined;
}

// ─── Claimed change (answer text) ──────────────────────────────────────────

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

/**
 * A wh-word as the subject of the passive form ("determining what has changed",
 * "check which were modified"): an embedded question, not a claim. Not when a
 * form of "be" introduces it ("here is what was changed" summarises a change).
 */
const WH_SUBJECT = /\b(?:what|which|whatever|who)\s+$/i;
const BE_WH_SUBJECT = /\b(?:is|are|was|were)\s+(?:what|which|whatever|who)\s+$|['’]s\s+(?:what|which|whatever|who)\s+$/i;

/**
 * The sentence of the first completed-change claim in `answer` (English text),
 * trimmed to 120 characters, or undefined when there is none. Negated,
 * conditional and future sentences are skipped ({@link NOT_A_CLAIM}), and so
 * are questions (the sentence ends in `?`) and embedded questions
 * ("determining what has changed").
 */
export function claimedChange(answer: string): string | undefined {
  for (const pattern of [ACTIVE_DONE, PASSIVE_DONE]) {
    for (const m of answer.matchAll(pattern)) {
      const idx = m.index ?? 0;
      const { sentence, before } = sentenceAt(answer, idx);
      if (NOT_A_CLAIM.test(before)) continue;
      if (answer[idx - before.length + sentence.length] === "?") continue;
      if (pattern === PASSIVE_DONE && WH_SUBJECT.test(before) && !BE_WH_SUBJECT.test(before)) continue;
      return sentence.trim().slice(0, 120);
    }
  }
  return undefined;
}

// ─── Tally and verdict ─────────────────────────────────────────────────────

/** One executed (or refused) tool call, in the neutral shape the judge reads. */
export interface ActionToolResult {
  /** The tool's registered name. `""` when unknown: never counted as an action. */
  readonly toolName: string;
  /** True only when the call ran and reported success. */
  readonly success: boolean;
  /** True when the call was refused and never ran; absent = not refused. A refused call counts as attempted, never as succeeded. */
  readonly refused?: boolean;
}

/** Action calls in the run: how many succeeded and how many were attempted without success. */
export interface ActionTally {
  /** Action calls that ran and succeeded. */
  readonly succeeded: number;
  /** Action calls that failed or were refused. */
  readonly failed: number;
}

/**
 * Tally the action calls in `toolResults`. Non-action tools ({@link isActionTool})
 * are skipped; a call counts as succeeded only when `success` is true and it
 * was not refused.
 *
 * When `mutatingTools` is given (even empty), it decides what an action is: a
 * call counts only when its tool is in the list and is not a meta or harness
 * pseudo tool. A listed tool counts even if {@link READ_ONLY_TOOLS} names it;
 * an unlisted tool (a price lookup, a search) is a read and never grounds a run.
 */
export function tallyActionCalls(
  toolResults: ReadonlyArray<ActionToolResult>,
  mutatingTools?: ReadonlyArray<string>,
): ActionTally {
  const declared = mutatingTools === undefined ? undefined : new Set(mutatingTools);
  const isAction = (name: string): boolean =>
    declared === undefined
      ? isActionTool(name)
      : declared.has(name) && !META_TOOLS.has(name) && !HARNESS_PSEUDO_TOOLS.has(name);
  let succeeded = 0;
  let failed = 0;
  for (const r of toolResults) {
    if (!isAction(r.toolName)) continue;
    if (r.success && r.refused !== true) succeeded++;
    else failed++;
  }
  return { succeeded, failed };
}

/**
 * The action-grounding verdict for one run, discriminated by `grounded`.
 * Ungrounded verdicts carry `code` (`no-action`: no action call was attempted;
 * `action-failed`: action calls were attempted and none succeeded) and a
 * one-sentence `reason`. Every verdict carries the evidence `tally`.
 */
export type ActionGroundingVerdict =
  | { readonly grounded: true; readonly tally: ActionTally }
  | {
      readonly grounded: false;
      readonly code: "no-action" | "action-failed";
      /** One sentence naming what the tool results show, for `result.error` and the trace. */
      readonly reason: string;
      readonly tally: ActionTally;
    };

/**
 * Judge a run's final answer against its tool results (see the file header).
 * `task` is the current turn's text (`""` when none), `answer` the run's final
 * output text, `toolResults` every executed or refused tool call of the run.
 * `mutatingTools` (optional) widens the rule to non-file targets; see its
 * field doc. Absent = the file-centric rule, verdicts unchanged.
 */
export function judgeActionGrounding(args: {
  readonly task: string;
  readonly answer: string;
  readonly toolResults: ReadonlyArray<ActionToolResult>;
  /**
   * Names of the tools on the run's surface that can change the world, as they
   * appear in `toolResults[].toolName` (MCP tools with their server prefix,
   * e.g. `"notion/notion-create-pages"`). Absent when the caller has no
   * mutation classification: the rule then stays file-centric and counts every
   * non-meta, non-read-only tool as an action (today's behavior).
   *
   * When present it does two things:
   * 1. It decides what an action is (see {@link tallyActionCalls}): only listed
   *    tools count, so a successful read (a price lookup) cannot ground a run
   *    that asked for a page.
   * 2. When non-empty, change requests aimed at a non-file target count
   *    ("create a report in a new page", "open an issue"); see
   *    {@link requestedChange}.
   *
   * Pass `[]` only when the surface is known to hold no mutating tool. Sources:
   * the reasoning gate builds it from the resolved tool surface's
   * `ToolDefinition.mutatesExternalState` (`!== false`, so unclassified tools
   * count; MCP tools are classified by `classifyMCPToolMutation` in
   * `@reactive-agents/tools`); `rax-diagnose` infers it from the recorded
   * `tool-surface-resolved` events (every callable, called or refused tool that
   * {@link isActionTool} accepts, since the trace records no per-tool effect),
   * and omits it when the run recorded no tool surface.
   */
  readonly mutatingTools?: ReadonlyArray<string>;
}): ActionGroundingVerdict {
  const tally = tallyActionCalls(args.toolResults, args.mutatingTools);
  if (tally.succeeded > 0) return { grounded: true, tally };
  const asked = requestedChange(args.task, args.mutatingTools);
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

// ─── Verify command ────────────────────────────────────────────────────────

/** The outcome of a builder-declared verify command (e.g. `bun test`). */
export interface VerifyCommandResult {
  /** `false` when the command could not run (tool missing, refused, no approval). */
  readonly ran: boolean;
  /** Process exit code when it ran; absent when it did not run or reported none. */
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
