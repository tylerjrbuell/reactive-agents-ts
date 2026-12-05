// File: src/kernel/loop/open-work.ts
//
// The ONE open-work predicate: what work the run still owes besides the answer
// text. Every reader that asks "is only the answer left?" or "what is
// unfinished?" reads it:
//   - the exit gate's answer turn (`exit-gate.ts`, `answerOnly`: tools are
//     withheld only when nothing here is open);
//   - the budget answer turn and the lean final turn (`budget-answer-turn.ts`,
//     `toolWorkSettled`);
//   - the gate's outstanding list (`outstandingItems`): the items whose basis
//     may block (`blocksTerminal`) are what stops an exit from ending success
//     and what the `Unfinished:` list / failure error names. Heuristic items
//     advise (the gate record's `advisory`) and keep the tools, never more.
//
// Forced-finish census 2026-12-01 (wiki/Experiments/2026-12-01-forced-finish-census.md):
// the answer turn read the compiled contract alone, which held only the floor
// `answer` requirement in 69 of 80 answer-turn runs, so tools were withheld
// while the run's other records showed work left (open todo rows, a requested
// change nothing made, a write that failed and never landed). A tool call on
// that turn failed the run 20 of 21 times; 18 runs ended success with todo rows
// open. One predicate over every record replaces the two rules that existed
// (`answerOnly` and `toolWorkSettled`).
//
// Sources, each with the basis that decides its authority
// (contract/requirement-basis.ts):
//   contract             blocking items keep their basis; advisory are heuristic.
//   todo                 own todo rows still open after the terminal
//                        reconciliation (answer rows excluded): `heuristic`.
//                        Todo rows never decide done-ness (core checklist
//                        law; checklist-terminal.ts; a plan-posture run's open
//                        rows ARE its deliverable), so a row keeps the tools
//                        and is named to the model, never more.
//   requested-action     the task asks for a change nothing has made: core's
//                        `requestedChange` (the N1 judge, with the run's
//                        mutating tools) and `requestedActionTools` (a task
//                        sentence naming a tool). Prose-inferred: `heuristic`.
//                        Except: when the request names a write tool by verb
//                        group and object word (comprehend/requested-write.ts),
//                        that tool's receipt is the anchor: `evidence` until it
//                        succeeds, even when another write (of any verb group,
//                        e.g. `create-pages` for a named `create-database`)
//                        succeeded.
//                        Advisory instead (`advisoryBecause`) in plan
//                        posture, or when the last think call did not ship
//                        the named tool (comprehend/owed-tools.ts: the
//                        surface ships every owed tool, so this is the
//                        fallback for a tool that cannot ship).
//   failed-write         an owed action call that ran, failed and never
//                        succeeded later, and whose goal was not met another
//                        way (`failedCallGoalMet`): `evidence`. A call that
//                        never ran (`observationResult.notExecuted`: refused
//                        before execution, a tool not on the surface, or the
//                        tool's own "nothing was executed") owes nothing.
//   refused-answer-turn  an owed action call an answer turn made and the
//                        harness refused (it never ran): `evidence`.
//
// An action call is OWED when its tool is an action (core `isActionTool`) not
// declared read-only, no later call of that tool succeeded, and either the
// current turn asks for a change (`requestedChange`) or the tool is declared to
// write and already succeeded earlier in the run (the run is doing a series of
// writes: runtime low-delta-guard-misfire, 3 of 5 files written, the 4th
// refused on the answer turn). "Find the release date" owes no write.
//
// Pure reads of the kernel state; no I/O.

