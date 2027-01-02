/**
 * sub-agent-result-extract.ts: read a finished sub-agent's tool use, run
 * ledger and completion envelope off its engine result. Every read is guarded:
 * a result whose `metadata` is absent or has drifted in shape degrades to "no
 * information", never to a throw or a forged value. Callers: the sub-agent
 * settle step (`sub-agent-settle.ts`) and `.withAgentTool` (`local-agent-tools.ts`).
 */
import { META_TOOLS, type TaskResult } from "@reactive-agents/core";
import {
  describeUnrecoveredFailure,
  hasAllDomainToolCallsFailedOrDenied,
  summarizeLedgerToolOutcomes,
  type LedgerEntry,
  type LedgerEntryKind,
  type RunLedger,
} from "@reactive-agents/reasoning";
import { SPAWN_AGENT_TOOL_NAME, type SubAgentRawResult, type SubAgentResult } from "@reactive-agents/tools";
import { DELEGATION_TOOL_NAMES } from "../../subagent-telemetry.js";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// The core `META_TOOLS` set (final-answer, task-complete, todo, checkpoint, ...)
// is filtered out of `delegatedToolsUsed`: orchestration plumbing and optional
// helpers are not the sub-agent's "real work".

/** The slice of a reasoning step this module reads. */
interface ReasoningStepView {
  readonly type?: string;
  readonly content?: string;
  readonly metadata?: {
    readonly toolUsed?: string;
    readonly observationResult?: {
      readonly success?: boolean;
      readonly delegatedToolsUsed?: readonly string[];
    };
  };
}

/** Steps are read optionally (`?.`) below, so an object element is enough; a non-object one is skipped. */
const isStepView = (v: unknown): v is ReasoningStepView => isRecord(v);

/** The result's reasoning steps; empty when `metadata` or `reasoningSteps` is absent or not an array. */
const reasoningStepsOf = (result: { readonly metadata?: unknown }): readonly ReasoningStepView[] => {
  const md = result.metadata;
  if (!isRecord(md) || !Array.isArray(md.reasoningSteps)) return [];
  return md.reasoningSteps.filter(isStepView);
};

/** Pull the successful, non-meta tools a sub-agent used from its reasoning steps. */
export const extractDelegatedToolsUsed = (result: { readonly metadata?: unknown }): string[] => {
  const subReasoningSteps = reasoningStepsOf(result);
  return [...subReasoningSteps.entries()]
    .flatMap(([index, step]) => {
      if (step.type !== "action") return [] as string[];
      const toolName =
        step.metadata?.toolUsed ??
        (typeof step.content === "string"
          ? step.content.split("(")[0]?.trim()
          : undefined);
      const observationStep = subReasoningSteps[index + 1];
      const observationResult = observationStep?.metadata?.observationResult;
      const succeeded =
        observationStep?.type === "observation"
          ? observationResult?.success !== false
          : true;
      if (!succeeded) return [] as string[];
      const nestedDelegated = Array.isArray(observationResult?.delegatedToolsUsed)
        ? observationResult.delegatedToolsUsed.filter(
            (name): name is string => typeof name === "string" && name.length > 0,
          )
        : [];
      const directTool =
        toolName &&
        !META_TOOLS.has(toolName) &&
        toolName !== SPAWN_AGENT_TOOL_NAME &&
        !toolName.startsWith("agent-")
          ? [toolName]
          : [];
      return [...directTool, ...nestedDelegated];
    })
    .filter((toolName, index, arr) => arr.indexOf(toolName) === index);
};

/**
 * Every ledger entry kind, keyed so the compiler fails here when the reasoning
 * package adds a kind (the record must list exactly the `LedgerEntryKind` union).
 */
const LEDGER_KINDS: Readonly<Record<LedgerEntryKind, true>> = {
  "tool-invocation": true,
  "tool-result": true,
  artifact: true,
  requirement: true,
  "checklist-item": true,
  claim: true,
  verdict: true,
  "harness-signal": true,
  "compaction-marker": true,
  "result-truncated": true,
  "skill-activated": true,
  "plan-finding": true,
  "user-steering": true,
  "approval-judged": true,
  "observation-spillover": true,
  "model-escalation": true,
  "grant-created": true,
  "grant-matched": true,
  "grant-expired": true,
  "grant-revoked": true,
};

/** An element is a ledger entry when it is an object with a known `kind` and a numeric `seq` (a shallow check; the entry fields are the child engine's own output). */
const isLedgerEntry = (v: unknown): v is LedgerEntry =>
  isRecord(v) && typeof v.kind === "string" && Object.hasOwn(LEDGER_KINDS, v.kind) && typeof v.seq === "number";

/**
 * The child's run-scoped RunLedger off its TaskResult (Wave C.2 slice 1 put it
 * there). Guarded, not cast: a child that recorded nothing, has no `metadata`,
 * or whose ledger is not an array of well-formed entries degrades to
 * undefined rather than crossing a malformed ledger into the parent's merge.
 */
