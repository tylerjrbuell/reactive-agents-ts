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
import { isConversationalReplyTool } from "../decide/tool-gating.js";
import { effectiveMissingRequired } from "../verify/requirement-state.js";
import { resolveScratchpadValue } from "@reactive-agents/tools";
import { DELEGATION_COMPANION, GUARD_OBSERVATION_TAG, META_TOOLS as META_TOOL_NAMES, isDelegationTool } from "../../../kernel/state/kernel-constants.js";
import { observationForAction } from "../sense/step-utils.js";
import { notRunCallIds } from "../../utils/observation-helpers.js";
import { contractOutstanding } from "../../loop/exit-gate.js";
import { deriveListedInputs, pairedOutputForInput } from "../verify/derive-inputs.js";
import { isInputRead, isTargetWritten } from "../verify/post-conditions.js";
import type { ReasoningStep } from "../../../types/index.js";
import { isThinkGuardId, type GuardId, type IterationGuardId, type ResolvedHarness, type ThinkGuardId } from "../../../harness-config.js";
import { FILE_WRITE_TOOLS, WORKSPACE_MUTATING_TOOLS, declaresWrite, isExecutionTool, isWorkspaceWrite } from "./workspace-writes.js";
import { isRegisteredLazyMcpTool } from "./live-tool-catalog.js";
import {
  MCP_SCHEMA_CIRCUIT_BREAKER_GUARD,
  MCP_SCHEMA_CIRCUIT_BREAKER_THRESHOLD,
  mcpSchemaCircuitBreakerGuard,
} from "./mcp-schema-circuit-breaker.js";

export {
  MCP_SCHEMA_CIRCUIT_BREAKER_GUARD,
  MCP_SCHEMA_CIRCUIT_BREAKER_THRESHOLD,
  mcpSchemaCircuitBreakerGuard,
};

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
      /** Trace data the refusing guard saw (counts, step); merged into the `guard-fired` event's metadata. */
      readonly detail?: Readonly<Record<string, unknown>>;
    };

export type Guard = (
  tc: ToolCallSpec,
  state: KernelState,
  input: KernelInput,
) => GuardOutcome;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function effectiveRequiredTools(state: KernelState, input: KernelInput): readonly string[] {
  const declared = input.requiredTools ?? [];
  if (declared.length > 0) return declared;
  const nominated = state.meta?.nominatedTools ?? [];
  if (nominated.length === 0) return [];
  return nominated.filter((n) => n.confidence >= 0.7).map((n) => n.name);
}

/** Action steps that actually ran (excludes tool-gate / guard refusals). */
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

/** Canonical form of a tool-call argument value: sorted object keys, collapsed whitespace. */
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

/** Canonical identity of one call: tool name plus canonical arguments. */
const callSignature = (name: string, args: unknown): string => {
  if (name === "shell-execute" && args !== null && typeof args === "object" && !Array.isArray(args)) {
    const { label: _label, ...rest } = args as Record<string, unknown>;
    return JSON.stringify({ tool: name, args: canonicalizeArgs(rest) });
  }
  return JSON.stringify({ tool: name, args: canonicalizeArgs(args ?? {}) });
};

const NON_ZERO_EXIT_RE = /\[exit code ([1-9]\d*)\]/;
function isFailedObservation(obs: ReasoningStep | undefined): boolean {
  if (obs?.type !== "observation") return false;
  if (obs.metadata?.observationResult?.success === false) return true;
  return typeof obs.content === "string" && NON_ZERO_EXIT_RE.test(obs.content);
}

function hasPriorGuardRefusal(steps: readonly ReasoningStep[], tc: ToolCallSpec): boolean {
  const sig = callSignature(tc.name, tc.arguments);
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.type !== "action") continue;
    const stepTc = step.metadata?.toolCall as { name?: string; arguments?: unknown } | undefined;
    if (!stepTc?.name || callSignature(stepTc.name, stepTc.arguments) !== sig) continue;
    const obs = observationForAction(steps, i);
    if (obs?.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG) return true;
  }
  return false;
}

function compactRepeatRefusal(
  tc: ToolCallSpec,
  guard: string,
  detail?: Readonly<Record<string, unknown>>,
): GuardOutcome {
  return {
    pass: false,
    guard,
    observation: `⚠️ Repeat refusal: ${tc.name} was already refused with these arguments; try a different tool/arguments or answer now.`,
    ...(detail === undefined ? {} : { detail: { ...detail, repeatRefusalCompacted: true } }),
  };
}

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
    if (obs?.metadata?.observationResult?.success === true && !isFailedObservation(obs)) found = { obs, index };
  }
  return found;
}

