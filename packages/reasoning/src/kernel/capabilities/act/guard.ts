/**
 * Guard pipeline for the acting phase.
 *
 * Each Guard is a pure function: (toolCall, state, input) → GuardOutcome.
 * Guards run in order; first failure short-circuits with an observation
 * injected back into the LLM context on the next turn.
 *
 * Strategies configure their own chain by passing a custom Guard[] to checkToolCall().
 */
import type { KernelState, KernelInput } from "../../../kernel/state/kernel-state.js";
import type { ToolCallSpec } from "@reactive-agents/tools";
import { isParallelBatchSafeTool, isConversationalReplyTool } from "../decide/tool-gating.js";
import { effectiveMissingRequired } from "../verify/requirement-state.js";
import { resolveScratchpadValue } from "@reactive-agents/tools";
import { META_TOOLS as META_TOOL_NAMES, isDelegationTool } from "../../../kernel/state/kernel-constants.js";
import {
  evaluateManageAgentsRepetition,
  isManageAgentsTool,
  manageAgentsTargetSignature,
  shouldBypassDuplicateReplayForManageAgents,
} from "../../utils/manage-agents-guard.js";
import { observationForAction } from "../sense/step-utils.js";
import { notRunCallIds } from "../../utils/observation-helpers.js";
import { contractOutstanding } from "../../loop/exit-gate.js";
import { deriveListedInputs, pairedOutputForInput } from "../verify/derive-inputs.js";
import { isInputRead, isTargetWritten } from "../verify/post-conditions.js";
import type { ReasoningStep } from "../../../types/index.js";
import { isThinkGuardId, repetitionBackstopCalls, type GuardId, type IterationGuardId, type ResolvedHarness, type ThinkGuardId } from "../../../harness-config.js";
import { toolResultBudget } from "../attend/tool-formatting.js";
import { FILE_WRITE_TOOLS, WORKSPACE_MUTATING_TOOLS, declaresWrite, isExecutionTool, isWorkspaceWrite } from "./workspace-writes.js";
import { isRegisteredLazyMcpTool } from "./live-tool-catalog.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export type GuardOutcome =
  | { readonly pass: true }
  | {
      readonly pass: false;
      readonly observation: string;
      /** The `guard-fired` name of the refusing guard (e.g. `repetition_guard`); act emits one event per refusal. */
      readonly guard?: string;
      /**
       * The observation replays an earlier successful result of the same call
       * (`duplicateGuard`): the call is answered, not failed, so act records it
       * as a success and the guard event as a `redirect`, not a `block`.
       */
      readonly replay?: true;
      /** Trace data the refusing guard saw (counts, threshold, target); merged into the `guard-fired` event's metadata. */
      readonly detail?: Readonly<Record<string, unknown>>;
    };

export type Guard = (
  tc: ToolCallSpec,
  state: KernelState,
  input: KernelInput,
) => GuardOutcome;

/**
 * HS-115 / Audit G-E — derive an effective required-tool list.
 *
 * When the caller declared `input.requiredTools`, that wins (explicit user intent
 * always trumps inference). Otherwise we fall back to the comprehend phase's
 * tool nominations (seeded onto `state.meta.nominatedTools` by runner.ts),
 * keeping only those at confidence ≥ 0.7 so weak signals do not block progress.
 *
 * Returns a string[] of tool names — caller-compatible with the existing
 * `input.requiredTools ?? []` shape.
 */
function effectiveRequiredTools(state: KernelState, input: KernelInput): readonly string[] {
  const declared = input.requiredTools ?? [];
  if (declared.length > 0) return declared;
  // `state.meta` is mandatory per KernelState's interface, but some tests
  // construct partial states; defend with optional-chain so the fallback path
  // is a strict superset of "no requiredTools declared".
  const nominated = state.meta?.nominatedTools ?? [];
  if (nominated.length === 0) return [];
  return nominated.filter((n) => n.confidence >= 0.7).map((n) => n.name);
}

/**
 * The action steps that record calls which actually ran. A call the tool gate
 * refused or a guard blocked is an action step too (`blockedCallSteps`), but
 * it never executed, so it is not a prior call. Counting it replaced the first
 * real read of a target with "You have already called file-read 13 times"
 * (trace 01M6Q2W4XTCW: every prior "call" of those targets was a gate refusal).
 */
function ranActions(steps: readonly ReasoningStep[]): ReadonlyArray<{ readonly step: ReasoningStep; readonly index: number }> {
  const notRun = notRunCallIds(steps);
  const out: Array<{ readonly step: ReasoningStep; readonly index: number }> = [];
  steps.forEach((step, index) => {
    if (step.type !== "action") return;
    const id = (step.metadata?.toolCall as { id?: unknown } | undefined)?.id;
    if (typeof id === "string" && notRun.has(id)) return;
    out.push({ step, index });
  });
  return out;
}

function buildActionToolCallCounts(state: KernelState): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const { step } of ranActions(state.steps)) {
    const toolName = (step.metadata?.toolCall as { name?: string } | undefined)?.name;
    if (!toolName) continue;
    counts[toolName] = (counts[toolName] ?? 0) + 1;
  }
  return counts;
}

/**
 * The model's most recent call to `tc`'s TARGET: the last call to the same tool
 * with the same target signature, or the last call to the tool when `tc` has no
 * recognised target. Reports whether its observation FAILED, the argument
 * signature of that call, and whether new evidence arrived after it
 * (`superseded`: a later call to another non-meta tool succeeded). Used to
 * recognise a correction — a call whose arguments DIFFER from a just-failed or
 * superseded one is the model adapting to feedback, i.e. progress, not blind
 * repetition. Returns null when no such call ran.
 *
 * Keyed on the target, not the tool (N2, trace 01M6RTNDZCRZCR2RZBDPXWWEET):
 * a failed write of by-region.json followed by a successful write of report.md
 * made the last call to the TOOL a success, which blocked the corrected rewrite.
 */