import { Effect } from "effect";
import { isActionTool } from "@reactive-agents/core";
import type { KernelInput, KernelState } from "../state/kernel-state.js";
import { GUARD_OBSERVATION_TAG } from "../state/kernel-constants.js";
import { classifyContractOutstanding } from "./contract-outstanding.js";
import { blocksTerminal, type RequirementBasis } from "../contract/requirement-basis.js";
import { sanitizeToolName } from "../capabilities/attend/context-utils.js";
import { requestedActionTools, succeededToolNames } from "../capabilities/verify/claimed-actions.js";
import { rowsOwedWork } from "../capabilities/verify/checklist-evidence.js";
import { answerTurnSlips } from "../capabilities/reason/unresolved-tool-call.js";
import { owedTools } from "../capabilities/comprehend/owed-tools.js";
import { primaryWriteTools, toolEffectClass } from "../capabilities/comprehend/requested-write.js";
import { owedCallRetriedWithChangedArgs } from "./owed-call-retries.js";
import { isPlanPosture } from "../policy/run-posture.js";
import { emitGuardFired } from "../utils/diagnostics.js";
import type { ReasoningStep } from "../../types/index.js";
// `state.meta.lastShippedTools` (declared by wire-facts.ts' module augmentation).
import "../capabilities/reason/wire-facts.js";

/** Which record of the run an open-work item comes from. */
export type OpenWorkSource = "contract" | "todo" | "requested-action" | "failed-write" | "refused-answer-turn";

/**
 * Why an item that would block is advisory instead:
 *   plan-posture      the run is in plan posture: its recorded plan is the
 *                     deliverable and write tools are withheld (as
 *                     derive-conditions.ts `seedPostConditions` and
 *                     contract/plan-declared.ts already rule for the contract);
 *   owed-tool-unshipped  the owed tool was not on the last think call's wire
 *                     (not permitted, or over the window), so the gate cannot
 *                     demand it;
 *   owed-call-retried (opt-in: adaptive harness only) the owed tool failed twice
 *                     with different arguments and
 *                     never succeeded (owed-call-retries.ts): the gate stops
 *                     demanding it and accepts an answer that says plainly the
 *                     action was not done.
 */
export type OpenWorkAdvisoryCause = "plan-posture" | "owed-tool-unshipped" | "owed-call-retried";

/** One piece of work the run still owes, with its provenance and what entitles it to block. */
export interface OpenWorkItem {
  readonly text: string;
  readonly source: OpenWorkSource;
  readonly basis: RequirementBasis;
  /** Set when an item that would block was made advisory (see {@link OpenWorkAdvisoryCause}). */
  readonly advisoryBecause?: OpenWorkAdvisoryCause;
}

/** Trace `guard` name of the event recording a would-block item made advisory (activity key `guard:open-work-advisory:warn`). */
export const OPEN_WORK_ADVISORY_GUARD = "open-work-advisory";

const ADVISORY_TEXT: Readonly<Record<OpenWorkAdvisoryCause, string>> = {
  "plan-posture": "plan posture records the plan; the write is not made in this run",
  "owed-tool-unshipped": "the tool was not on this turn's tool list, so it cannot be called now",
  "owed-call-retried": "the tool failed twice with different arguments; say plainly that it was not done",
};

/**
 * Why the named-write item is advisory, or undefined when it may block. Plan
 * posture first; then the wire check: the last think call shipped a tool list
 * (`lastShippedTools`, sanitized wire names; empty = text-parse or an answer
 * turn, unknown) and none of the named tools was on it.
 */
function requestedWriteAdvisory(state: KernelState, input: KernelInput, named: readonly string[]): OpenWorkAdvisoryCause | undefined {
  if (isPlanPosture(input)) return "plan-posture";
  const shipped = state.meta.lastShippedTools ?? [];
  if (shipped.length === 0) return undefined;
  const wire = new Set(shipped);
  return named.some((t) => wire.has(t) || wire.has(sanitizeToolName(t))) ? undefined : "owed-tool-unshipped";
}

/**
 * Record each would-block item that open work made advisory, as one
 * `open-work-advisory` guard event (outcome `warn`), so traces and
 * `verdict.ts --mechanism` can count the downgrade. No event when none.
 */
export function emitOpenWorkAdvisory(taskId: string, iteration: number, items: readonly OpenWorkItem[]): Effect.Effect<void> {
  const downgraded = items.filter((i) => i.advisoryBecause !== undefined);
  if (downgraded.length === 0) return Effect.void;
  return emitGuardFired({
    taskId,
    iteration,
    guard: OPEN_WORK_ADVISORY_GUARD,
    outcome: "warn",
    reason: `open work made advisory: ${[...new Set(downgraded.map((i) => i.advisoryBecause))].join(", ")}`,
    metadata: { causes: downgraded.map((i) => i.advisoryBecause), items: downgraded.map((i) => i.text) },
  });
}

