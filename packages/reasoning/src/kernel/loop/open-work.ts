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
//                        succeeds, even when a different write succeeded.
//   failed-write         an owed action call that failed and never succeeded
//                        later: `evidence`.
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

import { isActionTool, requestedChange } from "@reactive-agents/core";
import type { KernelInput, KernelState } from "../state/kernel-state.js";
import { GUARD_OBSERVATION_TAG } from "../state/kernel-constants.js";
import { classifyContractOutstanding } from "./contract-outstanding.js";
import { blocksTerminal, type RequirementBasis } from "../contract/requirement-basis.js";
import { resolveCurrentTurn } from "../contract/current-turn.js";
import { sanitizeToolName } from "../capabilities/attend/context-utils.js";
import { requestedActionTools, succeededToolNames } from "../capabilities/verify/claimed-actions.js";
import { rowsOwedWork } from "../capabilities/verify/checklist-evidence.js";
import { answerTurnSlips } from "../capabilities/reason/unresolved-tool-call.js";
import { requestedWriteTools } from "../capabilities/comprehend/requested-write.js";
import type { ReasoningStep } from "../../types/index.js";

/** Which record of the run an open-work item comes from. */
export type OpenWorkSource = "contract" | "todo" | "requested-action" | "failed-write" | "refused-answer-turn";

/** One piece of work the run still owes, with its provenance and what entitles it to block. */
export interface OpenWorkItem {
  readonly text: string;
  readonly source: OpenWorkSource;
  readonly basis: RequirementBasis;
}

type ToolSchemaOf = NonNullable<KernelInput["availableToolSchemas"]>[number];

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
  const items: OpenWorkItem[] = [];
  const add = (text: string, source: OpenWorkSource, basis: RequirementBasis): void => {
    if (text.length > 0 && !items.some((i) => i.text === text)) items.push({ text, source, basis });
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
  const mutating = schemas.filter((t) => isActionTool(t.name) && !declaredRead(t)).map((t) => t.name);
  const succeeded = succeededToolNames(state.steps);
  const change = mutating.length > 0 ? requestedChange(resolveCurrentTurn(input.task, input.currentTurnText).text, mutating) : undefined;
  const ran = (t: string): boolean => succeeded.has(t) || succeeded.has(sanitizeToolName(t));
  // The write tool the request names (verb group + object word, e.g. "update
  // that page" -> `update-page`) is a literal anchor checked against the
  // receipts: until it succeeds the change is not made, whatever other write
  // ran (A/B 2026-12-01 F4: `create-pages` in place of `update-page` ended
  // success 9 of 10 times). No named tool: any write closes it, advisory only.
  const named = change !== undefined ? requestedWriteTools(change, schemas.filter((t) => mutating.includes(t.name))) : [];
  if (named.length > 0 && !named.some((t) => ran(t.name))) {
    const tools = named.map((t) => `\`${t.name}\``).join(" or ");
    const other = mutating.some(ran) ? "; a different write tool succeeded, which is not the change asked for" : "";
    add(`make the requested change ("${change}") with ${tools}: it has not succeeded yet${other}`, "requested-action", "evidence");
  } else if (named.length === 0 && change !== undefined && !mutating.some(ran)) {
    add(`make the requested change ("${change}"): no tool that can make it has succeeded yet`, "requested-action", "heuristic");
  }
  const offered = (input.availableToolSchemas ?? []).map((t) => t.name);
  for (const tool of requestedActionTools(input.task, offered, succeeded)) {
    add(`call \`${tool}\`: the task asks for its action and it has not run yet`, "requested-action", "heuristic");
  }

  // Owed action calls that never ran (refused on an answer turn) or failed.
  const steps = state.steps;
  const schemaOf = (name: string) => schemas.find((t) => t.name === name || sanitizeToolName(t.name) === name);
  const owed = (sent: string, at: number): string | undefined => {
    const schema = schemaOf(sent);
    if (schema !== undefined && declaredRead(schema)) return undefined;
    const tool = schema?.name ?? sent;
    if (!isActionTool(tool) || steps.slice(at + 1).some((s) => succeededAt(s, tool))) return undefined;
    const series = schema !== undefined && declaredWrite(schema) && steps.slice(0, at).some((s) => succeededAt(s, tool));
    return change !== undefined || series ? tool : undefined;
  };
  for (const at of answerTurnSlips(steps).refusals) {
    const names = steps[at]!.metadata?.refusedCalls ?? [];
    for (const sent of names.length > 0 ? names : ["(unnamed)"]) {
      const tool = owed(sent, at);
      if (tool !== undefined) {
        add(`the \`${tool}\` call made on the answer turn did not run (tools were withheld), so its action is not done`, "refused-answer-turn", "evidence");
      }
    }
  }
  steps.forEach((s, at) => {
    const r = s.metadata?.observationResult;
    if (s.type !== "observation" || r?.success !== false || s.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG) return;
    const tool = owed(r.toolName, at);
    if (tool !== undefined) add(`the \`${tool}\` call failed and no later \`${tool}\` call succeeded, so its action is not done`, "failed-write", "evidence");
  });
  return items;
}

/** The items that may hold a run back (declared or evidence basis): the gate's outstanding work. */
export const blockingWork = (items: readonly OpenWorkItem[]): readonly OpenWorkItem[] =>
  items.filter((i) => blocksTerminal(i.basis));

/** The items that only advise (heuristic basis): guidance on the gate record, never a reason to deny. */
export const advisoryWork = (items: readonly OpenWorkItem[]): readonly string[] =>
  items.filter((i) => !blocksTerminal(i.basis)).map((i) => i.text);