const FAILED_RESEND_LIMIT = 2;
const TRANSIENT_RETRY_LIMIT = 3;
const ERROR_EXCERPT_MAX = 200;
const TRANSIENT_RETRYABLE_RE =
  /HTTP\/\d(?:\.\d)?\s+(?:429|502|503|504)\b|Retry-After:|"rate_limited"|Too Many Requests|Service Unavailable|\bECONNRESET\b|\bETIMEDOUT\b/i;

function isTransientRetryableObservation(obs: ReasoningStep | undefined, state: KernelState): boolean {
  if (obs?.type !== "observation") return false;
  if (typeof obs.content === "string" && TRANSIENT_RETRYABLE_RE.test(obs.content)) return true;
  const storedKey = obs.metadata?.storedKey;
  if (typeof storedKey === "string") {
    const stored = state.scratchpad?.get(storedKey);
    if (typeof stored === "string" && stored.length > 0) {
      const resolved = resolveScratchpadValue(stored);
      if (TRANSIENT_RETRYABLE_RE.test(resolved)) return true;
    }
  }
  return false;
}

/**
 * Count consecutive trailing identical tool executions whose observation
 * signaled a transient retryable HTTP/rate-limit/network status.
 * Returns 0 when the latest identical execution was not transient.
 */
function trailingTransientIdenticalCount(tc: ToolCallSpec, state: KernelState): number {
  const sig = callSignature(tc.name, tc.arguments);
  const actions = ranActions(state.steps);
  let count = 0;
  for (let i = actions.length - 1; i >= 0; i--) {
    const { step, index } = actions[i]!;
    const stepTc = step.metadata?.toolCall as { name?: string; arguments?: unknown } | undefined;
    if (!stepTc?.name || callSignature(stepTc.name, stepTc.arguments) !== sig) continue;
    const obs = observationForAction(state.steps, index);
    if (!isTransientRetryableObservation(obs, state)) break;
    count++;
  }
  return count;
}

interface IdenticalHistory {
  readonly priorToolCalls: number;
  readonly identicalCalls: ReadonlyArray<{ readonly index: number; readonly obs: ReasoningStep | undefined; readonly failed: boolean }>;
  readonly identicalFailed: number;
  readonly lastIdenticalError?: string;
}

function inspectIdenticalHistory(tc: ToolCallSpec, state: KernelState): IdenticalHistory {
  const sig = callSignature(tc.name, tc.arguments);
  let priorToolCalls = 0;
  let identicalFailed = 0;
  let lastIdenticalError: string | undefined;
  const identicalCalls: Array<{ readonly index: number; readonly obs: ReasoningStep | undefined; readonly failed: boolean }> = [];
  for (const { step, index } of ranActions(state.steps)) {
    const stepTc = step.metadata?.toolCall as { name?: string; arguments?: unknown } | undefined;
    if (stepTc?.name !== tc.name) continue;
    priorToolCalls++;
    if (callSignature(stepTc.name, stepTc.arguments) !== sig) continue;
    const obs = observationForAction(state.steps, index);
    const failed = isFailedObservation(obs);
    identicalCalls.push({ index, obs, failed });
    if (failed) {
      identicalFailed++;
      if (typeof obs?.content === "string") lastIdenticalError = obs.content;
    }
  }
  return lastIdenticalError === undefined
    ? { priorToolCalls, identicalCalls, identicalFailed }
    : { priorToolCalls, identicalCalls, identicalFailed, lastIdenticalError };
}

function failedResendRefusal(
  tc: ToolCallSpec,
  state: KernelState,
  sends: number,
  failedSends: number,
  error: string | undefined,
  detail: Readonly<Record<string, unknown>>,
): GuardOutcome {
  if (hasPriorGuardRefusal(state.steps, tc)) {
    return compactRepeatRefusal(tc, "repetition_guard", { ...detail, failedResend: true });
  }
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

/** True when a workspace write ran and succeeded after step `afterIdx`. */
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
 * and a file write succeeded after the latest such run (fix-and-verify loop).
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

  const suggestion = `Available tools include: ${[...knownToolNames].slice(0, 5).join(", ")}.`;
  return {
    pass: false,
    guard: "available_tool_guard",
    observation: `Tool "${tc.name}" is not available in this run. ${suggestion} Use EXACT tool names from the tool list.`,
  };
};

