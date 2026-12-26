/**
 * sub-agent-result-extract.ts: read a finished sub-agent's tool use, run
 * ledger and completion envelope off its engine result. Every read is guarded:
 * a result whose `metadata` is absent or has drifted in shape degrades to "no
 * information", never to a throw or a forged value. Callers: the sub-agent
 * settle step (`sub-agent-settle.ts`) and `.withAgentTool` (`local-agent-tools.ts`).
 */
import { META_TOOLS, type TaskResult } from "@reactive-agents/core";
import type { LedgerEntry, LedgerEntryKind, RunLedger } from "@reactive-agents/reasoning";
import { SPAWN_AGENT_TOOL_NAME, type SubAgentRawResult } from "@reactive-agents/tools";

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
  handoff: true,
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
): NonNullable<SubAgentRawResult["completionEnvelope"]> => {
  const md: Record<string, unknown> = isRecord(result.metadata) ? result.metadata : {};
  const outstanding = md.outstandingCriteria;
  const partialMarkers =
    (Array.isArray(outstanding) && outstanding.length > 0) ||
    md.harnessAuthoredOutput === true ||
    md.budgetTerminalPartial === true;
  const terminatedBy: unknown = "terminatedBy" in result ? result.terminatedBy : undefined;
  // Order matters: a partial-capped child arrives with success:false AND
  // markers (the FOLD veto flips the bit), so the markers must be read before
  // the success bit — otherwise every honest partial degrades to "failed".
  const completionStatus =
    terminatedBy === "abstained"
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