function lastCallToTarget(
  state: KernelState,
  tc: ToolCallSpec,
): { readonly failed: boolean; readonly superseded: boolean; readonly args: unknown; readonly argsJson: string } | null {
  const target = targetSignature(tc.name, tc.arguments as Record<string, unknown> | undefined);
  const ran = ranActions(state.steps);
  for (let r = ran.length - 1; r >= 0; r--) {
    const { step, index: i } = ran[r]!;
    const stepTc = step.metadata?.toolCall as { name?: string; arguments?: Record<string, unknown> } | undefined;
    if (stepTc?.name !== tc.name) continue;
    if (target !== undefined && targetSignature(tc.name, stepTc.arguments) !== target) continue;
    const next = observationForAction(state.steps, i);
    const failed = isFailedObservation(next);
    const superseded = ran.slice(r + 1).some(({ step: later, index: j }) => {
      const name = (later.metadata?.toolCall as { name?: string } | undefined)?.name;
      if (!name || name === tc.name || META_TOOL_NAMES.has(name)) return false;
      return observationForAction(state.steps, j)?.metadata?.observationResult?.success === true;
    });
    const args = stepTc.arguments ?? {};
    return { failed, superseded, args, argsJson: JSON.stringify(args) };
  }
  return null;
}

/**
 * Candidate argument keys identifying WHAT a call targets (file path, URL,
 * resource id). Used to tell "3 calls to file-write, 3 different files" (not
 * repetition) apart from "3 calls to file-write, same path" (actually stuck).
 */
const TARGET_ARG_KEYS = ["path", "file", "target", "url", "id", "command"] as const;

/**
 * True when `tc`'s target argument (path/file/target/url/id) differs from
 * every PRIOR call to the same tool. Root fix for the 2026-08-15 rw-7 finding:
 * `repetitionGuard`'s ceiling of 2 for non-parallel-safe tools blocked a 3rd
 * `file-write` call on a task that legitimately required fixing 3 separate
 * source files — the guard counted calls by tool name alone, with no notion
 * of "different target = different unit of work". A tool call carrying no
 * recognized target-ish argument (targetKey undefined) is conservatively
 * treated as NOT distinct, preserving prior behavior for tools this doesn't
 * apply to.
 */
/** For a `command`-shaped arg (a full CLI invocation string), the "target"
 *  that matters is the subcommand (`repo view` vs `repo log`), not the whole
 *  string — two calls varying only their trailing positional/flag args (e.g.
 *  `keep notes get x` vs `keep notes get y`) are the SAME unit of work, not
 *  distinct targets, and must still hit the repetition ceiling. `shell-execute`
 *  is the exception: its whole command (leading `cd <dir> &&` stripped) is the
 *  target. */
function commandTargetValue(toolName: string, key: string, value: string): string {
  if (key !== "command") return value;
  const command = stripLeadingCd(value.trim().replace(/\s+/g, " "));
  // A shell command is a whole program, not one CLI's subcommand: `cd /proj &&
  // npm run typecheck` and `cd /proj && npx vite build` are different work.
  // Keying it by its first two tokens made every `cd <dir> && ...` one target
  // and refused build/check commands mid-task (qwen4 runs 01M944NA6E4K7SHCGR86P7MJV8,
  // 01M94MFFH1JD5776P8D9YW0XMR).
  if (toolName === "shell-execute") return command;
  return command.split(" ").slice(0, 2).join(" ");
}

/** A leading `cd <dir> &&` / `cd <dir>;` only sets the directory; the work is what follows. */
const LEADING_CD = /^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/;

function stripLeadingCd(command: string): string {
  let rest = command;
  while (LEADING_CD.test(rest)) rest = rest.replace(LEADING_CD, "");
  return rest === "" ? command : rest;
}

/**
 * `file-edit`'s canonical use case is SEVERAL edits to the SAME file — its
 * target key (`path`) is deliberately identical across calls, so the generic
 * single-key signature below would treat every edit past the 2nd as
 * repetition and nudge the model toward `file-write` (a full overwrite),
 * exactly what the tool exists to avoid. Two edits to different regions of
 * the same file are genuinely different units of work, so `file-edit`'s
 * target signature is `path + oldText` combined — same file, different
 * region, counts as distinct; same file, same region (a genuine unproductive
 * repeat) still collapses to one signature and is still blocked.
 */
function targetSignature(toolName: string, args: Record<string, unknown> | undefined): string | undefined {
  if (isManageAgentsTool(toolName)) {
    return manageAgentsTargetSignature(args);
  }
  if (toolName === "file-edit") {
    const path = args?.path;
    const oldText = args?.oldText;
    if (typeof path !== "string" || typeof oldText !== "string") return undefined;
    return `${path} ${oldText}`;
  }
  const targetKey = TARGET_ARG_KEYS.find((k) => typeof args?.[k] === "string");
  if (!targetKey) return undefined;
  return commandTargetValue(toolName, targetKey, args![targetKey] as string);
}

function hasDistinctTarget(tc: ToolCallSpec, state: KernelState): boolean {
  const args = tc.arguments as Record<string, unknown> | undefined;
  const targetValue = targetSignature(tc.name, args);
  if (targetValue === undefined) return false;
  for (const { step } of ranActions(state.steps)) {
    const stepTc = step.metadata?.toolCall as
      | { name?: string; arguments?: Record<string, unknown> }
      | undefined;
    if (stepTc?.name !== tc.name) continue;
    const stepValue = targetSignature(tc.name, stepTc.arguments);
    if (stepValue !== undefined && stepValue === targetValue) {
      return false;
    }
  }
  return true;
}

/**
 * Canonical form of a tool-call argument value: object keys sorted, string
 * values trimmed with whitespace runs collapsed. Two calls whose canonical
 * forms are equal are the same call; anything else is a different unit of work.
 */