/** Opens the note a duplicate refusal appends; the refusal-refund seam reads it back. */
export const DUPLICATE_REFUSAL_TAG = "Already done — do NOT repeat.";

/** Maximum characters of a prior result inlined directly by `duplicate_guard`. */
export const DUPLICATE_REPLAY_MAX_CHARS = 300;

/**
 * Answers an exact repeat of a tool+arguments pair that already succeeded with
 * that earlier result (a cached replay, marked `replay`), instead of running it.
 */
export const duplicateGuard: Guard = (tc, state, input) => {
  const prior = latestSucceededIdentical(tc, state);
  if (prior === undefined) return { pass: true };
  if (mutatedSince(state, input, prior.index)) return { pass: true };
  if (tc.name === "manage-processes" && (tc.arguments as { action?: unknown } | undefined)?.action === "list") {
    return { pass: true };
  }
  const transientCount = trailingTransientIdenticalCount(tc, state);
  if (transientCount > 0 && transientCount <= TRANSIENT_RETRY_LIMIT) {
    return { pass: true };
  }
  return replayOutcome(tc, state, input, prior, "duplicate_guard");
};

/** True when `manage-agents` is present in the run's active tool surface. */
function hasManageAgentsTool(input: KernelInput): boolean {
  const schemas = input.allToolSchemas ?? input.availableToolSchemas ?? [];
  return schemas.some((s) => s.name === DELEGATION_COMPANION);
}

/** Extract already-spawned sub-agent IDs (or names as fallback) from cached spawn output. */
function extractSpawnedAgentIds(text: string): readonly string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (val: string) => {
    const trimmed = val.trim();
    if (trimmed.length > 0 && !seen.has(trimmed) && ids.length < 5) {
      seen.add(trimmed);
      ids.push(trimmed);
    }
  };
  const trimmedText = text.trim();
  if (trimmedText.startsWith("{") || trimmedText.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmedText);
      const visit = (v: unknown): void => {
        if (Array.isArray(v)) {
          for (const item of v) visit(item);
          return;
        }
        if (v !== null && typeof v === "object") {
          const rec = v as Record<string, unknown>;
          for (const key of ["id", "childId", "agentId", "subAgentId"]) {
            if (typeof rec[key] === "string") add(rec[key] as string);
          }
          for (const child of Object.values(rec)) visit(child);
        }
      };
      visit(parsed);
    } catch {
      // Not valid JSON — fall through to text extraction.
    }
  }
  const idPattern = /\b(?:id|childId|agentId|subAgentId)\s*[:=]\s*["']?([A-Za-z0-9_.:-]+)["']?/gi;
  for (const m of text.matchAll(idPattern)) {
    if (m[1]) add(m[1]);
  }
  if (ids.length === 0) {
    const namePattern = /Sub-agent\s+"([^"]+)"/g;
    for (const m of text.matchAll(namePattern)) {
      if (m[1]) add(m[1]);
    }
  }
  return ids;
}

/** Concise manage-agents continue repair hint when intercepting a repeated spawn call (RC-3). */
function spawnContinueRedirectHint(
  tc: ToolCallSpec,
  input: KernelInput,
  spawnOutput: string,
): string | undefined {
  if (tc.name !== "spawn-agents" && tc.name !== "spawn-agent") return undefined;
  if (!hasManageAgentsTool(input)) return undefined;
  const ids = extractSpawnedAgentIds(spawnOutput);
  const idClause =
    ids.length === 1
      ? ` with id: "${ids[0]}"`
      : ids.length > 1
        ? ` with id set to one of: ${ids.map((id) => `"${id}"`).join(", ")}`
        : "";
  return `To follow up with an already-spawned sub-agent instead of re-spawning, call manage-agents with action: "continue"${idClause} and your follow-up message.`;
}