export const extractChildRunLedger = (result: { readonly metadata?: unknown }): RunLedger | undefined => {
  const md: unknown = result.metadata;
  if (!isRecord(md)) return undefined;
  const ledger = md.runLedger;
  return Array.isArray(ledger) && ledger.every(isLedgerEntry) ? ledger : undefined;
};

/**
 * The child's completion envelope off its engine result (Wave 5.3 delegation-
 * laundering join). Guarded, not cast: reads the top-level `terminatedBy` /
 * `success` the engine stamps plus the FOLD-forwarded honesty markers on
 * metadata (`outstandingCriteria`, `harnessAuthoredOutput`,
 * `budgetTerminalPartial`; read as unknown keys since core's `ResultMetadata`
 * schema does not declare them). A shape drift degrades to
 * "completed"/"failed" off the success bit alone, never to a forged partial.
 *
 * Always returns an envelope (the parent join needs completed envelopes too:
 * `joinEnvelopes` over all children, not just the unhappy ones).
 */
export const childCompletionEnvelope = (
  result: TaskResult,
  allToolsFailedOrDenied = false,
): NonNullable<SubAgentRawResult["completionEnvelope"]> => {
  const md: Record<string, unknown> = isRecord(result.metadata) ? result.metadata : {};
  const outstanding = md.outstandingCriteria;
  const partialMarkers =
    (Array.isArray(outstanding) && outstanding.length > 0) ||
    md.harnessAuthoredOutput === true ||
    md.budgetTerminalPartial === true;
  const terminatedBy: unknown = "terminatedBy" in result ? result.terminatedBy : undefined;
  // Order matters: when all attempted domain tool calls failed or were
  // policy-denied (0 succeeded), the child MUST settle as "failed". Otherwise
  // a partial-capped child arrives with success:false AND markers (the FOLD
  // veto flips the bit), so the markers must be read before the success bit.
  const completionStatus =
    allToolsFailedOrDenied
      ? ("failed" as const)
      : terminatedBy === "abstained"
        ? ("abstained" as const)
        : partialMarkers
          ? ("partial" as const)
          : !result.success
            ? ("failed" as const)
            : ("completed" as const);
  return {
    completionStatus,
    ...(md.harnessAuthoredOutput === true ? { harnessAuthoredOutput: true as const } : {}),
    ...(md.budgetTerminalPartial === true ? { budgetTerminalPartial: true as const } : {}),
    ...(typeof md.verificationWarning === "string" ? { verificationWarning: md.verificationWarning } : {}),
  };
};

const domainLedgerEntries = (ledger: RunLedger | undefined): RunLedger | undefined => {
  if (!ledger || ledger.length === 0) return ledger;
  const callNameById = new Map<string, string>();
  for (const e of ledger) {
    if (e.kind === "tool-invocation" && typeof e.toolCallId === "string" && typeof e.toolName === "string") {
      callNameById.set(e.toolCallId, e.toolName);
    }
  }
  return ledger.filter((e) => {
    if (e.kind !== "tool-invocation" && e.kind !== "tool-result") return true;
    const name =
      ("toolName" in e && typeof e.toolName === "string" ? e.toolName : undefined) ??
      ("toolCallId" in e && typeof e.toolCallId === "string" ? callNameById.get(e.toolCallId) : undefined);
    return name === undefined || !DELEGATION_TOOL_NAMES.has(name);
  });
};

/**
 * True when the child attempted at least one substantive domain tool call
 * (excluding delegation plumbing like `spawn-agent`) and 0 succeeded.
 */
export const hasAllChildDomainToolsFailedOrDenied = (ledger: RunLedger | undefined): boolean =>
  hasAllDomainToolCallsFailedOrDenied(domainLedgerEntries(ledger));

/**
 * Build a concise, truthful failure reason when a child attempted at least one
 * domain tool call and 0 succeeded (every attempted domain call failed or was
 * policy-denied). Returns `undefined` when 0 domain calls were attempted or at
 * least one succeeded.
 */
export const extractAllToolsFailedReason = (
  ledger: RunLedger | undefined,
): string | undefined => {
  const outcomes = summarizeLedgerToolOutcomes(domainLedgerEntries(ledger));
  if (!outcomes.allFailedOrDenied) return undefined;
  if (outcomes.allPolicyRefused) {
    return `Sub-agent failed: all ${outcomes.attempted} domain tool call(s) were denied by policy (0 succeeded)`;
  }
  if (outcomes.policyRefused > 0) {
    return `Sub-agent failed: all ${outcomes.attempted} domain tool call(s) failed or were denied by policy (${outcomes.policyRefused} policy-denied, ${outcomes.failed} failed, 0 succeeded)`;
  }
  return `Sub-agent failed: all ${outcomes.attempted} domain tool call(s) failed (0 succeeded)`;
};