function canonicalizeArgs(value: unknown): unknown {
  if (typeof value === "string") return value.trim().replace(/\s+/g, " ");
  if (Array.isArray(value)) return value.map(canonicalizeArgs);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonicalizeArgs((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

/**
 * Repetition boundary (plan 2026-10-28 Task 6): true when `tc`'s canonicalized
 * FULL arguments differ from every prior call to the same tool. Calls with no
 * arguments are conservatively NOT distinct. Whether a distinct call may run is
 * decided by {@link distinctArgumentsEligible} and the tool's information yield.
 */
function hasDistinctArguments(tc: ToolCallSpec, state: KernelState): boolean {
  const args = tc.arguments as Record<string, unknown> | undefined;
  if (!args || Object.keys(args).length === 0) return false;
  const sig = JSON.stringify(canonicalizeArgs(args));
  for (const { step } of ranActions(state.steps)) {
    const stepTc = step.metadata?.toolCall as { name?: string; arguments?: unknown } | undefined;
    if (stepTc?.name !== tc.name) continue;
    if (JSON.stringify(canonicalizeArgs(stepTc.arguments ?? {})) === sig) return false;
  }
  return true;
}


const NON_ZERO_EXIT_RE = /\[exit code ([1-9]\d*)\]/;
function isFailedObservation(obs: ReasoningStep | undefined): boolean {
  if (obs?.type !== "observation") return false;
  if (obs.metadata?.observationResult?.success === false) return true;
  return typeof obs.content === "string" && NON_ZERO_EXIT_RE.test(obs.content);
}

/** Canonical identity of one call: tool name plus canonical arguments. */
const callSignature = (name: string, args: unknown): string => {
  if (name === "shell-execute" && args !== null && typeof args === "object" && !Array.isArray(args)) {
    const { label: _label, ...rest } = args as Record<string, unknown>;
    return JSON.stringify({ tool: name, args: canonicalizeArgs(rest) });
  }
  return JSON.stringify({ tool: name, args: canonicalizeArgs(args ?? {}) });
};

/** The latest ran call identical to `tc` (canonical arguments) that succeeded, with its result. */
function latestSucceededIdentical(
  tc: ToolCallSpec,
  state: KernelState,
): { readonly obs: ReasoningStep; readonly index: number } | undefined {
  const sig = callSignature(tc.name, tc.arguments);
  let found: { readonly obs: ReasoningStep; readonly index: number } | undefined;
  for (const { step, index } of ranActions(state.steps)) {
    const stepTc = step.metadata?.toolCall as { name: string; arguments: unknown } | undefined;
    if (!stepTc || callSignature(stepTc.name, stepTc.arguments) !== sig) continue;
    const obs = observationForAction(state.steps, index);
    // Latest match wins: its epoch is the one a mutation can have ended.
    if (obs?.metadata?.observationResult?.success === true && !isFailedObservation(obs)) found = { obs, index };
  }
  return found;
}

/**
 * Whether distinct full arguments can make a repeated call new work. Untargeted
 * tools (`inventory_lookup({sku})`, `web-search({query})`) qualify. A targeted
 * tool qualifies only when it is read-only and its target is not a `command`
 * string: re-writing one file with a new payload, or a CLI call varying only its
 * trailing args, stays governed by {@link hasDistinctTarget}. A read-only query
 * on the same url/id with different parameters is a different query.
 */
function distinctArgumentsEligible(tc: ToolCallSpec, input: KernelInput): boolean {
  const args = tc.arguments as Record<string, unknown> | undefined;
  if (targetSignature(tc.name, args) === undefined) return true;
  if (WORKSPACE_MUTATING_TOOLS.has(tc.name) || declaresWrite(input, tc.name)) return false;
  if (isConversationalReplyTool(tc.name)) return false;
  return typeof args?.command !== "string";
}

/** Consecutive no-new-information results after which a tool counts as no longer yielding. */
const NO_YIELD_STREAK = 2;
/**
 * Hard backstop on the distinct-arguments pass: once a tool has run
 * `max(threshold, repetitionBackstopCalls(harness, maxIterations, callsPerIteration))`
 * times (default `ceil(maxIterations * 0.75)` iterations of `maxBatchSize` calls
 * for a parallel-safe tool, of 1 call otherwise), distinct arguments no longer exempt
 * it, however much it still yields. Configured by `HarnessConfig.repetitionBackstop`.
 */
const DEFAULT_MAX_ITERATIONS = 10;

/** Result text that carries no information (after trim + whitespace collapse). */
const EMPTY_RESULT = /^(?:\[\s?\]|\{\s?\}|null|undefined|none|n\/a|no results?(?: found)?\.?|0 results?\.?)?$/i;

/** What one prior ran call of a tool returned, for the information-yield rule. */
interface ResultYield {
  /** False: failed, empty, or a repeat of an earlier result of the same tool. Undefined: no observation recorded. */
  readonly yielded: boolean | undefined;
  /** Normalized result text; absent with no observation. */
  readonly text?: string;
  /** Scratchpad key of the result, used to attribute a stalled requirement's truncated refs. */
  readonly storedKey?: string;
}

/** One {@link ResultYield} per prior ran call of `toolName`, in order. */
function resultHistory(state: KernelState, toolName: string): readonly ResultYield[] {
  const seen = new Set<string>();
  const out: ResultYield[] = [];
  for (const { step, index } of ranActions(state.steps)) {
    if ((step.metadata?.toolCall as { name?: string } | undefined)?.name !== toolName) continue;
    const obs = observationForAction(state.steps, index);
    if (obs === undefined || typeof obs.content !== "string") {
      out.push({ yielded: undefined });
      continue;
    }
    // A failed call is not an empty or repeated result: it carries a correction
    // signal, not "nothing new". It stays out of the no-yield streak.
    if (isFailedObservation(obs)) continue;
    const text = obs.content.trim().replace(/\s+/g, " ");
    const yielded = !EMPTY_RESULT.test(text) && !seen.has(text);
    seen.add(text);
    const storedKey = obs.metadata?.storedKey;
    out.push(typeof storedKey === "string" ? { yielded, text, storedKey } : { yielded, text });
  }
  return out;
}

/**
 * True when the tool stopped producing new information: its last
 * {@link NO_YIELD_STREAK} results added none, or 2+ observed results were all
 * the same text (varying a no-op argument while the result never changes).
 * An unknown result (no observation) never counts as "no new information".
 */
function stoppedYielding(history: readonly ResultYield[]): boolean {
  const observed = history.flatMap((h) => (h.text === undefined ? [] : [h.text]));
  if (observed.length >= 2 && new Set(observed).size === 1) return true;
  if (history.length < NO_YIELD_STREAK) return false;
  return history.slice(-NO_YIELD_STREAK).every((h) => h.yielded === false);
}

/**
 * Identical sends of a call that failed every time, after which the repetition
 * guard refuses the next one. Below it a resend is recovery (the model is
 * correcting arguments), not repetition; the iteration cap and loop detector
 * still bound a fail/correct loop with changing arguments.
 */
const FAILED_RESEND_LIMIT = 2;
/** Longest error excerpt a failed-call refusal quotes. */
const ERROR_EXCERPT_MAX = 200;

/** What a tool's failed ran calls look like next to the call being checked. */
interface FailedCalls {
  /** Ran calls of the tool whose result was a failure. */
  readonly failed: number;
  /** Ran calls identical to `tc` (canonical arguments) that failed. */
  readonly identicalFailed: number;
  /** Ran calls identical to `tc` (canonical arguments), whatever their outcome. */
  readonly identicalRan: number;
  /** Result text of the latest identical failed call. */
  readonly lastIdenticalError?: string;
}

function failedCallsOf(tc: ToolCallSpec, state: KernelState): FailedCalls {
  const sig = callSignature(tc.name, tc.arguments);
  let failed = 0;
  let identicalFailed = 0;
  let identicalRan = 0;
  let lastIdenticalError: string | undefined;
  for (const { step, index } of ranActions(state.steps)) {
    const stepTc = step.metadata?.toolCall as { name?: string; arguments?: unknown } | undefined;
    if (stepTc?.name !== tc.name) continue;
    const obs = observationForAction(state.steps, index);
    const identical = callSignature(stepTc.name, stepTc.arguments) === sig;
    if (identical) identicalRan++;
    if (!obs || !isFailedObservation(obs)) continue;
    failed++;
    if (!identical) continue;
    identicalFailed++;
    lastIdenticalError = typeof obs.content === "string" ? obs.content : undefined;
  }
  return lastIdenticalError === undefined
    ? { failed, identicalFailed, identicalRan }
    : { failed, identicalFailed, identicalRan, lastIdenticalError };
}

/**
 * Refusal of an identical resend of a call that failed. It says the call failed,
 * quotes the start of its error and tells the model to change the arguments the
 * way the error says; it never points at a final answer. The leading count
 * sentence keeps its shape (trace attribution parses it). `sends` counts every
 * identical call that ran; "every one failed" is said only when that is true,
 * else the failure count is named (some identical calls succeeded).
 */
function failedResendRefusal(tc: ToolCallSpec, sends: number, failedSends: number, error: string | undefined, detail: Readonly<Record<string, unknown>>): GuardOutcome {
  const outcome = failedSends >= sends ? "every one failed" : `${failedSends} of them failed`;
  const excerpt = (error ?? "").trim().replace(/\s+/g, " ");
  const quoted = excerpt === ""
    ? ""
    : ` It failed with: "${excerpt.length > ERROR_EXCERPT_MAX ? `${excerpt.slice(0, ERROR_EXCERPT_MAX)}…` : excerpt}".`;
  return {
    pass: false,
    guard: "repetition_guard",
    observation: `⚠️ You have already called ${tc.name} ${sends} times with these exact arguments, and ${outcome}.${quoted} Resending them will fail the same way: change the arguments as the error says, or use a different approach.`,
    detail: { ...detail, failedResend: true },
  };
}

// ─── Individual Guards ────────────────────────────────────────────────────────

/** Blocks tools explicitly listed in input.blockedTools. */
export const blockedGuard: Guard = (tc, _state, input) => {
  const isBlocked = input.blockedTools?.includes(tc.name) ?? false;
  if (isBlocked) {
    return {
      pass: false,
      guard: "blocked_guard",
      observation: `⚠️ BLOCKED: ${tc.name} already executed successfully in a prior pass.`,
    };
  }
  return { pass: true };
};

/** Blocks calls to tools not present in the current tool schema set. */
export const availableToolGuard: Guard = (tc, _state, input) => {
  if (META_TOOL_NAMES.has(tc.name) || isDelegationTool(tc.name)) return { pass: true };

  const knownToolNames = new Set(
    (input.allToolSchemas ?? input.availableToolSchemas ?? []).map((schema) => schema.name),
  );
  if (knownToolNames.has(tc.name) || isRegisteredLazyMcpTool(tc.name, input)) return { pass: true };

  // Always name the ACTUAL available tools rather than narrowing to a
  // search/fetch-named subset whenever one happens to exist — see the
  // matching fix + live-QA repro note in tool-execution.ts's ToolNotFoundError
  // catch branch, the same heuristic duplicated here.
  const suggestion = `Available tools include: ${[...knownToolNames].slice(0, 5).join(", ")}.`;

  return {
    pass: false,
    guard: "available_tool_guard",
    observation: `Tool "${tc.name}" is not available in this run. ${suggestion} Use EXACT tool names from the tool list.`,
  };
};

/** True when a workspace write (`isWorkspaceWrite`, workspace-writes.ts) ran and succeeded after step `afterIdx`. */
function mutatedSince(state: KernelState, input: KernelInput, afterIdx: number): boolean {
  return ranActions(state.steps).some(({ step, index }) => {
    if (index <= afterIdx) return false;
    const name = (step.metadata?.toolCall as { name?: string } | undefined)?.name;
    if (!name || !isWorkspaceWrite(input, name)) return false;
    return observationForAction(state.steps, index)?.metadata?.observationResult?.success === true;
  });
}

/**
 * True when `tc` is an execution call (shell / code) identical to one that ran
 * (any outcome) and a file write succeeded after the latest such run: the model
 * changed the workspace and re-runs its check, the fix-and-verify loop. Only a
 * file write counts: another shell command in between does not, so alternating
 * identical commands with no edit stays refused (qwen4 run 01M944NA6E4K7SHCGR86P7MJV8:
 * `npm run typecheck` after two file-edits was refused).
 */
function verificationRerun(tc: ToolCallSpec, state: KernelState): boolean {
  if (!isExecutionTool(tc.name)) return false;
  const sig = callSignature(tc.name, tc.arguments);
  let latest = -1;
  for (const { step, index } of ranActions(state.steps)) {
    const stepTc = step.metadata?.toolCall as { name?: string; arguments?: unknown } | undefined;
    if (stepTc?.name === tc.name && callSignature(stepTc.name, stepTc.arguments) === sig) latest = index;
  }
  if (latest < 0) return false;
  return ranActions(state.steps).some(({ step, index }) => {
    if (index <= latest) return false;
    const name = (step.metadata?.toolCall as { name?: string } | undefined)?.name;
    if (!name || !FILE_WRITE_TOOLS.has(name)) return false;
    return observationForAction(state.steps, index)?.metadata?.observationResult?.success === true;
  });
}

/** Opens the note a duplicate refusal appends; the refusal-refund seam reads it back. */
export const DUPLICATE_REFUSAL_TAG = "Already done — do NOT repeat.";

/**
 * Answers an exact repeat of a tool+arguments pair that already succeeded with
 * that earlier result (a cached replay, marked `replay`), instead of running it.
 */
export const duplicateGuard: Guard = (tc, state, input) => {
  // Canonical args (sorted keys, collapsed whitespace): gemini re-sent a call
  // with its keys in another order and it missed this guard, so the repetition
  // guard refused it with no data (owner trace 01M7SZPWPNY8, seq 1356 = 1267).
  // The prior observation is paired to its action BY CALL ID — a parallel
  // batch records [actA, actB, obsA, obsB], so `steps[idx + 1]` would serve
  // obsA as b's "already done" result (cross-path content bleed). Only calls
  // that ran count: a guard-blocked call's answer is recorded success=true, and
  // matching it nested the note ("[Already done] [Already done]").
  const prior = latestSucceededIdentical(tc, state);
  if (prior === undefined) return { pass: true };
  // Workspace epoch: a successful mutating call after the prior result makes it
  // stale (re-running tests after writing the test file), so the call executes.
  if (mutatedSince(state, input, prior.index)) return { pass: true };
  // Live child-agent state: polling list/await while children are still running
  // (or after a spawn/stop/steer changed child lifecycle state) must run fresh
  // instead of replaying a stale "running" snapshot.
  if (isManageAgentsTool(tc.name) && shouldBypassDuplicateReplayForManageAgents(tc, state.steps, prior.index, prior.obs.content)) {
    return { pass: true };
  }
  if (tc.name === "manage-processes" && (tc.arguments as { action?: unknown } | undefined)?.action === "list") {
    return { pass: true };
  }
  return replayOutcome(tc, state, input, prior, "duplicate_guard");
};

/**
 * The cached replay of an earlier successful identical call: its result (the
 * full stored copy when it was compacted) plus the `Already done` note naming
 * the work still outstanding. Only replayed while the workspace is unchanged
 * since that result (both callers run the call fresh after a write). Shared by
 * `duplicateGuard` and the repetition guard's identical-repeat path (one home
 * for the replay).
 */
function replayOutcome(
  tc: ToolCallSpec,
  state: KernelState,
  input: KernelInput,
  prior: { readonly obs: ReasoningStep; readonly index: number },
  guard: string,
): GuardOutcome {
  const priorObs = prior.obs;
  const priorIdx = prior.index;
  // Surface prior result with advisory — don't re-execute
  const priorObsContent = priorObs.content ?? "";
  // HS-115 anti-scaffold closure: fall back to meta.nominatedTools when caller
  // declared no requiredTools, so missing-tool hints surface even for tasks
  // that only signal requirements via keyword cues ("what's 17*29" → calculator).
  const reqTools = effectiveRequiredTools(state, input);
  const missingReq = effectiveMissingRequired(
    state.evidence,
    reqTools,
    input.requiredToolQuantities,
  );
  // With work still outstanding (an unwritten declared file, an unmet delivery
  // condition) the note names that work. It must not steer to a final answer
  // mid-task (targeted H3 at 94f0c9ea5: "Give FINAL ANSWER" with 5 of 6 files
  // unwritten). The list is the exit gate's own contract part, so the two agree.
  const outstanding = missingReq.length > 0 ? [] : contractOutstanding(state, input, state.output ?? "");
  // A listed input never read is the next item: writing an output before its
  // source was read produced wrong values (cogito h3-todo-heavy, 2026-11-19).
  const listedInputs = missingReq.length > 0 ? [] : deriveListedInputs(input.task);
  const unreadInput = listedInputs.find(({ entity }) => !isInputRead(entity, state.steps, state.ledger));
  // A read input whose paired output is unwritten leads: write it now from the
  // value just read, not another read (cogito h3-todo-heavy: out-N shifted by one).
  let pendingWrite: { readonly input: string; readonly output: string } | undefined;
  for (const { entity } of listedInputs) {
    if (!isInputRead(entity, state.steps, state.ledger)) continue;
    const output = pairedOutputForInput(input.task, entity);
    if (output !== undefined && !isTargetWritten(output, state.steps, state.ledger)) {
      pendingWrite = { input: entity, output };
      break;
    }
  }
  const unreadNote = pendingWrite !== undefined
    ? ` Write ${pendingWrite.output} now from the value you just read in ${pendingWrite.input}: do not re-read it.${unreadInput === undefined ? "" : ` Then read ${unreadInput.entity}.`}`
    : unreadInput === undefined ? "" : ` Read ${unreadInput.entity} first: it is a listed input you have not read yet.`;
  const nextHint = missingReq.length > 0
    ? `You still need to call: ${missingReq.join(", ")}. Do that now.`
    : outstanding.length > 0
      ? `Still outstanding: ${outstanding.join("; ")}. Do the next item now.${unreadNote}`
      : unreadInput !== undefined
        ? `Not done yet.${unreadNote}`
        : "Give FINAL ANSWER if all steps are complete.";
  // A cached replay, not a refusal (owner traces 01M7SZPWPNY8, 01M7T08Q64H1:
  // exact re-fetches read as "unique calls denied"). A compacted prior result
  // showed only a preview: replay its full stored copy, bounded by the window
  // like a recall read; past that bound, point at the stored key instead.
  const storedKey = priorObs.metadata?.storedKey;
  const stored = typeof storedKey === "string" ? state.scratchpad?.get(storedKey) : undefined;
  let replayed = priorObsContent;
  let storedNote = "";
  if (typeof stored === "string" && stored.length > 0) {
    const full = resolveScratchpadValue(stored);
    if (full.length <= toolResultBudget("recall", 0, input.contextProfile?.maxTokens)) replayed = full;
    else storedNote = ` The full result is stored: read it with recall("${storedKey}", full: true).`;
  }
  const replayNote = ` Already fetched at step ${priorIdx + 1}; this is that result.`;
  const dupContent = `${replayed} [${DUPLICATE_REFUSAL_TAG}${replayNote}${storedNote} ${nextHint}]`;

  return {
    pass: false,
    guard,
    observation: dupContent,
    replay: true,
  };
}

/**
 * Refuses an identical repeat (same tool, same canonical arguments) of a call
 * to a tool declared to write (`declaresWrite`) that already succeeded: the
 * repeat would make the same change twice. A distinct call (another page,
 * another message) is new work and runs. Guard no-harm audit 2026-12-02, F2:
 * this guard refused every second call to a tool whose NAME held `create`,
 * `update`, `send`, ... whatever its arguments, so a real report page after a
 * probe page, or a rename with a corrected id, never ran (mimo-v2.6 runs
 * 01M8T7MHKAE9, 01M8QV2GWRTQ). `duplicateGuard` runs first and replays an
 * identical repeat while the workspace is unchanged; this guard is reached
 * when a write since then made that replay stale.
 */
export const sideEffectGuard: Guard = (tc, state, input) => {
  // Conversational reply tools are repeatable output channels, not once-only
  // mutations — the gateway contract requires calling them more than once
  // (ack, then answer). `repetitionGuard` caps the count.
  if (isConversationalReplyTool(tc.name)) return { pass: true };
  // A workspace write repeated after the workspace changed may be needed
  // again (the epoch rule `duplicateGuard` applies); only external writes are
  // once-per-arguments.
  if (WORKSPACE_MUTATING_TOOLS.has(tc.name) || !declaresWrite(input, tc.name)) return { pass: true };
  if (latestSucceededIdentical(tc, state) === undefined) return { pass: true };
  return {
    pass: false,
    guard: "side_effect_guard",
    observation: `⚠️ ${tc.name} already ran successfully with these exact arguments, so this call would make the same change again. Call it with different arguments for a different change, or move on to the next step.`,
  };
};

/** Nudges the LLM when it keeps calling a non-meta tool that stopped producing
 *  new information. Below the review point (maxBatchSize for parallel-safe
 *  tools, 2 for sequential-only ones, raised to requiredToolQuantities) every
 *  call passes. Past it a call passes on a new target, or on distinct arguments
 *  while the tool's last 2 results were not all empty / failed / repeats (up to
 *  a backstop of max(review point, ceil(maxIterations * 0.75) iterations' worth
 *  of calls: maxBatchSize per iteration for parallel-safe tools; maxIterations
 *  is the run's budget, `meta.runMaxIterations` when a strategy set it), set by
 *  `HarnessConfig.repetitionBackstop`), or as a
 *  correction of a failed or superseded call. */
export const repetitionGuard: Guard = (tc, state, input) => {
  if (state.meta?.approvalBypass === true) return { pass: true };
  if (META_TOOL_NAMES.has(tc.name)) return { pass: true };
  if (isDelegationTool(tc.name)) return { pass: true };
  // Re-running a check after a file write is verification, not repetition. It
  // comes before the failed-resend backstop: a typecheck that failed, then an
  // edit, then the same typecheck is the fix-and-verify loop.
  if (verificationRerun(tc, state)) return { pass: true };

  // A failed call is a failed attempt, not a repeat: it neither counts toward the
  // ceiling nor feeds the no-yield streak (`resultHistory`), so a model correcting
  // arguments after errors is never nudged toward a final answer. An identical
  // call that failed FAILED_RESEND_LIMIT times is the hard backstop.
  const failures = failedCallsOf(tc, state);
  const actionCounts = buildActionToolCallCounts(state);
  const priorCallsOfSameTool = (actionCounts[tc.name] ?? 0) - failures.failed;
  if (failures.identicalFailed >= FAILED_RESEND_LIMIT) {
    return failedResendRefusal(tc, failures.identicalRan, failures.identicalFailed, failures.lastIdenticalError, {
      priorCalls: priorCallsOfSameTool,
      identicalFailed: failures.identicalFailed,
    });
  }

  // `manage-agents` supervises live asynchronous child runs: distinct
  // `(action, id)` targets, multi-child orchestration, and active polling follow
  // lifecycle-aware limits instead of the static-read information-yield ceiling.
  if (isManageAgentsTool(tc.name)) {
    return evaluateManageAgentsRepetition(tc, state.steps, priorCallsOfSameTool);
  }

  // requiredToolQuantities[tool] is a FLOOR (min calls required by the task).
  // The repetition-guard threshold is a CEILING (max before nudging).
  // For parallel-safe tools the ceiling is always at least maxBatchSize;
  // for sequential-only tools it's at least 2.
  // We take max(floor, default-ceiling) so a low minCalls value never
  // shrinks the allowed call window for parallel-safe tools.
  const quantityLimit = input.requiredToolQuantities?.[tc.name] ?? 0;
  const maxBatchSize = input.nextMovesPlanning?.maxBatchSize ?? 4;
  const defaultCeiling = isParallelBatchSafeTool(tc.name) ? maxBatchSize : 2;
  const threshold = Math.max(quantityLimit, defaultCeiling);
  if (priorCallsOfSameTool < threshold) return { pass: true };

  // Distinct-target carve-out: a call to a new file/URL/resource is a new
  // unit of work, not repetition of the ceiling-triggering pattern.
  if (hasDistinctTarget(tc, state)) return { pass: true };

  // FM-16 layer D-guard: don't force a stop while escalation (FM-17 layer 3)
  // hasn't exhausted its widened budget yet — the model may not have actually
  // SEEN enough of the prior results to know it's done. Reads `stallCount`,
  // which is deliberately the CURRENT-stall signal: it resets on any clean
  // iteration, because the question this guard asks is "is the run stalling
  // RIGHT NOW".
  //
  // NOTE: that is a DIFFERENT clock from the projector's render escalation,
  // which keys on `RequirementProgress.refEscalation` — a monotonic per-ref
  // level that never resets (assess.ts, finding I2). The two share a numeric
  // ceiling of 4 but NOT a meaning: `MAX_ESCALATION_LEVEL` bounds render COST
  // per ref; `ESCALATION_EXHAUSTED` gates a CONTROL action. A ref can sit at a
  // fully-widened 7x budget while `stallCount` is 0 — correctly so, because a
  // clean iteration means the model just saw something it had not seen before.
  const ESCALATION_EXHAUSTED = 4;
  const stalledRequirement = [...(state.meta?.assessment?.requirementProgress ?? new Map())]
    .find(([, p]) => p.stallCount > 0);
  if (stalledRequirement && stalledRequirement[1].stallCount < ESCALATION_EXHAUSTED) {
    return { pass: true };
  }

  // Information-yield boundary: repetition means the tool stopped producing new
  // information, not that its name was seen N times (owner repro: five umami
  // get_website_metrics calls with distinct `type` args, each a new ranking, were
  // refused at the 5th). Distinct canonical arguments run while the tool's last
  // NO_YIELD_STREAK results were not all empty / failed / repeats, up to a hard
  // backstop. An exhausted stall no longer suppresses this pass for every tool:
  // a tool feeding the stall is stopped by the same yield rule, and only it gets
  // the stall suffix below.
  const history = resultHistory(state, tc.name);
  const noNewInformation = stoppedYielding(history);
  // The RUN's budget sizes the backstop, not one pass's share: direct's 3
  // iterations or a reflexion pass's 4 capped a non-parallel-safe tool at 3
  // distinct calls (QA N1, 2026-11-19). A strategy pass carries the run budget
  // (`runMaxIterations`); a single-pass run's own cap is its budget.
  const maxIterations = state.meta?.runMaxIterations ?? state.meta?.maxIterations ?? input.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  // The fraction counts iterations: a parallel-safe tool may batch maxBatchSize calls in each.
  const callsPerIteration = isParallelBatchSafeTool(tc.name) ? maxBatchSize : 1;
  const backstop = Math.max(threshold, repetitionBackstopCalls(input.harness, maxIterations, callsPerIteration));
  if (
    priorCallsOfSameTool < backstop &&
    !noNewInformation &&
    distinctArgumentsEligible(tc, input) &&
    hasDistinctArguments(tc, state)
  ) {
    return { pass: true };
  }
  const refEscalation: ReadonlyMap<string, number> | undefined = stalledRequirement?.[1].refEscalation;
  // No ref data (the stall cannot be attributed) keeps the prior reading: it feeds every tool.
  const feedsStall = stalledRequirement !== undefined &&
    (refEscalation === undefined || history.some((h) => h.storedKey !== undefined && refEscalation.has(h.storedKey)));

  // Converging-retry carve-out (root fix 2026-08-06). A call that ADAPTS to a
  // prior failure — distinct arguments after the tool's last call failed — is
  // progress, not repetition. This is the natural schema→attempt→correct loop
  // that schema-driven CLI / API tools require (e.g. gws-cli: `schema` →
  // `create --json <wrong>` → validation error → `create --json <fixed>`).
  // Counting by tool NAME alone blocked the corrective call and forced a
  // premature, often FABRICATED, final answer (the side-effect never ran).
  // `duplicateGuard` still blocks identical-args re-calls, and the loop
  // detector's "N same-tool calls with no successful observation" pattern +
  // the iteration cap bound an endless fail/correct loop.
  const last = lastCallToTarget(state, tc);
  if (last?.failed && last.argsJson !== JSON.stringify(tc.arguments ?? {})) {
    return { pass: true };
  }

  // Superseded-write carve-out (N2, trace 01M6RR36CXEAE3C9F031D5KKN0). A blind
  // batch wrote out-2.txt = 34; the model then read notes-2.txt and rewrote it
  // with 84, and that corrective rewrite was blocked. Same target with different
  // content counts as a correction only when new evidence arrived after the last
  // write to that target. Rewriting with no read in between is still blocked.
  // It applies under an exhausted stalled requirement too: a rewrite is a
  // correction, not another lookup. Sequential-only targeted tools only (the
  // scope of the distinct-arguments carve-out above).
  if (
    last?.superseded &&
    !isParallelBatchSafeTool(tc.name) &&
    targetSignature(tc.name, tc.arguments as Record<string, unknown> | undefined) !== undefined &&
    JSON.stringify(canonicalizeArgs(last.args)) !== JSON.stringify(canonicalizeArgs(tc.arguments ?? {}))
  ) {
    return { pass: true };
  }

  // Identical-repeat replay (guard no-harm audit 2026-12-02, F3, cogito run
  // 01M8TG3D0B1DD7): an identical re-read of notes-4.txt came after a write to
  // out-3.txt, so `duplicateGuard` (workspace epoch) let it through and this
  // guard refused it with no data; the model re-sent it and the run hit its
  // iteration cap with two files unwritten. A call identical to one that
  // succeeded is answered with that result, marked as possibly out of date,
  // never refused empty. Writes are excluded: replaying "written" for a write
  // that must run again would claim work that did not happen.
  // A workspace write after that result makes it stale, so the call runs fresh
  // (the epoch rule `duplicateGuard` applies). Replaying it served a file-read
  // of src/agent.ts its pre-edit content after a successful file-edit, and the
  // model redid the edit (qwen4 run 01M94N20KBZXPEPF9SWPAXRF0A, iterations 6-9).
  if (!WORKSPACE_MUTATING_TOOLS.has(tc.name) && !declaresWrite(input, tc.name)) {
    const prior = latestSucceededIdentical(tc, state);
    if (prior !== undefined) {
      if (mutatedSince(state, input, prior.index)) return { pass: true };
      return replayOutcome(tc, state, input, prior, "repetition_guard");
    }
  }

  // Blocked while an identical call earlier FAILED (the tool also succeeded
  // enough times to hit the ceiling): say the call failed and quote its error.
  if (failures.identicalFailed > 0) {
    return failedResendRefusal(tc, failures.identicalRan, failures.identicalFailed, failures.lastIdenticalError, {
      priorCalls: priorCallsOfSameTool,
      threshold,
      backstop,
      noNewInformation,
      identicalFailed: failures.identicalFailed,
    });
  }

  // Build missing-tools hint with N/M count progress when quantities are known.
  // HS-115 anti-scaffold closure: same nominator-fallback path as duplicateGuard.
  const reqTools = effectiveRequiredTools(state, input);
  const quantities = input.requiredToolQuantities ?? {};
  const successfulCounts = state.evidence.successfulCounts;
  const missingRequired = effectiveMissingRequired(
    state.evidence,
    reqTools,
    quantities,
  );
  const missingHint = missingRequired.length > 0
    ? ` You still need to call: ${missingRequired.map((t) => {
        const needed = quantities[t];
        if (!needed || needed <= 1) return t;
        const actual = successfulCounts[t] ?? 0;
        return `${t} (${actual}/${needed} calls done)`;
      }).join(", ")}. Do that now instead of repeating ${tc.name}.`
    : isExecutionTool(tc.name)
      // A refused build/check command is mid-task work: name the way on, not
      // a final answer (qwen4 runs 01M944NA6E4K7SHCGR86P7MJV8, 01M94MFFH1JD5776P8D9YW0XMR).
      ? " Run a different command, or change a file first and then re-run this one."
      : " Use final-answer if you already have what you need; otherwise try a different tool or different arguments.";
  const stallSuffix = stalledRequirement && feedsStall
    ? ` The harness has shown you everything it has on requirement "${stalledRequirement[0]}"; this line of evidence is exhausted.`
    : "";
  const yieldNote = noNewInformation ? ` Its last ${NO_YIELD_STREAK} results added no new information.` : "";
  // The refusal names what was repeated (guard no-harm audit 2026-12-02 / F5,
  // c8 run 01M8V79VPYMZQFK1YSK1282VHX): "called file-write 6 times. Stop
  // repeating this tool" counted six writes to six files and told the model to
  // stop a tool whose other targets still run. A targeted call names its
  // target, how many of the tool's calls hit it, and the step where these
  // exact arguments ran; the leading count sentence keeps its shape (trace
  // attribution parses it).
  const repeat = repeatedTarget(tc, state);
  const repeatNote = repeat === undefined
    ? " Stop repeating this tool."
    : ` ${repeat.targetCalls} of them were on ${repeat.label}${repeat.identicalStep === undefined ? "" : `, with these exact arguments at step ${repeat.identicalStep}`}. Stop repeating this call; a ${tc.name} call on a target it has not used yet still runs.`;
  const nudge = `⚠️ You have already called ${tc.name} ${priorCallsOfSameTool} times.${repeatNote}${yieldNote}${missingHint}${stallSuffix}`;

  return {
    pass: false,
    guard: "repetition_guard",
    observation: nudge,
    // Trace data for the `guard-fired` event: what the count rule saw.
    detail: {
      priorCalls: priorCallsOfSameTool,
      threshold,
      backstop,
      noNewInformation,
      ...(repeat === undefined ? {} : { target: repeat.label, targetCalls: repeat.targetCalls }),
      ...(repeat?.identicalStep === undefined ? {} : { identicalStep: repeat.identicalStep }),
    },
  };
};

/** Longest target label a repetition refusal quotes. */
const TARGET_LABEL_MAX = 80;

/**
 * The target a refused repeat hit: its label (the `path` for `file-edit`, else
 * the target signature), how many ran calls of the tool hit it, and the
 * 1-based step of the latest ran call with identical canonical arguments.
 * Undefined for a call with no recognised target.
 */
function repeatedTarget(
  tc: ToolCallSpec,
  state: KernelState,
): { readonly label: string; readonly targetCalls: number; readonly identicalStep?: number } | undefined {
  const args = tc.arguments as Record<string, unknown> | undefined;
  const target = targetSignature(tc.name, args);
  if (target === undefined) return undefined;
  const sig = callSignature(tc.name, tc.arguments);
  let targetCalls = 0;
  let identicalStep: number | undefined;
  for (const { step, index } of ranActions(state.steps)) {
    const stepTc = step.metadata?.toolCall as { name?: string; arguments?: Record<string, unknown> } | undefined;
    if (stepTc?.name !== tc.name || targetSignature(tc.name, stepTc.arguments) !== target) continue;
    targetCalls++;
    if (callSignature(stepTc.name, stepTc.arguments) === sig) identicalStep = index + 1;
  }
  const raw = tc.name === "file-edit" && typeof args?.path === "string" ? args.path : target;
  const label = raw.length > TARGET_LABEL_MAX ? `${raw.slice(0, TARGET_LABEL_MAX)}…` : raw;
  return identicalStep === undefined ? { label, targetCalls } : { label, targetCalls, identicalStep };
}

// ─── Default Pipeline ─────────────────────────────────────────────────────────

/**
 * Default guard chain used by the standard ReAct kernel.
 *
 * Two guards were removed on 2026-12-02 after 0 fires in 5,717 recorded runs
 * (mechanism audit, cleanup item 6). The meta-tool repeat guard could not see
 * brief/pulse/todo: act answers those before this chain runs, and the count
 * resets whenever a call runs. The
 * unconsumed-evidence guard matched only `final-answer`, which act's exit-gate
 * branch also handles before this chain. Unconsumed evidence is still
 * redirected at the exit gate (decide/termination-signals.ts).
 */
export const defaultGuards: Guard[] = [
  blockedGuard,
  availableToolGuard,
  duplicateGuard,
  sideEffectGuard,
  repetitionGuard,
];

/**
 * Each default guard under its `guard-fired` id (`GUARD_IDS`, harness-config.ts).
 * `write_before_read_guard` is round-level, not in this chain: it reads its own
 * switch (act/batch-read-first.ts `withRoundReadFirst`).
 */
const GUARD_BY_ID: Readonly<Record<Exclude<GuardId, "write_before_read_guard" | IterationGuardId | ThinkGuardId>, Guard>> = {
  blocked_guard: blockedGuard,
  available_tool_guard: availableToolGuard,
  duplicate_guard: duplicateGuard,
  side_effect_guard: sideEffectGuard,
  repetition_guard: repetitionGuard,
};

/**
 * The guard chain act runs for a harness: `defaultGuards` itself when no guard
 * is disabled (the default path), else the default chain without the guards
 * named in `harness.disabledGuards`, order kept.
 */
export function activeGuards(harness: Pick<ResolvedHarness, "disabledGuards"> | undefined): Guard[] {
  const disabled = harness?.disabledGuards;
  if (disabled === undefined || disabled.length === 0) return defaultGuards;
  // The write-before-read guard (batch-read-first.ts), the per-iteration
  // guards (loop guidance, grounding redirect, unverified execution claim) and
  // the think-time mechanisms read their own switch; they are not in this chain.
  const off = new Set(
    disabled.flatMap((id) =>
      id === "write_before_read_guard" || id === "loop_guidance" || id === "grounding_redirect" || id === "unverified_execution_claim" || isThinkGuardId(id)
        ? []
        : [GUARD_BY_ID[id]],
    ),
  );
  return off.size === 0 ? defaultGuards : defaultGuards.filter((guard) => !off.has(guard));
}

// ─── Pipeline Runner ──────────────────────────────────────────────────────────

/**
 * Builds a guard-check function from a guard pipeline.
 * Guards run in order; first failure short-circuits.
 *
 * @example
 * // Standard usage
 * const check = checkToolCall(defaultGuards);
 *
 * // Strategy-specific: skip repetition guard
 * const check = checkToolCall([blockedGuard, duplicateGuard, sideEffectGuard]);
 */
export function checkToolCall(guards: Guard[]) {
  return (tc: ToolCallSpec, state: KernelState, input: KernelInput): GuardOutcome => {
    for (const guard of guards) {
      const outcome = guard(tc, state, input);
      if (!outcome.pass) return outcome;
    }
    return { pass: true };
  };
}