function replayOutcome(
  tc: ToolCallSpec,
  state: KernelState,
  input: KernelInput,
  prior: { readonly obs: ReasoningStep; readonly index: number },
  guard: string,
): GuardOutcome {
  const priorObs = prior.obs;
  const priorIdx = prior.index;
  const priorObsContent = priorObs.content ?? "";
  const storedKey = priorObs.metadata?.storedKey;
  const stored = typeof storedKey === "string" ? state.scratchpad?.get(storedKey) : undefined;
  const fullStored = typeof stored === "string" && stored.length > 0 ? resolveScratchpadValue(stored) : undefined;
  const continueHint = spawnContinueRedirectHint(tc, input, fullStored ?? priorObsContent);
  if (hasPriorGuardRefusal(state.steps, tc)) {
    const tail = continueHint ?? "try a different tool/arguments or answer now.";
    return {
      pass: false,
      guard,
      observation: `⚠️ Repeat refusal: ${tc.name} already succeeded with these arguments [${DUPLICATE_REFUSAL_TAG}]; ${tail}`,
      replay: true,
    };
  }
  const reqTools = effectiveRequiredTools(state, input);
  const missingReq = effectiveMissingRequired(
    state.evidence,
    reqTools,
    input.requiredToolQuantities,
  );
  const outstanding = missingReq.length > 0 ? [] : contractOutstanding(state, input, state.output ?? "");
  const listedInputs = missingReq.length > 0 || typeof input.task !== "string" ? [] : deriveListedInputs(input.task);
  const unreadInput = listedInputs.find(({ entity }) => !isInputRead(entity, state.steps, state.ledger));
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
  const actionHint = continueHint !== undefined ? `${continueHint} ${nextHint}` : nextHint;
  const candidate = fullStored ?? priorObsContent;
  if (candidate.length <= DUPLICATE_REPLAY_MAX_CHARS) {
    const replayNote = ` Already fetched at step ${priorIdx + 1}; this is that result.`;
    return {
      pass: false,
      guard,
      observation: `${candidate} [${DUPLICATE_REFUSAL_TAG}${replayNote} ${actionHint}]`,
      replay: true,
    };
  }
  const refTail =
    typeof storedKey === "string" && storedKey.length > 0
      ? ` Ref: recall("${storedKey}")`
      : "";
  const recallHeader =
    tc.name === "recall" && priorObsContent.startsWith("[recall ")
      ? `${priorObsContent.split("\n", 1)[0]!.slice(0, 140)}\n`
      : "";
  const compactBase = `${recallHeader}[${DUPLICATE_REFUSAL_TAG}] Already fetched at step ${priorIdx + 1} — use recall if you need details, or write your final answer now.${refTail}`;
  return {
    pass: false,
    guard,
    observation:
      compactBase.length <= DUPLICATE_REPLAY_MAX_CHARS
        ? compactBase
        : compactBase.slice(0, DUPLICATE_REPLAY_MAX_CHARS),
    replay: true,
  };
}

/**
 * Refuses an identical repeat (same tool, same canonical arguments) of a call
 * to an external write tool (`declaresWrite`) that already succeeded.
 */
export const sideEffectGuard: Guard = (tc, state, input) => {
  if (isConversationalReplyTool(tc.name)) return { pass: true };
  if (WORKSPACE_MUTATING_TOOLS.has(tc.name) || !declaresWrite(input, tc.name)) return { pass: true };
  if (latestSucceededIdentical(tc, state) === undefined) return { pass: true };
  return {
    pass: false,
    guard: "side_effect_guard",
    observation: `⚠️ ${tc.name} already ran successfully with these exact arguments, so this call would make the same change again. Call it with different arguments for a different change, or move on to the next step.`,
  };
};

/**
 * Deterministic exact-(tool, canonicalArgs) / zero-yield stall guard.
 *
 * Distinct commands and distinct arguments (e.g. sequential `shell-execute`
 * commands, multi-file reads/edits) are NEVER blocked. Only an exact
 * `(tool, canonicalArgs)` repeat with no intervening workspace mutation — or
 * an identical failed call resent `FAILED_RESEND_LIMIT` times — is refused.
 */