/**
 * The retry relaxation (owed-call-retries.ts) loosens the exit gate for every
 * owed tool, so it is opt-in: it applies only under the adaptive harness (the
 * run carries a compiled plan, `state.meta.harnessPlan`; `.withAdaptiveHarness()`), whose lift is
 * decided by the adaptive-harness ablation rule. Off by default. It also needs
 * the answer to SAY the action was not done: a vague answer ("Done.") keeps the
 * call owed, and a claiming one is denied by the claimed-action check.
 */
const SAYS_NOT_DONE = /\b(?:not|never|unable|cannot|failed|nothing|none)\b|n't\b/i;
const retriedAdvisory = (state: KernelState, output: string, tool: string): boolean =>
  state.meta.harnessPlan !== undefined && SAYS_NOT_DONE.test(output) && owedCallRetriedWithChangedArgs(state.steps, tool);

type ToolSchemaOf =NonNullable<KernelInput["availableToolSchemas"]>[number];

const declaredRead = (t: ToolSchemaOf): boolean => t.effect === "read" || t.mutatesExternalState === false;
const declaredWrite = (t: ToolSchemaOf): boolean => t.effect === "write" || t.mutatesExternalState === true;

const succeededAt = (s: ReasoningStep, tool: string): boolean =>
  s.type === "observation" &&
  s.metadata?.frameworkInstrumentation !== GUARD_OBSERVATION_TAG &&
  s.metadata?.observationResult?.success === true &&
  s.metadata.observationResult.toolName === tool;

/**
 * Everything the run still owes besides the answer text, judged against
 * `output` (the answer the run would ship). Empty = only the answer is left.
 * In source order, no duplicate texts. Pure.
 */
export function openWork(state: KernelState, input: KernelInput, output: string): readonly OpenWorkItem[] {
  return collectOpenWork(state, input, output).items;
}

/**
 * The tools whose call the exit gate still blocks on: the named write of a
 * requested change that has not succeeded, and the tool of each owed action
 * call that failed or was refused on an answer turn. Only blocking items
 * count (an advisory item, e.g. a plan-posture write, owes no call). Read by
 * the pending-batch rule (`pending-batch.ts`): a last-think call to one of
 * these tools is drained at the iteration cap. Pure.
 */
export function owedCallTools(state: KernelState, input: KernelInput, output: string): readonly string[] {
  const { items, toolsOf } = collectOpenWork(state, input, output);
  return [...new Set(blockingWork(items).flatMap((i) => toolsOf.get(i.text) ?? []))];
}