/**
 * Determine whether a settled child run with 0 succeeded domain tools ended in
 * an unrecovered failure (explicit failure prose, or a continuation from a
 * failed prior attempt that executed 0 succeeded new domain tools).
 */
export const extractUnrecoveredChildFailureReason = (
  result: TaskResult,
  continuedFromFailed = false,
): string | undefined => {
  const delegatedToolsUsed = extractDelegatedToolsUsed(result);
  if (delegatedToolsUsed.length > 0) return undefined;
  const domainLedger = domainLedgerEntries(extractChildRunLedger(result));
  const output = typeof result.output === "string" ? result.output : undefined;
  const reason = describeUnrecoveredFailure({
    output,
    ledger: domainLedger,
    priorRunFailed: continuedFromFailed,
  });
  if (reason !== undefined) return reason;
  if (continuedFromFailed) {
    const outcomes = summarizeLedgerToolOutcomes(domainLedger);
    if (outcomes.succeeded === 0) {
      return "Continuation from failed prior run executed 0 succeeded domain tool calls";
    }
  }
  return undefined;
};

const HARD_FAILURE_TERMINATIONS: ReadonlySet<string> = new Set([
  "stall_deliverable",
  "verifier_rejected",
  "loop_detected",
  "llm_error",
  "error",
  "guard_stop",
  "guard_blocked",
  "timeout",
  "aborted",
  "budget_exceeded",
]);

/**
 * Extract a concise failure reason from a settled child `TaskResult`, or
 * `undefined` when the child succeeded or settled as an honest budget-capped
 * partial with non-empty output and no rejection/error markers.
 */
export const extractChildFailureReason = (result: TaskResult): string | undefined => {
  if (result.success) return undefined;
  const md: Record<string, unknown> = isRecord(result.metadata) ? result.metadata : {};
  const terminatedBy =
    "terminatedBy" in result && typeof result.terminatedBy === "string"
      ? result.terminatedBy
      : undefined;
  const rawError =
    "error" in result && typeof result.error === "string" && result.error.trim().length > 0
      ? result.error.trim()
      : typeof md.error === "string" && md.error.trim().length > 0
        ? md.error.trim()
        : undefined;
  if (rawError !== undefined) return rawError;

  const warning =
    typeof md.verificationWarning === "string" && md.verificationWarning.trim().length > 0
      ? md.verificationWarning.trim()
      : undefined;
  if (warning !== undefined) return warning;

  const outstanding = Array.isArray(md.outstandingCriteria)
    ? md.outstandingCriteria.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
    : [];
  const verifierRejected = md.verifierVerdict === "reject" || terminatedBy === "verifier_rejected";
  if (verifierRejected) {
    return outstanding.length > 0
      ? `Verifier rejected output: ${outstanding.slice(0, 3).join("; ")}`
      : "Verifier rejected output";
  }

  if (terminatedBy !== undefined && HARD_FAILURE_TERMINATIONS.has(terminatedBy)) {
    return outstanding.length > 0
      ? `Sub-agent failed (${terminatedBy}): ${outstanding.slice(0, 3).join("; ")}`
      : `Sub-agent failed (${terminatedBy})`;
  }

  if (outstanding.length > 0) {
    return `Unmet requirements: ${outstanding.slice(0, 3).join("; ")}`;
  }

  const output = String(result.output ?? "").trim();
  if (md.budgetTerminalPartial === true && md.harnessAuthoredOutput !== true && output.length > 0) {
    return undefined;
  }
  if (md.harnessAuthoredOutput === true) {
    return terminatedBy !== undefined
      ? `Sub-agent failed without final answer (${terminatedBy})`
      : "Sub-agent failed without producing a valid final answer";
  }
  if (output.length > 0) return output;
  return terminatedBy !== undefined ? `Sub-agent failed (${terminatedBy})` : "Sub-agent failed";
};

/**
 * Resolve truthful `FinishedChild.status` from controller state, settled result,
 * and failure reason. Never masks hard failures (verifier rejection,
 * `stall_deliverable`, unmet requirements, harness-authored fallback, empty
 * output, or explicit error) as `"partial"`.
 */
export const resolveFinishedChildStatus = (
  ended: string | undefined,
  result: SubAgentResult,
  failureReason?: string,
): "completed" | "partial" | "failed" | "stopped" => {
  if (ended === "stopped" || ended === "terminated") return "stopped";
  if (!result.success) {
    const isHardFailure =
      (failureReason !== undefined && failureReason.trim().length > 0) ||
      result.harnessAuthoredOutput === true ||
      (typeof result.verificationWarning === "string" && result.verificationWarning.trim().length > 0) ||
      result.summary.trim().length === 0;
    if (isHardFailure) return "failed";
    if (result.completionStatus === "partial") return "partial";
    return "failed";
  }
  return result.completionStatus === "partial" ? "partial" : "completed";
};