export const repetitionGuard: Guard = (tc, state, input) => {
  if (state.meta?.approvalBypass === true) return { pass: true };
  if (META_TOOL_NAMES.has(tc.name)) return { pass: true };
  if (isDelegationTool(tc.name)) return { pass: true };
  if (verificationRerun(tc, state)) return { pass: true };

  const transientCount = trailingTransientIdenticalCount(tc, state);
  if (transientCount > 0 && transientCount <= TRANSIENT_RETRY_LIMIT) {
    return { pass: true };
  }

  const history = inspectIdenticalHistory(tc, state);
  if (history.identicalFailed >= FAILED_RESEND_LIMIT) {
    return failedResendRefusal(
      tc,
      state,
      history.identicalCalls.length,
      history.identicalFailed,
      history.lastIdenticalError,
      {
        priorCalls: history.priorToolCalls,
        identicalCalls: history.identicalCalls.length,
        identicalFailed: history.identicalFailed,
      },
    );
  }

  if (history.identicalCalls.length === 0) return { pass: true };

  const latest = history.identicalCalls[history.identicalCalls.length - 1]!;
  // Only non-mutating reads are invalidated by an intervening workspace write;
  // execution tools use `verificationRerun` (file writes only), and exact
  // identical repeats of a write tool are never made fresh by writing another file.
  const isWrite = WORKSPACE_MUTATING_TOOLS.has(tc.name) || declaresWrite(input, tc.name);
  if (!isExecutionTool(tc.name) && !isWrite && mutatedSince(state, input, latest.index)) return { pass: true };

  // A single failed attempt may be retried once; the 2nd identical failure hits FAILED_RESEND_LIMIT above.
  if (history.identicalFailed > 0 && history.identicalFailed === history.identicalCalls.length) {
    return { pass: true };
  }

  // Live polling (`manage-processes list`) whose results are actively changing is not a zero-yield stall.
  if (tc.name === "manage-processes" && (tc.arguments as { action?: unknown } | undefined)?.action === "list") {
    if (history.identicalCalls.length < 2) return { pass: true };
    const prev = history.identicalCalls[history.identicalCalls.length - 2]!;
    const prevText = typeof prev.obs?.content === "string" ? prev.obs.content.trim() : "";
    const latestText = typeof latest.obs?.content === "string" ? latest.obs.content.trim() : "";
    if (!prev.failed && !latest.failed && prevText !== "" && latestText !== "" && prevText !== latestText) {
      return { pass: true };
    }
  }

  // An identical non-write read whose prior call succeeded and workspace is unchanged
  // is answered with its cached result rather than refused empty.
  if (!WORKSPACE_MUTATING_TOOLS.has(tc.name) && !declaresWrite(input, tc.name)) {
    const prior = latestSucceededIdentical(tc, state);
    if (prior !== undefined && !mutatedSince(state, input, prior.index)) {
      return replayOutcome(tc, state, input, prior, "repetition_guard");
    }
  }

  const detail: Record<string, unknown> = {
    priorCalls: history.priorToolCalls,
    identicalCalls: history.identicalCalls.length,
    identicalStep: latest.index + 1,
  };
  if (hasPriorGuardRefusal(state.steps, tc)) {
    return compactRepeatRefusal(tc, "repetition_guard", detail);
  }

  const reqTools = effectiveRequiredTools(state, input);
  const quantities = input.requiredToolQuantities ?? {};
  const successfulCounts = state.evidence.successfulCounts;
  const missingRequired = effectiveMissingRequired(state.evidence, reqTools, quantities);
  const missingHint = missingRequired.length > 0
    ? ` You still need to call: ${missingRequired.map((t) => {
        const needed = quantities[t];
        if (!needed || needed <= 1) return t;
        const actual = successfulCounts[t] ?? 0;
        return `${t} (${actual}/${needed} calls done)`;
      }).join(", ")}. Do that now instead of repeating ${tc.name}.`
    : isExecutionTool(tc.name)
      ? " Run a different command, or change a file first and then re-run this one."
      : " Use final-answer if you already have what you need; otherwise try a different tool or different arguments.";

  const observation =
    `⚠️ You have already called ${tc.name} ${history.priorToolCalls} times. ` +
    `${history.identicalCalls.length} of them used these exact arguments (last at step ${latest.index + 1}). ` +
    `Stop repeating this identical call; a ${tc.name} call with different arguments still runs.${missingHint}`;

  return { pass: false, guard: "repetition_guard", observation, detail };
};

// ─── Default Pipeline ─────────────────────────────────────────────────────────

/** Default guard chain used by the standard ReAct kernel. */
export const defaultGuards: Guard[] = [
  blockedGuard,
  availableToolGuard,
  duplicateGuard,
  sideEffectGuard,
  repetitionGuard,
];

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

/** Builds a guard-check function from a guard pipeline. */
export function checkToolCall(guards: Guard[]) {
  return (tc: ToolCallSpec, state: KernelState, input: KernelInput): GuardOutcome => {
    for (const guard of guards) {
      if (guard === repetitionGuard) {
        const breaker = mcpSchemaCircuitBreakerGuard(tc, state, input);
        if (!breaker.pass) return breaker;
      }
      const outcome = guard(tc, state, input);
      if (!outcome.pass) return outcome;
    }
    return { pass: true };
  };
}