function collectOpenWork(
  state: KernelState,
  input: KernelInput,
  output: string,
): { readonly items: readonly OpenWorkItem[]; readonly toolsOf: ReadonlyMap<string, readonly string[]> } {
  const items: OpenWorkItem[] = [];
  // The tools an item owes a call to (named write, failed or refused owed call).
  const toolsOf = new Map<string, readonly string[]>();
  const add = (text: string, source: OpenWorkSource, basis: RequirementBasis, tools?: readonly string[]): void => {
    if (text.length === 0 || items.some((i) => i.text === text)) return;
    items.push({ text, source, basis });
    if (tools !== undefined) toolsOf.set(text, tools);
  };
  const addAdvisory = (text: string, source: OpenWorkSource, advisoryBecause: OpenWorkAdvisoryCause): void => {
    if (!items.some((i) => i.text === text)) items.push({ text, source, basis: "heuristic", advisoryBecause });
  };
  const contract = classifyContractOutstanding(state, input, output);
  for (const b of contract.blocking) add(b.text, "contract", b.basis);
  for (const a of contract.advisory) add(a, "contract", "heuristic");
  for (const row of rowsOwedWork(state.ledger)) {
    add(
      `todo row [${row.id}] "${row.title}" is still open: do it, or mark it done (or remove it) with the todo tool if it is already settled`,
      "todo",
      "heuristic",
    );
  }

  const schemas = input.allToolSchemas ?? input.availableToolSchemas ?? [];
  const succeeded = succeededToolNames(state.steps);
  // The owed-tool rule (comprehend/owed-tools.ts), shared with the tool surface.
  const owedNow = owedTools(input);
  const { change, mutating } = owedNow;
  // Only the writes that make the thing asked for anchor the request.
  const named = change === undefined ? owedNow.writes : primaryWriteTools(change, owedNow.writes);
  // Fix 2 of the peer-review brief (a write made before the request closing a
  // later one) has no kernel-side boundary to read: a chat turn is a fresh run
  // whose steps hold only this request's work, and a resumed state carries no
  // turn marker. Not changed here; see the mission report.
  const ran = (t: string): boolean => succeeded.has(t) || succeeded.has(sanitizeToolName(t));
  // The write tool the request names (verb group + object word, e.g. "update
  // that page" -> `update-page`) is a literal anchor checked against the
  // receipts: until it succeeds the change is not made, whatever other write
  // ran (A/B 2026-12-01 F4: `create-pages` in place of `update-page` ended
  // success 9 of 10 times). No named tool: any write closes it, advisory only.
  // It blocks only when the run could make it (2026-12-02 small-model report):
  // in plan posture the recorded plan is the deliverable and writes are
  // withheld (C2), and the gate never demands a tool the last think call did
  // not ship (C1). Either way the item stays, advisory, and says why.
  // A write of the request's own verb group does NOT close it. A same-group
  // write on a different object ("create the database" made by `create-pages`;
  // "add a comment" made by `create-issue`) is not the change asked for, and a
  // false completion is worse than a false outstanding item (peer review of
  // d341690b6, 2026-12-04). Trace 01M917YZ ("add it to the database", a correct
  // `create-pages` row denied against `create-database`) is told apart by the
  // request itself since 2026-12-05: "database" follows "to", so it names where
  // the change lands and the write whose schema targets it (comprehend/requested-write.ts).
  if (named.length > 0 && !named.some((t) => ran(t.name))) {
    const tools = named.map((t) => `\`${t.name}\``).join(" or ");
    // Said only when a write ran (declared, or a write verb in its name): a
    // fetch or a tool of unknown effect is not "a different write" (trace
    // 01M929DR said it after only reads had run).
    const wroteOther = schemas.some((t) => mutating.includes(t.name) && toolEffectClass(t) === "write" && ran(t.name));
    const other = wroteOther ? "; a different write tool succeeded, which is not the change asked for" : "";
    const text = `make the requested change ("${change}") with ${tools}: it has not succeeded yet${other}`;
    const why =
      requestedWriteAdvisory(state, input, named.map((t) => t.name)) ??
      (named.some((t) => retriedAdvisory(state, output, t.name)) ? "owed-call-retried" : undefined);
    if (why === undefined) add(text, "requested-action", "evidence", named.map((t) => t.name));
    else addAdvisory(`${text} (advisory: ${ADVISORY_TEXT[why]})`, "requested-action", why);
  } else if (named.length === 0 && change !== undefined && !mutating.some(ran)) {
    add(`make the requested change ("${change}"): no tool that can make it has succeeded yet`, "requested-action", "heuristic");
  }
  const offered = (input.availableToolSchemas ?? []).map((t) => t.name);
  for (const tool of requestedActionTools(input.task, offered, succeeded)) {
    add(`call \`${tool}\`: the task asks for its action and it has not run yet`, "requested-action", "heuristic");
  }

  // Owed action calls that never ran (refused on an answer turn) or failed.
  // In plan posture an owed failed call is advisory, like the named write
  // above. (A tool-policy block of the write never ran: it is skipped below.)
  const addOwed = (text: string, source: OpenWorkSource, tool: string): void => {
    const why: OpenWorkAdvisoryCause | undefined = isPlanPosture(input)
      ? "plan-posture"
      : retriedAdvisory(state, output, tool) ? "owed-call-retried" : undefined;
    if (why === undefined) add(text, source, "evidence", [tool]);
    else addAdvisory(`${text} (advisory: ${ADVISORY_TEXT[why]})`, source, why);
  };
  const steps = state.steps;
  const schemaOf = (name: string) => schemas.find((t) => t.name === name || sanitizeToolName(t.name) === name);
  const owed = (sent: string, at: number): { readonly tool: string; readonly series: boolean } | undefined => {
    const schema = schemaOf(sent);
    if (schema !== undefined && declaredRead(schema)) return undefined;
    const tool = schema?.name ?? sent;
    if (!isActionTool(tool) || steps.slice(at + 1).some((s) => succeededAt(s, tool))) return undefined;
    const series = schema !== undefined && declaredWrite(schema) && steps.slice(0, at).some((s) => succeededAt(s, tool));
    return change !== undefined || series ? { tool, series } : undefined;
  };
  for (const at of answerTurnSlips(steps).refusals) {
    const names = steps[at]!.metadata?.refusedCalls ?? [];
    for (const sent of names.length > 0 ? names : ["(unnamed)"]) {
      const tool = owed(sent, at)?.tool;
      if (tool !== undefined) {
        addOwed(`the \`${tool}\` call made on the answer turn did not run (tools were withheld), so its action is not done`, "refused-answer-turn", tool);
      }
    }
  }
  steps.forEach((s, at) => {
    const r = s.metadata?.observationResult;
    if (s.type !== "observation" || r?.success !== false || s.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG) return;
    // A call that never ran owes nothing (spike S2 rw-7: `bun test` sent to
    // code-execute, refused as shell input, held 6 of 6 solved runs to failure).
    if (r.notExecuted === true) return;
    const due = owed(r.toolName, at);
    if (due === undefined || failedCallGoalMet(steps, at, due.tool, due.series, schemaOf)) return;
    addOwed(`the \`${due.tool}\` call failed and no later \`${due.tool}\` call succeeded, so its action is not done`, "failed-write", due.tool);
  });
  return { items, toolsOf };
}

const isCallStep = (s: ReasoningStep | undefined): boolean => s?.type === "action" || s?.type === "observation";

/**
 * Whether a failed action call's goal was met another way, so it owes no work
 * (guard no-harm audit 2026-12-02, F1: wiki/Research/Harness-Reports/2026-12-02-guard-no-harm-audit.md).
 * The rule owed work for any failed action call, so 8 of 32 runs had a correct
 * answer vetoed: qwen3:4b's `code-execute` failed, it wrote `mean.txt` with
 * `file-write` and was vetoed 5 times; mimo's `df -h` succeeded beside a
 * failed `du` in the same batch and the run ended failed. Met when:
 *   - a call to the same tool in the same batch succeeded (the batch is the
 *     action/observation block one think call records after its thought step);
 *   - or, when the failure is not one write in a series of the same tool, a
 *     different tool DECLARED to write (`effect: "write"` /
 *     `mutatesExternalState: true`) succeeded after it: the requested change
 *     landed another way. A tool of undeclared effect never counts (a Notion
 *     search after a failed create does not make the page). The write the
 *     request names keeps its own anchor (the named-write item above), so a
 *     different write never closes that.
 */
function failedCallGoalMet(
  steps: readonly ReasoningStep[],
  at: number,
  tool: string,
  series: boolean,
  schemaOf: (name: string) => ToolSchemaOf | undefined,
): boolean {
  let lo = at;
  while (isCallStep(steps[lo - 1])) lo--;
  let hi = at;
  while (isCallStep(steps[hi + 1])) hi++;
  if (steps.slice(lo, hi + 1).some((s) => succeededAt(s, tool))) return true;
  if (series) return false;
  return steps.slice(at + 1).some((s) => {
    const other = s.metadata?.observationResult?.toolName;
    if (other === undefined || other === tool || !succeededAt(s, other)) return false;
    const schema = schemaOf(other);
    return schema !== undefined && declaredWrite(schema);
  });
}

/** The items that may hold a run back (declared or evidence basis): the gate's outstanding work. */
export const blockingWork = (items: readonly OpenWorkItem[]): readonly OpenWorkItem[] =>
  items.filter((i) => blocksTerminal(i.basis));

/** The items that only advise (heuristic basis): guidance on the gate record, never a reason to deny. */
export const advisoryWork = (items: readonly OpenWorkItem[]): readonly string[] =>
  items.filter((i) => !blocksTerminal(i.basis)).map((i) => i.text);
